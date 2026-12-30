package com.teyrin.companion.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import kotlin.coroutines.coroutineContext
import kotlin.math.roundToInt
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive

private const val STREAM_MIN_DT_MS = 8L
private const val STREAM_MAX_DT_MS = 50L
private const val STREAM_BASE_CHARS_PER_SEC = 55.0
private const val STREAM_CATCHUP_PER_BACKLOG_CHAR = 6.0
private const val STREAM_TAG_LOOKBACK = 80
private val RICH_CARD_OPEN_REGEX = Regex("""```teyrin-[a-z-]+[ \t]*\r?\n""", RegexOption.IGNORE_CASE)
private val CITATION_TAG_OPEN_REGEX = Regex("""\[\[(?:cite|source):""", RegexOption.IGNORE_CASE)

/**
 * Advances a displayed streaming prefix length smoothly towards [targetText.length].
 * Glides steadily during token trickle and accelerates proportionally when network bursts arrive,
 * without splitting UTF-16 surrogate pairs, flashing partial citation tags, or trickling hidden
 * rich-card JSON payloads once the closing fence is already present.
 */
internal fun advanceSmoothedStreamLength(
    currentDisplayed: Int,
    targetText: String,
    dtMs: Long,
): Int {
    val targetLen = targetText.length
    if (currentDisplayed >= targetLen) return targetLen
    val safeCurrent = currentDisplayed.coerceAtLeast(0)
    val clampedDt = dtMs.coerceIn(STREAM_MIN_DT_MS, STREAM_MAX_DT_MS)
    val backlog = targetLen - safeCurrent
    val charsPerSec = STREAM_BASE_CHARS_PER_SEC + backlog * STREAM_CATCHUP_PER_BACKLOG_CHAR
    val step = ((charsPerSec * clampedDt) / 1000.0).roundToInt().coerceIn(1, backlog)
    var next = (safeCurrent + step).coerceAtMost(targetLen)

    // Never leave a half-written UTF-16 surrogate pair visible.
    if (next in 1 until targetLen && Character.isHighSurrogate(targetText[next - 1])) {
        next += 1
    }

    // Reveal completed rich-card fences atomically so JSON never dribbles across frames.
    next = adjustForRichCardFence(safeCurrent, next, targetText)

    // Never stop midway through `[[cite:...]]` or `[[source:...]]`.
    next = adjustForCitationTag(next, targetText)

    // Guard surrogate pair again after tag/fence snapping.
    if (next in 1 until targetLen && Character.isHighSurrogate(targetText[next - 1])) {
        next += 1
    }
    return next.coerceIn(0, targetLen)
}

private fun adjustForRichCardFence(
    safeCurrent: Int,
    candidateNext: Int,
    targetText: String,
): Int {
    if (candidateNext <= safeCurrent || !targetText.contains("```teyrin-", ignoreCase = true)) {
        return candidateNext
    }
    var searchFrom = maxOf(0, safeCurrent - 16)
    while (searchFrom < targetText.length) {
        val openMatch = RICH_CARD_OPEN_REGEX.find(targetText, searchFrom) ?: break
        val openStart = openMatch.range.first
        if (openStart > candidateNext) break
        val bodyStart = openMatch.range.last + 1
        val closeIdx = targetText.indexOf("\n```", bodyStart)
        if (closeIdx >= 0) {
            val fenceEnd = closeIdx + 4
            val afterNewline = if (fenceEnd < targetText.length && targetText[fenceEnd] == '\n') {
                fenceEnd + 1
            } else {
                fenceEnd
            }
            if (candidateNext in openStart until afterNewline) {
                return afterNewline
            }
            searchFrom = afterNewline
        } else {
            // Incomplete fence still streaming in: hold before its opening fence.
            if (candidateNext in (openStart + 1) until targetText.length) {
                return openStart
            }
            break
        }
    }
    return candidateNext
}

private fun adjustForCitationTag(
    candidateNext: Int,
    targetText: String,
): Int {
    val targetLen = targetText.length
    if (candidateNext <= 0 || candidateNext >= targetLen) return candidateNext
    val lookbackStart = (candidateNext - STREAM_TAG_LOOKBACK).coerceAtLeast(0)
    val openIndex = targetText.lastIndexOf("[[", startIndex = (candidateNext - 1).coerceAtLeast(0))
    if (openIndex < lookbackStart) return candidateNext
    val matchesKnownPrefix =
        CITATION_TAG_OPEN_REGEX.matchAt(targetText, openIndex) != null ||
            (openIndex + 2 <= targetLen && (
                "[[cite:".startsWith(targetText.substring(openIndex, minOf(targetLen, openIndex + 7)), ignoreCase = true) ||
                    "[[source:".startsWith(targetText.substring(openIndex, minOf(targetLen, openIndex + 9)), ignoreCase = true)
                ))
    if (!matchesKnownPrefix) return candidateNext
    val alreadyClosedBeforeNext = targetText.indexOf("]]", openIndex)
    if (alreadyClosedBeforeNext in openIndex until candidateNext) {
        return candidateNext
    }
    val closeAfterNext = targetText.indexOf("]]", candidateNext)
    return if (closeAfterNext >= 0) {
        (closeAfterNext + 2).coerceAtMost(targetLen)
    } else {
        openIndex
    }
}

private fun commonPrefixLength(a: String, b: String): Int {
    val limit = minOf(a.length, b.length)
    var i = 0
    while (i < limit && a[i] == b[i]) i += 1
    return i
}

@Composable
internal fun rememberSmoothedStreamText(
    messageId: String,
    targetText: String,
    isStreaming: Boolean,
): String {
    // Initialize to full length so opening an existing or mid-stream chat never replays old text.
    var displayedLength by remember(messageId) { mutableIntStateOf(targetText.length) }
    var prevTarget by remember(messageId) { mutableStateOf(targetText) }
    val latestTarget = rememberUpdatedState(targetText)

    SideEffect {
        if (!isStreaming) {
            displayedLength = targetText.length
            prevTarget = targetText
            return@SideEffect
        }
        val compareLen = minOf(displayedLength, prevTarget.length)
        val prefixMutated =
            targetText.length < displayedLength ||
                (compareLen > 0 && !targetText.startsWith(prevTarget.substring(0, compareLen)))
        if (prefixMutated) {
            displayedLength = commonPrefixLength(prevTarget, targetText).coerceAtMost(targetText.length)
        }
        prevTarget = targetText
    }

    LaunchedEffect(messageId, isStreaming) {
        if (!isStreaming) return@LaunchedEffect
        var lastFrameNanos = 0L
        while (coroutineContext.isActive) {
            val target = latestTarget.value
            if (displayedLength >= target.length) {
                lastFrameNanos = 0L
                snapshotFlow { latestTarget.value.length }.first { it != displayedLength }
                continue
            }
            withFrameNanos { frameNanos ->
                val dtMs = if (lastFrameNanos == 0L) {
                    16L
                } else {
                    ((frameNanos - lastFrameNanos) / 1_000_000L).coerceIn(STREAM_MIN_DT_MS, STREAM_MAX_DT_MS)
                }
                lastFrameNanos = frameNanos
                val currentTarget = latestTarget.value
                val next = advanceSmoothedStreamLength(displayedLength, currentTarget, dtMs)
                if (next != displayedLength) {
                    displayedLength = next
                } else if (displayedLength < currentTarget.length) {
                    // Holding back for an unclosed trailing citation tag or rich-card fence.
                    // Wait for more text rather than busy-spinning every frame.
                    return@withFrameNanos
                }
            }
            val afterTarget = latestTarget.value
            if (
                displayedLength < afterTarget.length &&
                advanceSmoothedStreamLength(displayedLength, afterTarget, 16L) == displayedLength
            ) {
                val stalledAt = afterTarget.length
                lastFrameNanos = 0L
                snapshotFlow { latestTarget.value.length }.first { it != stalledAt }
            }
        }
    }

    return if (!isStreaming || displayedLength >= targetText.length) {
        targetText
    } else {
        targetText.substring(0, displayedLength.coerceAtLeast(0))
    }
}
