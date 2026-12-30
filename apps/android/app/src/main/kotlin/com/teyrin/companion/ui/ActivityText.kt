package com.teyrin.companion.ui

import com.teyrin.companion.data.ToolStepDto

internal fun formatOrchestrationStageLabel(status: String): String = when (status.lowercase()) {
    "architecting" -> "Architecting"
    "preparing_worktree" -> "Preparing worktree"
    "implementing" -> "Implementing"
    "verifying" -> "Verifying"
    "repairing" -> "Repairing"
    "escalating" -> "Escalating"
    "awaiting_merge_approval" -> "Awaiting merge approval"
    "merging" -> "Merging"
    "completed" -> "Completed"
    "needs_verification" -> "Needs verification"
    "needs_reconciliation" -> "Needs reconciliation"
    "paused" -> "Paused"
    "failed" -> "Failed"
    "cancelled" -> "Cancelled"
    else -> status.replace('_', ' ').replaceFirstChar { it.uppercase() }
}

internal fun formatEngineLabel(engine: String): String = when (engine.lowercase()) {
    "native" -> "Native"
    "claude-cli" -> "Claude Code"
    "codex-cli" -> "Codex"
    "gemini-cli" -> "Gemini"
    "antigravity-cli" -> "Antigravity"
    "opencode" -> "OpenCode"
    else -> engine
}

internal fun formatStepLabel(label: String, isActive: Boolean): String {
    if (isActive) return label
    val cleaned = label.trim().removeSuffix("…").removeSuffix("...")
    return when {
        cleaned.startsWith("Searching ", ignoreCase = true) ->
            "Searched " + cleaned.substring("Searching ".length)
        cleaned.startsWith("Reading ", ignoreCase = true) ->
            "Read " + cleaned.substring("Reading ".length)
        cleaned.startsWith("Running ", ignoreCase = true) ->
            "Ran " + cleaned.substring("Running ".length)
        cleaned.startsWith("Replacing ", ignoreCase = true) ->
            "Replaced " + cleaned.substring("Replacing ".length)
        cleaned.startsWith("Editing ", ignoreCase = true) ->
            "Edited " + cleaned.substring("Editing ".length)
        cleaned.startsWith("Finding ", ignoreCase = true) ->
            "Found " + cleaned.substring("Finding ".length)
        cleaned.startsWith("Checking ", ignoreCase = true) ->
            "Checked " + cleaned.substring("Checking ".length)
        cleaned.startsWith("Creating ", ignoreCase = true) ->
            "Created " + cleaned.substring("Creating ".length)
        else -> cleaned
    }
}

private val STEP_ARG_KEYS = listOf(
    "path",
    "filePath",
    "from",
    "to",
    "source",
    "destination",
    "pattern",
    "glob",
    "query",
    "command",
    "cmd",
    "branch",
    "url",
    "message",
)

internal fun extractStepArgsMap(argsPreview: String?): Map<String, String> {
    val raw = argsPreview?.trim().orEmpty()
    if (raw.isEmpty()) return emptyMap()
    val result = linkedMapOf<String, String>()
    for (key in STEP_ARG_KEYS) {
        val pattern = Regex(""""$key"\s*:\s*"((?:[^"\\]|\\.)*)"""")
        val match = pattern.find(raw)
        val rawValue = match?.groupValues?.getOrNull(1)?.trim().orEmpty()
        if (rawValue.isNotEmpty()) {
            result[key] = rawValue.replace("\\\"", "\"").replace("\\\\", "\\")
        }
    }
    return result
}

private fun concisePath(rawPath: String): String {
    val normalized = rawPath.replace('\\', '/').trim().trimEnd('/')
    val parts = normalized.split('/').filter { it.isNotEmpty() }
    return when {
        parts.isEmpty() -> rawPath
        parts.size <= 2 -> parts.joinToString("/")
        else -> parts.takeLast(2).joinToString("/")
    }
}

private fun truncateTarget(raw: String, maxChars: Int = 46): String {
    val clean = raw.trim().replace(Regex("""\s+"""), " ")
    return if (clean.length <= maxChars) clean else clean.take(maxChars - 1).trimEnd() + "…"
}

internal fun formatToolStepLabel(
    step: ToolStepDto,
    isActive: Boolean,
): String {
    val args = extractStepArgsMap(step.argsPreview)
    val name = step.name.trim()
    val running = isActive || step.status == "running"

    val target: String? = when (name) {
        "code.move" -> {
            val from = args["from"] ?: args["source"] ?: args["path"]
            val to = args["to"] ?: args["destination"]
            when {
                from != null && to != null -> "${concisePath(from)} → ${concisePath(to)}"
                from != null -> concisePath(from)
                else -> null
            }
        }
        "code.read", "code.edit", "code.replace", "code.delete", "git.diff" ->
            (args["path"] ?: args["filePath"])?.let(::concisePath)
        "code.glob" ->
            (args["pattern"] ?: args["glob"] ?: args["path"])?.let { truncateTarget(it, 42) }
        "code.grep", "code.search" ->
            (args["pattern"] ?: args["query"])?.let { "\"${truncateTarget(it, 36)}\"" }
        "code.run", "code.test", "code.process_start" ->
            (args["command"] ?: args["cmd"])?.let { truncateTarget(it, 48) }
        "git.checkout", "git.push", "git.branch" ->
            (args["branch"] ?: args["name"])?.let { truncateTarget(it, 36) }
        "git.commit" ->
            args["message"]?.let { "\"${truncateTarget(it, 40)}\"" }
        "code.clone" ->
            args["url"]?.replace(Regex("""^https?://(?:www\.)?""", RegexOption.IGNORE_CASE), "")
                ?.let { truncateTarget(it, 42) }
        else ->
            (args["path"] ?: args["filePath"] ?: args["command"] ?: args["cmd"] ?: args["query"] ?: args["pattern"])
                ?.let {
                    if (it.contains('/')) concisePath(it) else truncateTarget(it, 42)
                }
    }

    if (!target.isNullOrBlank()) {
        val withTarget = when (name) {
            "code.read" -> if (running) "Reading $target…" else "Read $target"
            "code.edit" -> if (running) "Editing $target…" else "Edited $target"
            "code.replace" -> if (running) "Replacing text in $target…" else "Replaced text in $target"
            "code.delete" -> if (running) "Deleting $target…" else "Deleted $target"
            "code.move" -> if (running) "Moving $target…" else "Moved $target"
            "code.glob" -> if (running) "Finding $target…" else "Found $target"
            "code.grep", "code.search" -> if (running) "Searching $target…" else "Searched $target"
            "code.run", "code.test" -> if (running) "Running $target…" else "Ran $target"
            "code.process_start" -> if (running) "Starting $target…" else "Started $target"
            "code.clone" -> if (running) "Cloning $target…" else "Cloned $target"
            "git.diff" -> if (running) "Reading diff for $target…" else "Read diff for $target"
            "git.checkout" -> if (running) "Switching to $target…" else "Switched to $target"
            "git.push" -> if (running) "Pushing $target…" else "Pushed $target"
            "git.branch" -> if (running) "Checking branch $target…" else "Checked branch $target"
            "git.commit" -> if (running) "Committing $target…" else "Committed $target"
            else -> null
        }
        if (withTarget != null) return withTarget
    }

    return formatStepLabel(step.label, running)
}

internal fun summarizeStepKinds(steps: List<ToolStepDto>): String {
    var reads = 0
    var edits = 0
    var cmds = 0
    for (step in steps) {
        when {
            step.name in setOf("code.edit", "code.replace", "code.delete", "code.move") -> edits += 1
            step.name in setOf("code.run", "code.test", "code.process_start") -> cmds += 1
            else -> reads += 1
        }
    }
    return buildList {
        if (reads > 0) add("$reads read")
        if (edits > 0) add("$edits edit${if (edits == 1) "" else "s"}")
        if (cmds > 0) add("$cmds cmd${if (cmds == 1) "" else "s"}")
    }.joinToString(", ")
}

internal fun formatStepDuration(durationMs: Long): String = when {
    durationMs < 1_000 -> "${durationMs}ms"
    durationMs < 60_000 -> "${"%.1f".format(durationMs / 1_000.0)}s"
    else -> "${durationMs / 60_000}m ${(durationMs % 60_000) / 1_000}s"
}

internal fun splitMarkdownSections(text: String): List<String> {
    val lines = text.split('\n')
    val sections = mutableListOf<String>()
    val current = mutableListOf<String>()
    var inFence = false
    for (line in lines) {
        val trimmed = line.trim()
        if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
            inFence = !inFence
        }
        if (!inFence && trimmed.isEmpty()) {
            if (current.isNotEmpty()) {
                sections.add(current.joinToString("\n").trim())
                current.clear()
            }
        } else {
            current.add(line)
        }
    }
    if (current.isNotEmpty()) {
        sections.add(current.joinToString("\n").trim())
    }
    return sections.filter { it.isNotEmpty() }
}

internal fun formatFileSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${bytes / 1024} KB"
    else -> "${"%.1f".format(bytes / (1024.0 * 1024.0))} MB"
}

private enum class ActivityKind { READ, SEARCH, EDIT, DELETE, MOVE, COMMAND, GIT, WEATHER, WEB_SEARCH, WEB_FETCH, BROWSER, SCREEN, OTHER }

private fun kindOf(name: String): ActivityKind = when {
    name == "code.read" || name == "files.read" || name == "documents.read" -> ActivityKind.READ
    name in setOf("code.grep", "code.search", "code.glob", "files.search", "files.list", "workspace.search") ->
        ActivityKind.SEARCH
    name in setOf("code.edit", "code.replace", "documents.edit", "workspace.write_file") -> ActivityKind.EDIT
    name == "code.delete" -> ActivityKind.DELETE
    name == "code.move" -> ActivityKind.MOVE
    name in setOf("code.run", "code.test", "code.process_start") -> ActivityKind.COMMAND
    name.startsWith("git.") -> ActivityKind.GIT
    name == "weather.forecast" || name.startsWith("weather.") -> ActivityKind.WEATHER
    name == "web.search" -> ActivityKind.WEB_SEARCH
    name == "web.fetch" -> ActivityKind.WEB_FETCH
    name.startsWith("browser.") -> ActivityKind.BROWSER
    name.startsWith("computer.") -> ActivityKind.SCREEN
    else -> ActivityKind.OTHER
}

private fun counted(count: Int, noun: String, plural: String = "${noun}s") =
    if (count == 1) "1 $noun" else "$count $plural"

/**
 * One plain sentence for everything a reply did, in the order it first happened, for example
 * "Read 2 files, ran 3 commands (1 failed)". Failures are always counted: the line must never
 * read as if everything worked when it did not.
 */
internal fun summarizeActivity(steps: List<ToolStepDto>): String {
    if (steps.isEmpty()) return ""
    val sentence = steps.groupBy { kindOf(it.name.trim()) }.map { (kind, group) ->
        val total = group.size
        val paths = group.map { step ->
            val args = extractStepArgsMap(step.argsPreview)
            args["path"] ?: args["filePath"] ?: args["from"] ?: step.id
        }.distinct().size
        val phrase = when (kind) {
            ActivityKind.READ -> "read ${counted(paths, "file")}"
            ActivityKind.SEARCH -> if (total == 1) "searched files" else "searched files $total times"
            ActivityKind.EDIT -> "edited ${counted(paths, "file")}"
            ActivityKind.DELETE -> "deleted ${counted(paths, "file")}"
            ActivityKind.MOVE -> "moved ${counted(paths, "file")}"
            ActivityKind.COMMAND -> "ran ${counted(total, "command")}"
            ActivityKind.GIT -> "took ${counted(total, "Git step")}"
            ActivityKind.WEATHER -> "checked the weather"
            ActivityKind.WEB_SEARCH -> if (total == 1) "searched the web" else "searched the web $total times"
            ActivityKind.WEB_FETCH -> "read ${counted(total, "web page")}"
            ActivityKind.BROWSER -> "took ${counted(total, "browser step")}"
            ActivityKind.SCREEN -> "took ${counted(total, "step")} on your computer"
            ActivityKind.OTHER -> "used ${counted(total, "tool")}"
        }
        val problems = listOf("failed" to "failed", "denied" to "declined", "stopped" to "stopped")
            .mapNotNull { (status, word) ->
                group.count { it.status.equals(status, ignoreCase = true) }.takeIf { it > 0 }?.let { "$it $word" }
            }
        if (problems.isEmpty()) phrase else "$phrase (${problems.joinToString(", ")})"
    }.joinToString(", ")
    return sentence.replaceFirstChar { it.uppercase() }
}

/** What the live line says while a reply is being worked on. */
internal fun describeCurrentWork(
    steps: List<ToolStepDto>,
    hasContent: Boolean,
    isStopping: Boolean,
    isWaitingForApproval: Boolean,
): String {
    if (isStopping) return "Stopping"
    if (isWaitingForApproval) return "Waiting for your approval"
    val running = steps.lastOrNull { it.status.equals("running", ignoreCase = true) }
    return when {
        running != null -> formatToolStepLabel(running, isActive = true).trimEnd('…', '.')
        hasContent -> "Writing"
        else -> "Thinking"
    }
}

internal fun formatElapsed(seconds: Long): String = when {
    seconds < 60 -> "${seconds}s"
    seconds < 3_600 -> "${seconds / 60}m ${seconds % 60}s"
    else -> "${seconds / 3_600}h ${(seconds % 3_600) / 60}m"
}
