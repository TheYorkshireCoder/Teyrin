package com.teyrin.companion.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.ReplyReporter
import com.teyrin.companion.data.ReportReason
import kotlinx.coroutines.launch

typealias SendReplyReport = suspend (ReportReason, String, String?) -> Result<Unit>

/** Tells Teyrin about a bad reply without leaving the app. */
@Composable
internal fun ReportReplySheet(reply: String, onSend: SendReplyReport, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var reason by remember { mutableStateOf<ReportReason?>(null) }
    var note by remember { mutableStateOf("") }
    var includeReply by remember { mutableStateOf(false) }
    var isSending by remember { mutableStateOf(false) }
    var isSent by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    if (isSent) {
        TeyrinSheet(title = "Report sent", subtitle = "Thank you. We read every report.", onDismiss = onDismiss) {
            Button(onClick = onDismiss, modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("Done") }
        }
        return
    }
    TeyrinSheet(
        title = "Report this reply",
        subtitle = "This goes to the people who make Teyrin.",
        onDismiss = onDismiss,
    ) {
        GroupPanel {
            for (option in ReportReason.entries) {
                GroupRow(title = option.label, selected = reason == option, onClick = { reason = option })
            }
        }
        OutlinedTextField(
            value = note,
            onValueChange = { note = it.take(ReplyReporter.MAX_NOTE_CHARS) },
            label = { Text("Anything to add? (optional)") },
            maxLines = 4,
            modifier = Modifier.fillMaxWidth(),
        )
        GroupPanel {
            GroupRow(
                title = "Include the reply",
                subtitle = "Sends the text of this one reply. Leave it off if it holds anything private.",
                modifier = Modifier.toggleable(includeReply, role = Role.Switch) { includeReply = it },
                trailing = { Switch(checked = includeReply, onCheckedChange = null) },
            )
        }
        error?.let { NoticeBar(text = it, tone = NoticeTone.ERROR) }
        Button(
            onClick = {
                val chosen = reason ?: return@Button
                isSending = true
                error = null
                scope.launch {
                    onSend(chosen, note, reply.takeIf { includeReply })
                        .onSuccess { isSent = true }
                        .onFailure { error = it.message }
                    isSending = false
                }
            },
            enabled = reason != null && !isSending,
            modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
        ) {
            Text(if (isSending) "Sending" else "Send report", style = MaterialTheme.typography.titleMedium)
        }
    }
}
