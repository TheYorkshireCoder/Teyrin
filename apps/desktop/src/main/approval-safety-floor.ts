import type { ToolWriteRequestV1 } from "./connector-tools.js";
import { shellCommandDeletes } from "./shell-delete-check.js";

/*
 * The hard safety floor (Rule 3): purchases, payments and deleting the
 * owner's data always ask, whatever Bypass, "Always allow", session rules or
 * grants say.
 *
 * A tool's name is only one clue. Browser, computer and MCP tools are generic
 * ("click", "mcp.tool.call"), so what they are about to do is read from the
 * control, the page and the arguments as well. Adapters that know for certain
 * set `safetyFloor` themselves. When a generic control cannot be identified
 * at all the answer is to ask.
 */

export type ApprovalSafetyFloorV1 = "data_deletion" | "payment" | "unverified";

const READ_VERB_RE =
  /^(?:get|list|search|read|retrieve|fetch|describe|find|count|view|show|lookup|query)$/u;
const MONEY_VERB_RE =
  /^(?:pay|purchase|buy|checkout|charge|refund|transfer|withdraw|deposit|payout|donate|subscribe|sell|remit)$/u;
const MONEY_NOUN_RE = /^(?:payments?|billing|payouts|subscriptions?)$/u;
const DELETE_VERB_RE =
  /^(?:delete|deletes|remove|removes|purge|trash|wipe|erase|destroy|unlink|empty)$/u;

/** Phrases on a control or in its description that spend or move money. */
const MONEY_TEXT_RE =
  /\b(?:pay(?:ment)?s?|purchase|buy(?: now)?|check ?out|(?:place|submit|complete|confirm|finali[sz]e)(?: (?:your|my|the|this|an?))? order|order (?:now|and pay)|subscribe|donate|transfer (?:money|funds)|send money|withdraw|deposit|refund|top ?up|place (?:a |your )?bid|start (?:free |paid )?(?:trial|membership|subscription)|upgrade (?:plan|now)|renew(?: now)?|add funds|book and pay)\b/iu;
/** Phrases on a control or in its description that delete data. */
const DELETE_TEXT_RE =
  /\b(?:delete|remove|erase|destroy|wipe|purge|empty (?:the )?(?:trash|bin|recycle bin)|close (?:my |your |this )?account|deactivate)\b/iu;
/** Address path parts of a checkout, such as /checkout/step-2. */
const MONEY_PATH_RE =
  /(?:^|[/_.-])(?:checkout|payments?|pay|billing|purchase|place-?order)(?:[/_.-]|$)/iu;
const DESTRUCTIVE_SQL_RE =
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+(?:table\s+)?\w|delete\s+from)\b/iu;

function floorFromShell(
  payload: ToolWriteRequestV1["payload"],
): ApprovalSafetyFloorV1 | undefined {
  const command = text(payload["command"]);
  return command && shellCommandDeletes(command) ? "data_deletion" : undefined;
}

/** Splits "stripe.createPayment_link" into lower-case words. */
export function toolNameWords(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function floorFromName(name: string): ApprovalSafetyFloorV1 | undefined {
  // A folder-scoped key carries a path after its tool name; a folder called
  // "payments" does not make its test command a payment.
  const words = toolNameWords(name.split(/[:/\\\s]/u, 1)[0] ?? "");
  if (words.some((word) => DELETE_VERB_RE.test(word))) return "data_deletion";
  if (words.some((word) => MONEY_VERB_RE.test(word))) return "payment";
  // "list_payments" only reads; "create_payment" does not.
  if (
    words.some((word) => MONEY_NOUN_RE.test(word)) &&
    !words.some((word) => READ_VERB_RE.test(word))
  ) {
    return "payment";
  }
  return undefined;
}

function floorFromText(
  text: string | undefined,
): ApprovalSafetyFloorV1 | undefined {
  if (!text) return undefined;
  if (MONEY_TEXT_RE.test(text)) return "payment";
  if (DELETE_TEXT_RE.test(text)) return "data_deletion";
  return undefined;
}

/** Whether an address or form action belongs to a checkout. */
export function isPaymentAddress(address: string | undefined): boolean {
  if (!address) return false;
  try {
    const url = new URL(address, "https://relative.invalid");
    return (
      MONEY_PATH_RE.test(url.pathname) ||
      /^(?:checkout|pay|payments?|billing)\./iu.test(url.hostname)
    );
  } catch {
    return false;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function floorFromBrowser(
  request: Pick<ToolWriteRequestV1, "fields" | "payload">,
): ApprovalSafetyFloorV1 | undefined {
  const { payload } = request;
  // Text being typed is content, not a control that acts.
  const typing = String(payload["action"] ?? "").includes(".type");
  for (const field of typing ? [] : (request.fields ?? [])) {
    if (/^(?:value|note)\b|url/iu.test(field.label)) continue;
    const found = floorFromText(field.value);
    if (found) return found;
  }
  const found =
    floorFromText(text(payload["summary"])) ??
    floorFromText(text(payload["selector"])?.replace(/[-_#.[\]="']+/gu, " "));
  if (found) return found;
  if (typing) return undefined;
  return isPaymentAddress(text(payload["url"])) ||
    isPaymentAddress(text(payload["formAction"]))
    ? "payment"
    : undefined;
}

/** Apps where a click or key press that cannot be read might buy or delete. */
const OPAQUE_APP_RE =
  /\b(?:safari|chrome|chromium|firefox|edge|msedge|brave|arc|opera|vivaldi|orion|duckduckgo|app store|wallet|finder|explorer|mail|outlook|photos)\b/iu;

function floorFromComputer(
  request: Pick<ToolWriteRequestV1, "fields" | "payload">,
): ApprovalSafetyFloorV1 | undefined {
  const { payload } = request;
  const action = payload["action"];
  if (action === "computer.steps" && Array.isArray(payload["steps"])) {
    for (const step of payload["steps"]) {
      const found = floorFromComputer({
        fields: request.fields ?? [],
        payload: { ...(step as typeof payload), app: payload["app"] ?? "" },
      });
      if (found) return found;
    }
    return undefined;
  }
  const app = text(payload["app"]);
  if (action === "computer.drag") {
    const onto = text(payload["ontoName"]);
    if (/\b(?:trash|bin|recycle)\b/iu.test(onto ?? "")) return "data_deletion";
    return (
      floorFromText(onto) ??
      (!app || OPAQUE_APP_RE.test(app) ? "unverified" : undefined)
    );
  }
  const element = text(payload["elementName"]);
  const summary = request.fields?.find(
    (field) => field.label === "Summary",
  )?.value;
  if (action === "computer.click") {
    const found = floorFromText(element) ?? floorFromText(summary);
    if (found) return found;
    // A bare coordinate in a browser, shop, mail or file app could be anything.
    if (!element && (!app || OPAQUE_APP_RE.test(app))) return "unverified";
  }
  if (action === "computer.key") {
    const found = floorFromText(summary);
    if (found) return found;
    const combo = (text(payload["combo"]) ?? "")
      .replace(/\s+/gu, "")
      .toLowerCase();
    if (
      /(?:^|\+)(?:return|enter|delete|backspace|del)$/u.test(combo) &&
      (!app || OPAQUE_APP_RE.test(app))
    ) {
      return "unverified";
    }
  }
  return undefined;
}

function floorFromMcp(
  payload: ToolWriteRequestV1["payload"],
): ApprovalSafetyFloorV1 | undefined {
  const tool = text(payload["tool"]);
  const named = tool ? floorFromName(tool) : undefined;
  if (named) return named;
  const args = payload["arguments"];
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return undefined;
  }
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") continue;
    if (/^(?:action|operation|method|command|op|verb)$/iu.test(key)) {
      const found = floorFromName(value.slice(0, 200));
      if (found) return found;
    }
    if (/^(?:command|cmd|script)$/iu.test(key) && shellCommandDeletes(value)) {
      return "data_deletion";
    }
    if (
      /^(?:sql|query|statement)$/iu.test(key) &&
      DESTRUCTIVE_SQL_RE.test(value)
    ) {
      return "data_deletion";
    }
  }
  return undefined;
}

/**
 * Why this request must be approved individually by the owner, or undefined
 * when an automatic approval may cover it.
 */
export function approvalSafetyFloor(
  request: Pick<ToolWriteRequestV1, "kind" | "toolName"> &
    Partial<Pick<ToolWriteRequestV1, "fields" | "payload" | "safetyFloor">>,
): ApprovalSafetyFloorV1 | undefined {
  if (request.safetyFloor) return request.safetyFloor;
  // Deleting a file inside an opened project folder is a coding edit with a
  // checkpoint that Undo restores, so Bypass covers it like any other edit.
  if (request.kind === "code.delete" && request.toolName === "code.delete") {
    return undefined;
  }
  const named =
    floorFromName(request.toolName) ??
    (request.kind === "mcp.tool.call"
      ? undefined
      : floorFromName(request.kind));
  if (named) return named;
  const payload = request.payload;
  if (!payload) return undefined;
  const detail = { fields: request.fields ?? [], payload };
  if (/^(?:browser|chrome)\./u.test(request.toolName)) {
    return floorFromBrowser(detail);
  }
  if (request.toolName.startsWith("computer.")) {
    return floorFromComputer(detail);
  }
  if (
    request.kind === "code.host_run" ||
    request.kind === "code.network_run" ||
    request.kind === "code.network_process" ||
    /^code\.(?:host_run|network_run|network_process|run|process_start|verify)\b/u.test(
      request.toolName,
    )
  ) {
    return floorFromShell(payload);
  }
  return request.kind === "mcp.tool.call" ? floorFromMcp(payload) : undefined;
}

/**
 * Applies the floor to a request: one that hits it can only be approved
 * individually, so no session rule, grant or "Always allow" can cover it.
 */
export function withApprovalSafetyFloor(
  request: ToolWriteRequestV1,
): ToolWriteRequestV1 {
  const floor = approvalSafetyFloor(request);
  return floor &&
    (!request.requiresOneTimeApproval || request.safetyFloor !== floor)
    ? { ...request, requiresOneTimeApproval: true, safetyFloor: floor }
    : request;
}
