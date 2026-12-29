export type SecureKeyEntryTarget =
  | "alibaba"
  | "allmodels"
  | "anthropic"
  | "artificial_analysis"
  | "brave"
  | "cloudflare"
  | "deepseek"
  | "firecrawl"
  | "generic"
  | "github"
  | "google"
  | "google_oauth"
  | "backup_passphrase"
  | "calendar_password"
  | "cloud_sync_recovery_key"
  | "mail_password"
  | "mcp_env"
  | "mcp_token"
  | "minimax"
  | "mistral"
  | "netlify"
  | "notion"
  | "nvidia"
  | "openai"
  | "openrouter"
  | "perplexity"
  | "sentry"
  | "supabase"
  | "tavily"
  | "vercel";

export interface SecureKeyEntryRequest {
  readonly configuration?: {
    readonly host: string;
    readonly model: string;
    readonly path: string;
  };
  readonly label: string;
  /**
   * A renderer-independent, main-captured resource binding. When present it is
   * displayed in the isolated window and repeated in the native confirmation
   * before the entered credential is released to the connector runtime.
   */
  readonly resource?: {
    readonly identifier: string;
    readonly label: string;
  };
  readonly target: SecureKeyEntryTarget;
  /**
   * What the window collects. "token" (the default) is a single-line API key
   * or access token: trimmed, no spaces, at least 8 characters. "password" is
   * an app password or passphrase: spaces are kept and only the length is
   * bounded.
   */
  readonly secretKind?: "password" | "token";
  /** The label above the input; defaults to "API key". */
  readonly fieldLabel?: string;
  /** Ask for the value twice; the window only submits when both match. */
  readonly confirmValue?: boolean;
  /** Main-written text for the native confirmation shown before saving. */
  readonly confirmation?: string;
  /** Main-written heading; defaults to "Add {label} key". */
  readonly heading?: string;
  /**
   * Main-only, for flows that collect several values: this window submits
   * without its own confirmation because the flow's last window confirms
   * everything at once, before anything is saved.
   */
  readonly deferConfirmation?: boolean;
}

const MINIMUM_KEY_LENGTH = 8;
const MAXIMUM_KEY_LENGTH = 2048;

export function assertSecureKeyEntryValue(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("The API key entry is invalid.");
  }
  const key = value.trim();
  if (
    key.length < MINIMUM_KEY_LENGTH ||
    key.length > MAXIMUM_KEY_LENGTH ||
    /\s/.test(key)
  ) {
    throw new TypeError("Enter a valid API key.");
  }
  return key;
}

export function assertSecureKeyEntrySecret(
  request: Pick<SecureKeyEntryRequest, "secretKind">,
  value: unknown,
): string {
  if (request.secretKind !== "password") {
    return assertSecureKeyEntryValue(value);
  }
  if (typeof value !== "string") {
    throw new TypeError("The password entry is invalid.");
  }
  if (
    value.trim().length === 0 ||
    value.length > MAXIMUM_KEY_LENGTH ||
    /[\r\n\0]/u.test(value)
  ) {
    throw new TypeError("Enter a valid password.");
  }
  return value;
}

export function createSecureKeyEntryMarkup(
  request: SecureKeyEntryRequest,
): string {
  const heading = request.heading ?? `Add ${request.label} key`;
  const fieldLabel = request.fieldLabel ?? "API key";
  const confirmField = request.confirmValue
    ? `<label for="secure-key-confirm">Confirm ${escapeHtml(fieldLabel.toLowerCase())}
          <input id="secure-key-confirm" type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" required />
        </label>`
    : "";
  const destination = request.configuration
    ? `<p><strong>Destination:</strong> ${escapeHtml(request.configuration.host)}${escapeHtml(request.configuration.path)}<br /><strong>Model:</strong> ${escapeHtml(request.configuration.model)}</p>`
    : "";
  const resource = request.resource
    ? `<p><strong>${escapeHtml(request.resource.label)}:</strong> ${escapeHtml(request.resource.identifier)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; connect-src 'none'; form-action 'none'; img-src 'none'" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(heading)}</title>
    <style>
      :root { color: #101828; background: #ffffff; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
      body { margin: 0; padding: 24px; }
      main { display: grid; gap: 16px; }
      p { margin: 0; color: #475467; line-height: 1.5; }
      h1 { margin: 0; font-size: 20px; }
      label { display: grid; gap: 7px; color: #344054; font-size: 14px; font-weight: 600; }
      input { min-height: 42px; padding: 0 11px; border: 1px solid #98a2b3; border-radius: 8px; color: #101828; font: inherit; }
      input:focus { outline: 3px solid #b9e6fe; border-color: #0ba5ec; }
      button { min-height: 42px; border: 0; border-radius: 8px; background: #0b9ed9; color: #ffffff; cursor: pointer; font: inherit; font-weight: 700; }
      button:disabled { cursor: wait; opacity: .72; }
      #status { min-height: 20px; color: #475467; font-size: 13px; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(heading)}</h1>
      <p>This isolated window sends what you type directly to Teyrin's protected desktop process. It is kept in encrypted secure storage and is never shown in the main app.</p>
      ${destination}
      ${resource}
      <form id="secure-key-form">
        <label for="secure-key-input">${escapeHtml(fieldLabel)}
          <input id="secure-key-input" type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" required />
        </label>
        ${confirmField}
        <p id="status" role="status"></p>
        <button id="secure-key-submit" type="submit">Save securely</button>
      </form>
    </main>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const escaped: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "'": "&#39;",
      '"': "&quot;",
    };
    return escaped[character] ?? character;
  });
}
