import { PLANS, type PaidPlanIdV1 } from "@teyrin/licensing";

export type OwnerAlertEventTypeV1 =
  "canceled" | "plan_changed" | "refunded" | "subscribed" | "unpaid";

export type OwnerAlertStoreV1 = "apple" | "google" | "stripe";

export type OwnerAlertEnvironmentV1 = "production" | "sandbox";

export interface OwnerAlertConfigV1 {
  readonly email?: string;
  readonly fromEmail?: string;
  readonly includeSandbox?: boolean;
  readonly resendApiKey?: string;
  readonly webhookUrl?: string;
}

/**
 * Strictly non-PII summary metadata for owner subscription alerts.
 * Never includes customer email, name, IDs, payment details, JWS receipts,
 * purchase tokens, or secrets.
 */
export interface OwnerSubscriptionAlertV1 {
  readonly environment: OwnerAlertEnvironmentV1;
  readonly event: OwnerAlertEventTypeV1;
  readonly plan: PaidPlanIdV1;
  readonly previousPlan?: PaidPlanIdV1;
  readonly seats: number;
  readonly store: OwnerAlertStoreV1;
  readonly timestamp: string;
}

export const DEFAULT_OWNER_ALERT_FROM = "alerts@teyrin.app";
export const OWNER_ALERT_TIMEOUT_MS = 5_000;
export const RESEND_EMAILS_URL = "https://api.resend.com/emails";

const STORE_LABELS: Readonly<Record<OwnerAlertStoreV1, string>> = {
  apple: "Apple App Store",
  google: "Google Play",
  stripe: "Stripe",
};

const EVENT_LABELS: Readonly<Record<OwnerAlertEventTypeV1, string>> = {
  canceled: "Subscription canceled",
  plan_changed: "Plan changed",
  refunded: "Subscription refunded",
  subscribed: "New subscriber",
  unpaid: "Subscription unpaid",
};

function parseSafeHttpsWebhookUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function parseEmailRecipients(raw: string | undefined): readonly string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.includes("@"));
}

/**
 * Strips any unexpected extra properties so outgoing alert payloads can NEVER
 * leak PII, customer/subscription identifiers, receipts, tokens, or secrets.
 */
export function sanitizeOwnerAlert(
  alert: OwnerSubscriptionAlertV1,
): OwnerSubscriptionAlertV1 {
  const seats =
    Number.isSafeInteger(alert.seats) && alert.seats >= 1 ? alert.seats : 1;
  return {
    environment: alert.environment === "sandbox" ? "sandbox" : "production",
    event: alert.event,
    plan: alert.plan,
    ...(alert.previousPlan ? { previousPlan: alert.previousPlan } : {}),
    seats,
    store: alert.store,
    timestamp: alert.timestamp,
  };
}

export function isOwnerAlertConfigured(
  config: OwnerAlertConfigV1 | undefined,
): boolean {
  if (!config) return false;
  if (parseSafeHttpsWebhookUrl(config.webhookUrl)) return true;
  const recipients = parseEmailRecipients(config.email);
  const resendKey = config.resendApiKey?.trim();
  return recipients.length > 0 && Boolean(resendKey);
}

function planDisplayName(plan: PaidPlanIdV1): string {
  return PLANS[plan]?.name ?? plan;
}

export function formatOwnerAlertSubject(
  alert: OwnerSubscriptionAlertV1,
): string {
  const clean = sanitizeOwnerAlert(alert);
  const prefix =
    clean.environment === "sandbox" ? "[Teyrin Sandbox]" : "[Teyrin]";
  const storeName = STORE_LABELS[clean.store];
  const planName = planDisplayName(clean.plan);
  if (clean.event === "plan_changed" && clean.previousPlan) {
    return `${prefix} ${EVENT_LABELS[clean.event]}: ${planDisplayName(clean.previousPlan)} -> ${planName} (${storeName})`;
  }
  return `${prefix} ${EVENT_LABELS[clean.event]}: ${planName} (${storeName})`;
}

export function formatOwnerAlertSummary(
  alert: OwnerSubscriptionAlertV1,
): string {
  const clean = sanitizeOwnerAlert(alert);
  const seatLabel = clean.seats === 1 ? "1 seat" : `${clean.seats} seats`;
  return `${formatOwnerAlertSubject(clean)} · ${seatLabel}`;
}

export function buildOwnerAlertWebhookPayload(
  alert: OwnerSubscriptionAlertV1,
): Readonly<Record<string, unknown>> {
  const clean = sanitizeOwnerAlert(alert);
  const text = formatOwnerAlertSummary(clean);
  const title = formatOwnerAlertSubject(clean);
  return {
    content: text,
    environment: clean.environment,
    event: clean.event,
    message: text,
    plan: clean.plan,
    ...(clean.previousPlan ? { previousPlan: clean.previousPlan } : {}),
    seats: clean.seats,
    store: clean.store,
    text,
    timestamp: clean.timestamp,
    title,
  };
}

export function buildOwnerAlertEmailPayload(
  alert: OwnerSubscriptionAlertV1,
  config: { readonly email: string; readonly fromEmail?: string },
): Readonly<{
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly to: readonly string[];
}> {
  const clean = sanitizeOwnerAlert(alert);
  const from = config.fromEmail?.trim() || DEFAULT_OWNER_ALERT_FROM;
  const to = parseEmailRecipients(config.email);
  const lines = [
    formatOwnerAlertSummary(clean),
    "",
    `Event: ${clean.event}`,
    `Store: ${STORE_LABELS[clean.store]}`,
    `Plan: ${planDisplayName(clean.plan)} (${clean.plan})`,
    ...(clean.previousPlan
      ? [
          `Previous plan: ${planDisplayName(clean.previousPlan)} (${clean.previousPlan})`,
        ]
      : []),
    `Seats: ${clean.seats}`,
    `Environment: ${clean.environment}`,
    `Timestamp: ${clean.timestamp}`,
  ];
  return {
    from,
    subject: formatOwnerAlertSubject(clean),
    text: lines.join("\n"),
    to,
  };
}

/**
 * Best-effort, non-throwing owner notification across Slack/Discord/ntfy/custom
 * webhooks and/or Resend email. Silently no-ops when unconfigured or when
 * sandbox alerts are disabled.
 */
export async function sendOwnerSubscriptionAlert(
  alert: OwnerSubscriptionAlertV1,
  config: OwnerAlertConfigV1 | undefined,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!config) return;
  const clean = sanitizeOwnerAlert(alert);
  if (clean.environment === "sandbox" && config.includeSandbox !== true) {
    return;
  }

  const webhookUrl = parseSafeHttpsWebhookUrl(config.webhookUrl);
  const recipients = parseEmailRecipients(config.email);
  const resendApiKey = config.resendApiKey?.trim();
  const hasEmail = recipients.length > 0 && Boolean(resendApiKey);

  if (!webhookUrl && !hasEmail) return;

  const deliveries: Promise<void>[] = [];

  if (webhookUrl) {
    deliveries.push(
      (async () => {
        try {
          const response = await fetcher(webhookUrl, {
            body: JSON.stringify(buildOwnerAlertWebhookPayload(clean)),
            headers: {
              "Content-Type": "application/json",
            },
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(OWNER_ALERT_TIMEOUT_MS),
          });
          await response.body?.cancel().catch(() => undefined);
          if (response.status >= 300) {
            console.error(
              "owner alert delivery failed:",
              "webhook",
              response.status,
            );
          }
        } catch (error) {
          console.error(
            "owner alert delivery failed:",
            "webhook",
            error instanceof Error ? error.name : "error",
          );
        }
      })(),
    );
  }

  if (hasEmail && resendApiKey) {
    const emailPayload = buildOwnerAlertEmailPayload(clean, {
      email: config.email!,
      ...(config.fromEmail ? { fromEmail: config.fromEmail } : {}),
    });
    deliveries.push(
      (async () => {
        try {
          const response = await fetcher(RESEND_EMAILS_URL, {
            body: JSON.stringify(emailPayload),
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              "Content-Type": "application/json",
            },
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(OWNER_ALERT_TIMEOUT_MS),
          });
          await response.body?.cancel().catch(() => undefined);
          if (response.status >= 300) {
            console.error(
              "owner alert delivery failed:",
              "resend",
              response.status,
            );
          }
        } catch (error) {
          console.error(
            "owner alert delivery failed:",
            "resend",
            error instanceof Error ? error.name : "error",
          );
        }
      })(),
    );
  }

  await Promise.allSettled(deliveries);
}
