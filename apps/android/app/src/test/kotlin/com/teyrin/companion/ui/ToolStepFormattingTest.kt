package com.teyrin.companion.ui

import com.teyrin.companion.data.ApprovalFieldDto
import com.teyrin.companion.data.ToolStepDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ToolStepFormattingTest {

    @Test
    fun `formats tool steps with target file path and command from argsPreview`() {
        val readStep = ToolStepDto(
            id = "1",
            name = "code.read",
            label = "Reading code",
            status = "completed",
            argsPreview = """{"path":"/Users/hedley/Developer/PPC Lab/apps/web/dhtmlx-spike.ts"}""",
            durationMs = 12,
        )
        assertEquals("Read web/dhtmlx-spike.ts", formatToolStepLabel(readStep, isActive = false))
        assertEquals("Reading web/dhtmlx-spike.ts…", formatToolStepLabel(readStep, isActive = true))

        val cmdStep = ToolStepDto(
            id = "2",
            name = "code.run",
            label = "Running a command…",
            status = "running",
            argsPreview = """{"command":"npx playwright test tests/gantt-spike.spec.ts"}""",
        )
        assertEquals(
            "Running npx playwright test tests/gantt-spike.spec.ts…",
            formatToolStepLabel(cmdStep, isActive = true),
        )
    }

    @Test
    fun `falls back to clean past tense when argsPreview is absent`() {
        val step = ToolStepDto(
            id = "3",
            name = "code.run",
            label = "Running a command…",
            status = "completed",
        )
        assertEquals("Ran a command", formatToolStepLabel(step, isActive = false))
    }

    @Test
    fun `summarizes step kinds cleanly`() {
        val steps = listOf(
            ToolStepDto("1", "code.read", "Read code", "completed"),
            ToolStepDto("2", "code.grep", "Searched code", "completed"),
            ToolStepDto("3", "code.edit", "Edited code", "completed"),
            ToolStepDto("4", "code.run", "Ran command", "completed"),
        )
        assertEquals("2 read, 1 edit, 1 cmd", summarizeStepKinds(steps))
    }

    @Test
    fun `splits markdown sections without breaking fenced code blocks`() {
        val text = """
            First note.

            ```kotlin
            fun demo() {

                println("ok")
            }
            ```

            Final summary.
        """.trimIndent()
        val sections = splitMarkdownSections(text)
        assertEquals(3, sections.size)
        assertEquals("First note.", sections[0])
        assertEquals("Final summary.", sections[2])
    }

    private fun step(id: String, name: String, status: String = "completed", args: String? = null) =
        ToolStepDto(id, name, name, status, argsPreview = args)

    @Test
    fun `activity summary reads as one sentence and never hides a failure`() {
        assertEquals("", summarizeActivity(emptyList()))
        assertEquals(
            "Read 2 files, edited 1 file, ran 3 commands (1 failed, 1 declined)",
            summarizeActivity(
                listOf(
                    step("1", "code.read", args = """{"path":"a.ts"}"""),
                    step("2", "code.read", args = """{"path":"b.ts"}"""),
                    step("3", "code.edit", args = """{"path":"a.ts"}"""),
                    step("4", "code.edit", args = """{"path":"a.ts"}"""),
                    step("5", "code.run", "failed"),
                    step("6", "code.run"),
                    step("7", "code.run", "denied"),
                ),
            ),
        )
        assertEquals("Used 1 tool (1 failed)", summarizeActivity(listOf(step("1", "gmail.send", "failed"))))
        assertEquals(
            "Read 2 web pages (1 failed)",
            summarizeActivity(
                listOf(
                    step("1", "web.fetch", "completed"),
                    step("2", "web.fetch", "failed"),
                ),
            ),
        )
        assertEquals(
            "Took 2 browser steps (1 failed)",
            summarizeActivity(
                listOf(
                    step("1", "browser.open", "completed"),
                    step("2", "browser.read_page", "failed"),
                ),
            ),
        )
    }

    @Test
    fun `live line says what is happening now`() {
        val running = listOf(step("1", "code.read"), step("2", "code.run", "running", """{"command":"pnpm test"}"""))
        assertEquals("Running pnpm test", describeCurrentWork(running, true, isStopping = false, isWaitingForApproval = false))
        assertEquals("Waiting for your approval", describeCurrentWork(running, true, isStopping = false, isWaitingForApproval = true))
        assertEquals("Stopping", describeCurrentWork(running, true, isStopping = true, isWaitingForApproval = true))
        assertEquals("Thinking", describeCurrentWork(emptyList(), false, isStopping = false, isWaitingForApproval = false))
        assertEquals("Writing", describeCurrentWork(emptyList(), true, isStopping = false, isWaitingForApproval = false))
    }

    @Test
    fun `elapsed time stays short`() {
        assertEquals("9s", formatElapsed(9))
        assertEquals("2m 5s", formatElapsed(125))
        assertEquals("1h 1m", formatElapsed(3_661))
    }

    @Test
    fun `an approval payload that says more than its fields is never treated as redundant`() {
        val fields = listOf(ApprovalFieldDto("To", "sam@example.com"))
        assertTrue(isApprovalPayloadRedundant("Send email", null, fields, "To: sam@example.com"))
        assertFalse(isApprovalPayloadRedundant("Send email", null, fields, "To: sam@example.com, other@example.net"))
        assertFalse(isApprovalPayloadRedundant("Send email", null, fields, "To: sam@example.com\nBcc: other@example.net"))
    }

    @Test
    fun `chat previews drop markdown symbols`() {
        assertEquals("Plan First, run build", plainPreview("## Plan\n- **First**, run `build`"))
    }
}
