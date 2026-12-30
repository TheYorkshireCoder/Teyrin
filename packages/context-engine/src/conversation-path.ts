import type {
  CheckpointSummary,
  ConversationProjectionMessage,
} from "@teyrin/contracts";

/**
 * The messages that lead to one turn, leaving out the versions it replaced.
 *
 * Regenerate and Edit never delete anything: the new question says which
 * earlier turn it follows (`turnsBack`), and the old version stays stored.
 * Without `upToEventId` this is the path to the newest turn.
 */
export function conversationPath<
  T extends {
    readonly eventId: string;
    readonly message: { readonly role: string; readonly turnsBack?: number };
  },
>(messages: readonly T[], upToEventId?: string): readonly T[] {
  const end =
    upToEventId === undefined
      ? messages.length - 1
      : messages.findIndex((entry) => entry.eventId === upToEventId);
  const upTo =
    end < 0 || end === messages.length - 1
      ? messages
      : messages.slice(0, end + 1);
  if (!upTo.some((entry) => (entry.message.turnsBack ?? 1) > 1)) return upTo;

  /** The turn each question follows; -1 is the start of the chat. */
  const follows: number[] = [];
  const turnOf = upTo.map((entry) => {
    if (entry.message.role === "user") {
      const turn = follows.length;
      follows.push(Math.max(-1, turn - (entry.message.turnsBack ?? 1)));
    }
    return follows.length - 1;
  });
  const kept = new Set([-1]);
  for (let turn = follows.length - 1; turn >= 0; turn = follows[turn]!)
    kept.add(turn);
  return upTo.filter((_, index) => kept.has(turnOf[index]!));
}

/**
 * The summaries that still tell the story of the current path. One written
 * before a question was asked again may describe the version it replaced.
 */
export function checkpointsOnPath(
  messages: readonly ConversationProjectionMessage[],
  checkpoints: readonly CheckpointSummary[],
): readonly CheckpointSummary[] {
  if (!messages.some((entry) => (entry.message.turnsBack ?? 1) > 1))
    return checkpoints;
  const covered = (
    path: readonly ConversationProjectionMessage[],
    { endSequence, startSequence }: CheckpointSummary,
  ) =>
    path
      .filter(
        ({ sequence }) => sequence >= startSequence && sequence <= endSequence,
      )
      .map(({ eventId }) => eventId)
      .join();
  const path = conversationPath(messages);
  return checkpoints.filter(
    (checkpoint) =>
      covered(path, checkpoint) ===
      covered(
        conversationPath(
          messages.filter(
            ({ occurredAt }) => occurredAt <= checkpoint.createdAt,
          ),
        ),
        checkpoint,
      ),
  );
}
