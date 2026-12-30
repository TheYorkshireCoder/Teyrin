/**
 * Regenerate and Edit keep the earlier version. A question that was asked
 * again says how many questions back the one it follows is (`turnsBack`), so
 * the chat is a tree and one path through it is on show at a time.
 */
interface TurnMessage {
  readonly content: string;
  readonly id: string;
  readonly role: string;
  readonly turnsBack?: number;
}

/** The version someone chose to look at, until the chat moves on. */
export interface ChosenTurn {
  /** The last turn on show. */
  readonly turn: number;
  /** How many turns there were when it was chosen. */
  readonly turns: number;
}

export interface MessageVersion {
  readonly count: number;
  /** Counted from 1. */
  readonly index: number;
  readonly next?: ChosenTurn;
  readonly previous?: ChosenTurn;
  /** The same words were asked each time, so only the reply differs. */
  readonly sameQuestion: boolean;
}

/** The turn each question follows; -1 is the start of the chat. */
function followsOf(messages: readonly TurnMessage[]): readonly number[] {
  return messages
    .filter(({ role }) => role === "user")
    .map(({ turnsBack }, turn) => Math.max(-1, turn - (turnsBack ?? 1)));
}

function lastTurnShown(
  follows: readonly number[],
  chosen: ChosenTurn | undefined,
): number {
  return chosen &&
    chosen.turns === follows.length &&
    chosen.turn < follows.length
    ? chosen.turn
    : follows.length - 1;
}

export function chatVersions<T extends TurnMessage>(
  messages: readonly T[],
  chosen?: ChosenTurn,
): {
  readonly messages: readonly T[];
  /** By the id of the question. */
  readonly versions: ReadonlyMap<string, MessageVersion>;
} {
  const versions = new Map<string, MessageVersion>();
  if (!messages.some(({ turnsBack }) => (turnsBack ?? 1) > 1))
    return { messages, versions };
  const follows = followsOf(messages);
  const questions = messages.filter(({ role }) => role === "user");
  const shown = new Set([-1]);
  for (
    let turn = lastTurnShown(follows, chosen);
    turn >= 0;
    turn = follows[turn]!
  )
    shown.add(turn);

  /** Choosing a version shows the newest messages that came after it. */
  const choose = (version: number | undefined): ChosenTurn | undefined => {
    if (version === undefined) return undefined;
    let turn = version;
    for (let next = turn; next >= 0; next = follows.lastIndexOf(turn))
      turn = next;
    return { turn, turns: follows.length };
  };
  for (const turn of shown) {
    if (turn < 0) continue;
    const others = follows.flatMap((parent, index) =>
      parent === follows[turn] ? [index] : [],
    );
    if (others.length < 2) continue;
    const at = others.indexOf(turn);
    const next = choose(others[at + 1]);
    const previous = choose(others[at - 1]);
    versions.set(questions[turn]!.id, {
      count: others.length,
      index: at + 1,
      ...(next ? { next } : {}),
      ...(previous ? { previous } : {}),
      sameQuestion: others.every(
        (other) => questions[other]!.content === questions[turn]!.content,
      ),
    });
  }
  let turn = -1;
  return {
    messages: messages.filter(({ role }) => {
      if (role === "user") turn += 1;
      return shown.has(turn);
    }),
    versions,
  };
}

/**
 * How many questions back the next question follows, or undefined when it
 * simply follows the newest one. `replaces` is the question being asked again.
 */
export function turnsBackForNext(
  messages: readonly TurnMessage[],
  chosen: ChosenTurn | undefined,
  replaces?: string,
): number | undefined {
  const follows = followsOf(messages);
  const replaced =
    replaces === undefined
      ? -1
      : messages
          .filter(({ role }) => role === "user")
          .findIndex(({ id }) => id === replaces);
  const after =
    replaced >= 0 ? follows[replaced]! : lastTurnShown(follows, chosen);
  const back = follows.length - after;
  return back > 1 ? back : undefined;
}
