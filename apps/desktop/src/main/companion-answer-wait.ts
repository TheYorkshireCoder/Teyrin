interface RunningAnswerV1 {
  readonly execution: { readonly conversationId: string };
  readonly source?: "companion" | "desktop" | undefined;
}

/** Longest a message typed here waits behind an answer asked for on a phone. */
export const COMPANION_ANSWER_WAIT_MS = 10 * 60_000;

/**
 * A chat answers one message at a time. When a phone and this computer send
 * to the same chat together, the message typed here waits for the phone's
 * answer instead of being refused and lost.
 */
export async function waitForCompanionAnswer(input: {
  readonly completions: ReadonlyMap<string, Promise<unknown>>;
  readonly conversationId: unknown;
  readonly operations: ReadonlyMap<string, RunningAnswerV1>;
  readonly timeoutMs?: number;
}): Promise<void> {
  if (typeof input.conversationId !== "string") return;
  const deadline = Date.now() + (input.timeoutMs ?? COMPANION_ANSWER_WAIT_MS);
  for (;;) {
    const running = [...input.operations].find(
      ([, operation]) =>
        operation.source === "companion" &&
        operation.execution.conversationId === input.conversationId,
    );
    const completion = running && input.completions.get(running[0]);
    const remainingMs = deadline - Date.now();
    if (!completion || remainingMs <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      completion.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingMs);
      }),
    ]);
    clearTimeout(timer);
    // The finished answer is taken off the list just after it settles.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
