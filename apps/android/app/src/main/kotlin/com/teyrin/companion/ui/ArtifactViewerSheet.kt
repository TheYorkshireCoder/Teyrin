package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.TextSnippet
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.teyrin.companion.data.CitationDto
import com.teyrin.companion.data.MobileDocumentExporter
import com.teyrin.companion.ui.theme.LocalTeyrinColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Full-screen Mobile Artifact / Canvas Viewer with clean readable layout, Copy All,
 * and zero-dependency native exports to PDF, Word (.docx), and Markdown (.md)
 * via Android FileProvider share sheet.
 */
@Composable
fun ArtifactViewerSheet(
    title: String,
    markdownContent: String,
    subtitle: String? = null,
    citations: List<CitationDto> = emptyList(),
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    var busyFormat by remember { mutableStateOf<String?>(null) }
    var exportNotice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_800)
            copied = false
        }
    }

    fun exportAndShare(format: String) {
        if (busyFormat != null) return
        busyFormat = format
        exportNotice = null
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    when (format) {
                        "pdf" -> {
                            val bytes = MobileDocumentExporter.exportPdfBytes(markdownContent, title, citations)
                            val file = MobileDocumentExporter.writeExportFile(context.cacheDir, title, "pdf", bytes)
                            file to "application/pdf"
                        }
                        "docx" -> {
                            val bytes = MobileDocumentExporter.exportDocxBytes(markdownContent, title, citations)
                            val file = MobileDocumentExporter.writeExportFile(context.cacheDir, title, "docx", bytes)
                            file to "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                        }
                        else -> {
                            val bytes = MobileDocumentExporter.exportMarkdownBytes(markdownContent, citations)
                            val file = MobileDocumentExporter.writeExportFile(context.cacheDir, title, "md", bytes)
                            file to "text/markdown"
                        }
                    }
                }
            }
            busyFormat = null
            result.onSuccess { (file, mime) ->
                MobileDocumentExporter.shareExportedFile(
                    context = context,
                    file = file,
                    mimeType = mime,
                    chooserTitle = "Export ${file.name}",
                )
            }.onFailure { err ->
                exportNotice = err.message ?: "Could not export document."
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        val scheme = MaterialTheme.colorScheme
        val sem = LocalTeyrinColors.current
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = scheme.background,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 18.dp, end = 10.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = title.ifBlank { "Document" },
                            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (!subtitle.isNullOrBlank()) {
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.labelSmall,
                                color = scheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    CircleIconButton(
                        icon = Icons.Rounded.Close,
                        contentDescription = "Close document viewer",
                        onClick = onDismiss,
                    )
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilledTonalButton(
                        onClick = {
                            copyToClipboard(context, title, markdownContent)
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            copied = true
                        },
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Icon(
                            imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (copied) "Copied" else "Copy all",
                            modifier = Modifier.padding(start = 6.dp),
                        )
                    }
                    FilledTonalButton(
                        enabled = busyFormat == null,
                        onClick = { exportAndShare("pdf") },
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.PictureAsPdf,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (busyFormat == "pdf") "Exporting…" else "Export PDF",
                            modifier = Modifier.padding(start = 6.dp),
                        )
                    }
                    FilledTonalButton(
                        enabled = busyFormat == null,
                        onClick = { exportAndShare("docx") },
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Description,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (busyFormat == "docx") "Exporting…" else "Export Word",
                            modifier = Modifier.padding(start = 6.dp),
                        )
                    }
                    FilledTonalButton(
                        enabled = busyFormat == null,
                        onClick = { exportAndShare("md") },
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.TextSnippet,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (busyFormat == "md") "Exporting…" else "Markdown",
                            modifier = Modifier.padding(start = 6.dp),
                        )
                    }
                }

                exportNotice?.let { err ->
                    NoticeBar(
                        text = err,
                        tone = NoticeTone.ERROR,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                        onDismiss = { exportNotice = null },
                    )
                }

                HorizontalDivider(color = sem.border)

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 20.dp, vertical = 18.dp),
                ) {
                    SelectionContainer {
                        MarkdownContent(
                            text = markdownContent,
                            citations = citations,
                        )
                    }
                }
            }
        }
    }
}
