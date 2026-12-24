/**
 * One rule for which environment variables are credentials. Every command
 * Teyrin starts on the owner's behalf (host shell, Seatbelt sandbox, Orchestrate
 * verification, voice helpers) drops them, so keys never reach a child process.
 */

/** Names that are credentials, by naming convention. */
const SECRET_NAME_RE =
  /(?:^|_)(?:API_?KEYS?|KEYS?|TOKENS?|SECRETS?|PASS(?:WORD|WD|PHRASE)?|CREDENTIALS?|AUTH(?:_KEY|_TOKEN)?|PRIVATE(?:_?KEY)?|COOKIES?|SESSION(?:_?ID)?|BEARER|OAUTH|PAT|DSN|CONNECTION_?STRING)(?:_|$)/iu;

/** Providers whose every variable is treated as a credential. */
const SECRET_PROVIDER_PREFIX_RE =
  /^(?:ANTHROPIC|OPENAI|GEMINI|OPENROUTER|DEEPSEEK|TAVILY|PERPLEXITY|FIRECRAWL|VERCEL|NETLIFY|NOTION|SLACK|STRIPE|SENTRY|TWILIO|SENDGRID|MAILGUN|EXA|BRAVE|GROQ|XAI|HF|CLOUDFLARE|SUPABASE|GOOGLE|AWS)_/iu;

/** Well-known credential or unsafe loader names that the patterns above do not spell out. */
const EXPLICIT_SECRET_NAMES = new Set<string>([
  "AWS_ACCESS_KEY_ID",
  "AZURE_CLIENT_SECRET",
  "DYLD_INSERT_LIBRARIES",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NODE_AUTH_TOKEN",
  "NPM_TOKEN",
]);

/** Not secrets themselves: sockets and paths ordinary dev tools rely on. */
const KEPT_NAMES = new Set<string>([
  "GPG_AGENT_INFO",
  "SSH_AUTH_SOCK",
  "XAUTHORITY",
]);

/** A URL carrying credentials: scheme://user:password@host or https://token@host */
const URL_WITH_PASSWORD_RE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@|(?:git\+)?https?:\/\/[^\s/@]+@)/iu;

/** Values that are credentials whatever the variable is called. */
const SECRET_VALUE_RE =
  /^(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,})/u;

/**
 * Indexed Git config variables (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`,
 * `GIT_CONFIG_VALUE_<n>`) form an atomic tuple. Stripping `GIT_CONFIG_KEY_*`
 * alone via `SECRET_NAME_RE` leaves a broken count/value pair that makes `git`
 * exit 128 (`fatal: missing config key`). Drop the entire inherited indexed
 * family atomically; callers that need Git settings rebuild them explicitly.
 */
const INHERITED_INDEXED_GIT_CONFIG_RE =
  /^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_.*)$/iu;

export function isInheritedIndexedGitConfigVar(name: string): boolean {
  return INHERITED_INDEXED_GIT_CONFIG_RE.test(name);
}

export function isSecretEnvEntry(name: string, value: string): boolean {
  const upper = name.toUpperCase();
  if (KEPT_NAMES.has(upper)) return false;
  if (upper.startsWith("TEYRIN_")) return true;
  if (EXPLICIT_SECRET_NAMES.has(upper)) return true;
  if (SECRET_NAME_RE.test(name) || SECRET_PROVIDER_PREFIX_RE.test(name)) {
    return true;
  }
  const trimmed = value.trim();
  return URL_WITH_PASSWORD_RE.test(trimmed) || SECRET_VALUE_RE.test(trimmed);
}

/**
 * A copy of `source` without credentials, Teyrin's own variables, or inherited
 * indexed `GIT_CONFIG_*` tuples.
 */
export function withoutSecretEnv(
  source: NodeJS.ProcessEnv,
  dropped: ReadonlySet<string> = new Set(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (dropped.has(name.toUpperCase())) continue;
    if (isInheritedIndexedGitConfigVar(name)) continue;
    if (isSecretEnvEntry(name, value)) continue;
    env[name] = value;
  }
  return env;
}

/**
 * Replaces any indexed `GIT_CONFIG_*` variables on `env` with a complete,
 * valid set of trusted `[key, value]` entries (or removes all of them when
 * `entries` is empty).
 */
export function applyTrustedGitConfig(
  env: NodeJS.ProcessEnv,
  entries: readonly (readonly [string, string])[],
): NodeJS.ProcessEnv {
  for (const name of Object.keys(env)) {
    if (isInheritedIndexedGitConfigVar(name)) {
      delete env[name];
    }
  }
  if (entries.length === 0) return env;
  env["GIT_CONFIG_COUNT"] = String(entries.length);
  for (let index = 0; index < entries.length; index += 1) {
    const [key, value] = entries[index]!;
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return env;
}
