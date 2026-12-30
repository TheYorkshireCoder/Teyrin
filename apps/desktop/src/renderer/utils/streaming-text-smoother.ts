import { useEffect, useRef, useState } from "react";

const STREAM_MIN_DT_MS = 8;
const STREAM_MAX_DT_MS = 50;
const STREAM_BASE_CHARS_PER_SEC = 55;
const STREAM_CATCHUP_PER_BACKLOG_CHAR = 6;
const STREAM_TAG_LOOKBACK = 80;
const RICH_CARD_OPEN_RE = /```teyrin-[a-z-]+[ \t]*\r?\n/giu;

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function adjustForRichCardFence(
  safeCurrent: number,
  candidateNext: number,
  targetText: string,
): number {
  if (
    candidateNext <= safeCurrent ||
    !targetText.toLowerCase().includes("```teyrin-")
  ) {
    return candidateNext;
  }
  RICH_CARD_OPEN_RE.lastIndex = Math.max(0, safeCurrent - 16);
  while (RICH_CARD_OPEN_RE.lastIndex < targetText.length) {
    const match = RICH_CARD_OPEN_RE.exec(targetText);
    if (!match) break;
    const openStart = match.index;
    if (openStart > candidateNext) break;
    const bodyStart = openStart + match[0].length;
    const closeIdx = targetText.indexOf("\n```", bodyStart);
    if (closeIdx >= 0) {
      const fenceEnd = closeIdx + 4;
      const afterNewline =
        fenceEnd < targetText.length && targetText[fenceEnd] === "\n"
          ? fenceEnd + 1
          : fenceEnd;
      if (candidateNext >= openStart && candidateNext < afterNewline) {
        return afterNewline;
      }
      RICH_CARD_OPEN_RE.lastIndex = afterNewline;
    } else {
      if (candidateNext > openStart && candidateNext < targetText.length) {
        return openStart;
      }
      break;
    }
  }
  return candidateNext;
}

function adjustForCitationTag(
  candidateNext: number,
  targetText: string,
): number {
  const targetLen = targetText.length;
  if (candidateNext <= 0 || candidateNext >= targetLen) return candidateNext;
  const lookbackStart = Math.max(0, candidateNext - STREAM_TAG_LOOKBACK);
  const openIndex = targetText.lastIndexOf("[[", candidateNext - 1);
  if (openIndex < lookbackStart) return candidateNext;
  const tailLower = targetText
    .slice(openIndex, Math.min(targetLen, openIndex + 9))
    .toLowerCase();
  const matchesKnownPrefix =
    tailLower.startsWith("[[cite:") ||
    tailLower.startsWith("[[source:") ||
    "[[cite:".startsWith(tailLower) ||
    "[[source:".startsWith(tailLower);
  if (!matchesKnownPrefix) return candidateNext;
  const closedBefore = targetText.indexOf("]]", openIndex);
  if (closedBefore >= openIndex && closedBefore < candidateNext) {
    return candidateNext;
  }
  const closeAfter = targetText.indexOf("]]", candidateNext);
  if (closeAfter >= 0) {
    return Math.min(targetLen, closeAfter + 2);
  }
  return openIndex;
}

/**
 * Advances a displayed streaming prefix length smoothly towards `targetText.length`.
 * Glides steadily during token trickle and accelerates proportionally during network bursts,
 * without splitting UTF-16 surrogate pairs, flashing partial citation tags, or trickling
 * hidden rich-card JSON once a closing fence is already present.
 */
export function advanceSmoothedStreamLength(
  currentDisplayed: number,
  targetText: string,
  dtMs: number,
): number {
  const targetLen = targetText.length;
  if (currentDisplayed >= targetLen) return targetLen;
  const safeCurrent = Math.max(0, currentDisplayed);
  const clampedDt = Math.min(
    STREAM_MAX_DT_MS,
    Math.max(STREAM_MIN_DT_MS, dtMs),
  );
  const backlog = targetLen - safeCurrent;
  const charsPerSec =
    STREAM_BASE_CHARS_PER_SEC + backlog * STREAM_CATCHUP_PER_BACKLOG_CHAR;
  const step = Math.min(
    backlog,
    Math.max(1, Math.round((charsPerSec * clampedDt) / 1000)),
  );
  let next = Math.min(targetLen, safeCurrent + step);

  if (
    next > 0 &&
    next < targetLen &&
    isHighSurrogate(targetText.charCodeAt(next - 1))
  ) {
    next += 1;
  }

  next = adjustForRichCardFence(safeCurrent, next, targetText);
  next = adjustForCitationTag(next, targetText);

  if (
    next > 0 &&
    next < targetLen &&
    isHighSurrogate(targetText.charCodeAt(next - 1))
  ) {
    next += 1;
  }
  return Math.min(targetLen, Math.max(0, next));
}

function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

/**
 * Smoothly reveals streaming message text via `requestAnimationFrame` while keeping
 * completed messages, initial chat loads, and reduced-motion sessions synchronous.
 */
export function useSmoothedStreamText(
  messageId: string,
  targetText: string,
  streaming: boolean,
): string {
  const [state, setState] = useState<{
    readonly messageId: string;
    readonly displayedLength: number;
  }>(() => ({
    messageId,
    displayedLength: targetText.length,
  }));
  const prevTargetRef = useRef<{ messageId: string; text: string }>({
    messageId,
    text: targetText,
  });
  const displayedRef = useRef<number>(targetText.length);
  const targetRef = useRef<string>(targetText);
  targetRef.current = targetText;

  const reduced = prefersReducedMotion();
  const isNewMessage = state.messageId !== messageId;
  let effectiveDisplayed =
    !streaming || reduced || isNewMessage
      ? targetText.length
      : Math.min(state.displayedLength, targetText.length);

  if (streaming && !reduced && !isNewMessage) {
    const prev = prevTargetRef.current;
    if (prev.messageId === messageId) {
      const compareLen = Math.min(effectiveDisplayed, prev.text.length);
      const prefixMutated =
        targetText.length < effectiveDisplayed ||
        (compareLen > 0 &&
          targetText.slice(0, compareLen) !== prev.text.slice(0, compareLen));
      if (prefixMutated) {
        effectiveDisplayed = Math.min(
          targetText.length,
          commonPrefixLength(prev.text, targetText),
        );
      }
    }
  }

  useEffect(() => {
    prevTargetRef.current = { messageId, text: targetText };
    if (!streaming || reduced || isNewMessage) {
      displayedRef.current = targetText.length;
      if (
        state.messageId !== messageId ||
        state.displayedLength !== targetText.length
      ) {
        setState({ messageId, displayedLength: targetText.length });
      }
      return;
    }
    displayedRef.current = effectiveDisplayed;
    if (effectiveDisplayed !== state.displayedLength) {
      setState({ messageId, displayedLength: effectiveDisplayed });
    }
    if (displayedRef.current >= targetRef.current.length) {
      return;
    }
    if (
      advanceSmoothedStreamLength(
        displayedRef.current,
        targetRef.current,
        16,
      ) === displayedRef.current
    ) {
      return;
    }
    let rafId = 0;
    let lastTs = 0;
    let cancelled = false;

    const tick = (ts: number) => {
      if (cancelled) return;
      const dtMs =
        lastTs === 0
          ? 16
          : Math.min(STREAM_MAX_DT_MS, Math.max(STREAM_MIN_DT_MS, ts - lastTs));
      lastTs = ts;
      const currentTarget = targetRef.current;
      const next = advanceSmoothedStreamLength(
        displayedRef.current,
        currentTarget,
        dtMs,
      );
      if (next !== displayedRef.current) {
        displayedRef.current = next;
        setState({ messageId, displayedLength: next });
      }
      if (
        displayedRef.current < currentTarget.length &&
        advanceSmoothedStreamLength(displayedRef.current, currentTarget, 16) !==
          displayedRef.current
      ) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [
    effectiveDisplayed,
    isNewMessage,
    messageId,
    reduced,
    state.displayedLength,
    state.messageId,
    streaming,
    targetText,
  ]);

  if (!streaming || reduced || effectiveDisplayed >= targetText.length) {
    return targetText;
  }
  return targetText.slice(0, Math.max(0, effectiveDisplayed));
}
