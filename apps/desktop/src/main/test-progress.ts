/** Tests finished so far, read from a runner's live output. */
export interface TestProgressV1 {
  readonly done: number;
  readonly total?: number;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/gu;
const TOTAL_RE = /\bRunning (\d{1,6}) tests? using\b/u;
const COUNTER_RE = /\[(\d{1,6})\/(\d{1,6})\]/gu;
const LISTED_RE = /^\s*(?:✓|✘|✗|ok|x|-)\s+(\d{1,6})\s+(?:\[|›|-)/gmu;

/**
 * Follows Playwright's line, list and dot-free reporters and any runner that
 * prints `[12/48]`. Anything it does not recognise reports nothing, so the
 * display falls back to the elapsed time.
 */
export function createTestProgressReader(): (
  chunk: string,
) => TestProgressV1 | undefined {
  let total: number | undefined;
  let done = 0;
  return (chunk) => {
    const text = chunk.replace(ANSI_RE, "");
    const before = done;
    const beforeTotal = total;
    const announced = TOTAL_RE.exec(text);
    if (announced) total = Number(announced[1]);
    for (const match of text.matchAll(COUNTER_RE)) {
      const count = Number(match[1]);
      const of = Number(match[2]);
      if (of > 0 && count <= of) {
        done = Math.max(done, count);
        total = of;
      }
    }
    for (const match of text.matchAll(LISTED_RE)) {
      done = Math.max(done, Number(match[1]));
    }
    if (done === before && total === beforeTotal) return undefined;
    return { done, ...(total !== undefined ? { total } : {}) };
  };
}

export function formatTestProgress(progress: TestProgressV1): string {
  return progress.total !== undefined
    ? `${progress.done} of ${progress.total} tests`
    : `${progress.done} test${progress.done === 1 ? "" : "s"} done`;
}
