package com.teyrin.companion.ui

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.ui.theme.LocalTeyrinColors

/**
 * One pill: options, text, voice, then send or stop. While Teyrin is working the owner can still
 * type; sending then queues the message, and Stop stays visible beside it the whole time.
 */
@Composable
internal fun ConversationComposer(
    draft: String,
    onDraftChange: (String) -> Unit,
    isIncognito: Boolean,
    isGenerating: Boolean,
    isStopping: Boolean = false,
    canQueue: Boolean = false,
    destinationLabel: String = "",
    attachingCount: Int,
    pendingAttachments: List<PendingAttachment>,
    onOpenOptions: () -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onVoiceInputClick: () -> Unit,
    onStartVoiceConversation: () -> Unit = {},
    onStop: () -> Unit,
    onSend: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(scheme.background)
            .navigationBarsPadding()
            .imePadding()
            .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 10.dp),
    ) {
        if (destinationLabel.isNotBlank()) {
            Text(
                text = destinationLabel,
                style = MaterialTheme.typography.labelSmall,
                color = scheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp),
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(30.dp))
                .background(scheme.surface)
                .border(1.dp, LocalTeyrinColors.current.border, RoundedCornerShape(30.dp)),
        ) {
            if (attachingCount > 0 || pendingAttachments.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(start = 12.dp, end = 12.dp, top = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (attachingCount > 0) {
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(16.dp))
                                .background(scheme.surfaceVariant)
                                .heightIn(min = 56.dp)
                                .padding(horizontal = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                            Text(
                                text = if (attachingCount == 1) "Preparing file" else "Preparing $attachingCount files",
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    }
                    for (att in pendingAttachments) {
                        AttachmentChip(
                            att = att,
                            isEphemeral = isIncognito,
                            onRemove = { onRemoveAttachment(att.localId) },
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(6.dp),
                verticalAlignment = Alignment.Bottom,
            ) {
                CircleIconButton(
                    icon = Icons.Rounded.Add,
                    contentDescription = "Add files and chat options",
                    onClick = onOpenOptions,
                )
                BasicTextField(
                    value = draft,
                    onValueChange = onDraftChange,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = scheme.onSurface),
                    cursorBrush = SolidColor(scheme.primary),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    maxLines = 7,
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 6.dp, vertical = 11.dp),
                    decorationBox = { field ->
                        Box {
                            if (draft.isEmpty()) {
                                Text(
                                    text = when {
                                        isGenerating && canQueue -> "Queue a message"
                                        isIncognito -> "Incognito message"
                                        else -> "Message Teyrin"
                                    },
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = scheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            field()
                        }
                    },
                )

                val hasDraft = draft.isNotBlank() || pendingAttachments.isNotEmpty()
                val showSend = hasDraft && attachingCount == 0 && (!isGenerating || canQueue)
                if (!showSend) {
                    CircleIconButton(
                        icon = Icons.Rounded.Mic,
                        contentDescription = "Dictate message",
                        onClick = onVoiceInputClick,
                        container = Color.Transparent,
                        tint = scheme.onSurfaceVariant,
                    )
                    if (!isGenerating) {
                        CircleIconButton(
                            icon = Icons.Rounded.GraphicEq,
                            contentDescription = "Start voice conversation",
                            onClick = onStartVoiceConversation,
                            container = scheme.primary,
                            tint = scheme.onPrimary,
                        )
                    }
                }
                if (isGenerating) {
                    CircleIconButton(
                        icon = Icons.Rounded.Stop,
                        contentDescription = if (isStopping) "Stopping" else "Stop generating",
                        onClick = onStop,
                        enabled = !isStopping,
                    )
                }
                if (showSend) {
                    CircleIconButton(
                        icon = Icons.Rounded.ArrowUpward,
                        contentDescription = if (isGenerating) "Queue message" else "Send",
                        onClick = onSend,
                        container = scheme.primary,
                        tint = scheme.onPrimary,
                    )
                }
            }
        }
    }
}

@Composable
private fun AttachmentChip(
    att: PendingAttachment,
    isEphemeral: Boolean = false,
    onRemove: () -> Unit,
) {
    val thumb = remember(att.localId) {
        if (!att.mimeType.startsWith("image/")) null
        else runCatching {
            val bytes = Base64.decode(att.dataBase64, Base64.DEFAULT)
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            val sample = maxOf(1, maxOf(bounds.outWidth, bounds.outHeight) / 96)
            val opts = BitmapFactory.Options().apply { inSampleSize = sample }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)?.asImageBitmap()
        }.getOrNull()
    }

    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(16.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .heightIn(min = 56.dp)
            .padding(start = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (thumb != null) {
            Image(
                bitmap = thumb,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)),
            )
        } else {
            Icon(
                imageVector = Icons.Outlined.Description,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 6.dp).size(22.dp),
            )
        }
        Column(modifier = Modifier.widthIn(max = 140.dp)) {
            Text(
                text = att.fileName,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = if (isEphemeral) "${formatFileSize(att.sizeBytes)} · Not saved" else formatFileSize(att.sizeBytes),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        CircleIconButton(
            icon = Icons.Rounded.Close,
            contentDescription = "Remove ${att.fileName}",
            onClick = onRemove,
            container = Color.Transparent,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            iconSize = 18.dp,
        )
    }
}
