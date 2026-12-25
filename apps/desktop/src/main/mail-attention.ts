/**
 * Decides which unread e-mails are worth a person's attention: mail from
 * people, and the few automatic ones that say something has gone wrong.
 * Receipts, newsletters and other bulk mail stay in the inbox, unmentioned.
 *
 * It only sorts what is shown. Mail is untrusted, so nothing here can start
 * an action or change a permission.
 */

export type MailAttentionV1 = "check" | "reply" | "skip";

const AUTOMATIC_ADDRESS =
  /^(?:(?:auto|system)[._-]?(?:confirm|mated|notify|reply)?|alerts?|billing|bounces?|do[._-]?not[._-]?reply|donotreply|e?-?news(?:letters?)?|invoices?|mailer(?:-daemon)?|marketing|messages?|no[._-]?reply|notif(?:ications?|y)|offers?|orders?|payments?|postmaster|promo(?:tions?)?|receipts?|reports?|shipping|statements?|updates?)(?:[+._-].*)?$/iu;
const NEVER_ANSWERS =
  /(?:do[._-]?not[._-]?reply|no[._-]?reply|mailer-daemon|bounces?|notifications?|newsletters?)/iu;
/** Hosts that only ever send bulk mail. */
const BULK_HOST =
  /(?:^|[.@])(?:e|em|email|mail(?:er|ing)?|mktg|marketing|news|newsletters?|notifications?|promo|send)\.[a-z0-9-]+\.[a-z.]{2,}$/iu;
const PERSONAL_HOST =
  /@(?:aol|btinternet|gmail|googlemail|hotmail|icloud|live|mac|me|msn|outlook|proton(?:mail)?|sky|talktalk|virginmedia|yahoo)\.[a-z.]{2,}$/iu;

const ROUTINE =
  /\b(?:receipt|invoice paid|payment (?:received|confirmation|successful)|order (?:confirm\w*|received|#?\d)|your order|dispatched|delivered|out for delivery|newsletter|unsubscribe|view (?:in|this) (?:your )?browser|% off|sale (?:ends|now)|webinar|weekly (?:digest|round-?up)|daily digest|verification code|one-time (?:code|passcode)|security code|sign-?in code|welcome to|thanks for (?:your (?:order|purchase|payment)|signing up)|statement is ready)\b/iu;
const TROUBLE =
  /\b(?:action (?:is )?(?:needed|required)|payment (?:failed|declined|overdue|unsuccessful)|(?:card|domain|certificate|subscription|licen[cs]e|password|membership) (?:is |has |will )?(?:expir\w+|declined)|expires? (?:in|on|soon|today|tomorrow)|final (?:notice|reminder)|overdue|suspend\w*|rejected|failed|outage|incident|security alert|unusual (?:activity|sign-?in)|deadline|due (?:by|in|on|today|tomorrow)|cancelled|canceled)\b/iu;

function addressOf(from: string): string {
  return (/<([^<>\s]+@[^<>\s]+)>/u.exec(from)?.[1] ?? from)
    .trim()
    .toLowerCase();
}

export function mailAttention(mail: {
  readonly from: string;
  readonly snippet: string;
  readonly subject: string;
}): MailAttentionV1 {
  const address = addressOf(mail.from);
  const name = address.split("@")[0] ?? "";
  const automatic =
    NEVER_ANSWERS.test(address) ||
    BULK_HOST.test(address) ||
    (AUTOMATIC_ADDRESS.test(name) && !PERSONAL_HOST.test(address));
  if (!automatic) {
    // A person can forward a receipt, but a shop writes about unsubscribing.
    return /\bunsubscribe\b/iu.test(mail.snippet) ||
      (ROUTINE.test(mail.subject) &&
        !/^(?:re|fwd?)\s*:/iu.test(mail.subject.trim()) &&
        !PERSONAL_HOST.test(address))
      ? "skip"
      : "reply";
  }
  return TROUBLE.test(mail.subject) ? "check" : "skip";
}

/** Reads the sender back out of an item saved by an earlier version. */
export function savedMailAttention(item: {
  readonly draftedAction?: { readonly prompt: string };
  readonly summary: string;
  readonly title: string;
}): MailAttentionV1 {
  const from = /\sFrom: (.+?)\s+Subject: /su.exec(
    item.draftedAction?.prompt ?? "",
  )?.[1];
  return from
    ? mailAttention({ from, snippet: item.summary, subject: item.title })
    : "reply";
}
