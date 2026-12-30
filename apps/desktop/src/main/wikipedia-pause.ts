/**
 * Wikipedia limits how often an app may ask. When it says "too many
 * requests", photos and maps both wait instead of asking again straight away.
 */
const DEFAULT_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 15 * 60_000;

let quietUntil = 0;

export function isWikipediaPausedV1(now = Date.now()): boolean {
  return now < quietUntil;
}

export function noteWikipediaResponseV1(
  response: Response,
  now = Date.now(),
): void {
  if (response.status !== 429 && response.status !== 503) return;
  const asked = Number(response.headers.get("retry-after"));
  const pause =
    Number.isFinite(asked) && asked > 0 ? asked * 1_000 : DEFAULT_PAUSE_MS;
  quietUntil = Math.max(quietUntil, now + Math.min(pause, MAX_PAUSE_MS));
}

export function resetWikipediaPauseForTestsV1(): void {
  quietUntil = 0;
}
