package com.teyrin.companion.ui

import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ToolStepDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TryAgainTest {
    private fun message(
        id: String,
        role: String,
        content: String,
        outcome: String? = null,
        toolSteps: List<ToolStepDto> = emptyList(),
    ) = ChatMessageDto(
        id = id,
        role = role,
        content = content,
        createdAt = "2026-12-29T10:00:00Z",
        outcome = outcome,
        toolSteps = toolSteps,
    )

    private val question = message("u1", "user", "Write an essay")

    @Test
    fun offersTheQuestionAgainOnlyForAnAnswerThatEndedEarly() {
        val stopped = message("r1", "assistant", "You stopped this answer.", outcome = "stopped")
        assertEquals("Write an essay", questionToTryAgain(listOf(question, stopped), stopped))

        val finished = message("a1", "assistant", "Done.")
        assertNull(questionToTryAgain(listOf(question, finished), finished))
    }

    @Test
    fun doesNotOfferAnOlderQuestion() {
        val stopped = message("r1", "assistant", "You stopped this answer.", outcome = "stopped")
        val later = message("u2", "user", "Never mind")
        assertNull(questionToTryAgain(listOf(question, stopped, later), stopped))
    }

    @Test
    fun doesNotOfferRetryAfterCompletedSideEffect() {
        val sentReply = message(
            "r1",
            "assistant",
            "Interrupted after sending.",
            outcome = "interrupted",
            toolSteps = listOf(
                ToolStepDto(id = "t1", name = "gmail.send", label = "Sent email", status = "done"),
            ),
        )
        assertTrue(replyHasCompletedSideEffect(sentReply))
        assertNull(questionToTryAgain(listOf(question, sentReply), sentReply))

        val readReply = message(
            "r2",
            "assistant",
            "Stopped while reading.",
            outcome = "stopped",
            toolSteps = listOf(
                ToolStepDto(id = "t2", name = "web.search", label = "Searched the web", status = "done"),
            ),
        )
        assertFalse(replyHasCompletedSideEffect(readReply))
        assertEquals("Write an essay", questionToTryAgain(listOf(question, readReply), readReply))
    }
}
