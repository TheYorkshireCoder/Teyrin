package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CodeWorkspaceSummaryDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.ModelOptionDto

@Composable
internal fun ConversationTopBar(
    title: String,
    connectionState: ConnectionState,
    hostName: String,
    isDemoMode: Boolean,
    cloudChatActive: Boolean = false,
    canStartIncognito: Boolean,
    onBack: () -> Unit,
    onStartIncognito: () -> Unit,
    onOpenOptions: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding()
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        CircleIconButton(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back", onClick = onBack)
        Column(modifier = Modifier.weight(1f).padding(horizontal = 6.dp)) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.semantics { heading() },
            )
            if (!isDemoMode && connectionState != ConnectionState.CONNECTED) {
                ConnectionStatusPill(
                    state = connectionState,
                    hostName = hostName,
                    cloudChatActive = cloudChatActive,
                )
            }
        }
        if (canStartIncognito) {
            CircleIconButton(
                Icons.Outlined.VisibilityOff,
                contentDescription = "Switch to an incognito chat",
                onClick = onStartIncognito,
            )
        }
        CircleIconButton(Icons.Rounded.MoreVert, contentDescription = "Chat options", onClick = onOpenOptions)
    }
}

internal fun chatModeLabel(mode: String): String = when (mode) {
    "plan" -> "Plan"
    "ask" -> "Chat"
    "build" -> "Build"
    "orchestrate" -> "Orchestrate"
    else -> "Auto"
}

private val CHAT_MODES = listOf(
    Triple("auto", "Auto", "Teyrin works out what the job needs"),
    Triple("plan", "Plan", "Makes a checklist first and changes nothing"),
    Triple("ask", "Chat", "Answers only, no edits"),
    Triple("build", "Build", "Edits files in one folder"),
    Triple("orchestrate", "Orchestrate", "Several workers at once on bigger jobs"),
)

private enum class OptionsPage { ROOT, MODEL, MODE, PROJECT, FOLDER }

/** Everything that used to sit in rows of pills above the message box. */
@Composable
internal fun ChatOptionsSheet(
    state: CompanionUiState,
    modelLabel: String,
    projectLabel: String,
    activeWorkspace: CodeWorkspaceSummaryDto?,
    canAttach: Boolean,
    onDismiss: () -> Unit,
    onPickPhoto: () -> Unit,
    onTakePhoto: () -> Unit,
    onPickDocument: () -> Unit,
    onRefreshModels: () -> Unit,
    onSelectModel: (String) -> Unit,
    onSelectChatMode: (String) -> Unit,
    onSelectProject: (String) -> Unit,
    onSelectCodeWorkspace: (String?) -> Unit,
    onBypassChange: (Boolean) -> Unit,
    onStartObjective: () -> Unit,
) {
    var page by remember { mutableStateOf(OptionsPage.ROOT) }
    val modesAvailable = state.supportsChatModes || state.isDemoMode
    val mode = state.preferences.selectedChatMode

    TeyrinSheet(
        title = when (page) {
            OptionsPage.ROOT -> null
            OptionsPage.MODEL -> "Model"
            OptionsPage.MODE -> "Mode"
            OptionsPage.PROJECT -> "Project"
            OptionsPage.FOLDER -> "Folder"
        },
        onDismiss = onDismiss,
    ) {
        when (page) {
            OptionsPage.ROOT -> {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    AttachTile(Icons.Outlined.CameraAlt, "Camera", canAttach, onTakePhoto, Modifier.weight(1f))
                    AttachTile(Icons.Outlined.Image, "Photos", canAttach, onPickPhoto, Modifier.weight(1f))
                    AttachTile(Icons.Outlined.Description, "Files", canAttach, onPickDocument, Modifier.weight(1f))
                }
                if (!canAttach) {
                    SheetNote("Update Teyrin on your computer to attach files in an incognito chat.")
                } else if (state.isIncognito) {
                    SheetNote("Files in an incognito chat are never saved. 8 MB each at most.")
                }
                GroupPanel {
                    GroupRow(
                        title = "Model",
                        icon = Icons.Outlined.AutoAwesome,
                        value = modelLabel,
                        showChevron = true,
                        onClick = {
                            onRefreshModels()
                            page = OptionsPage.MODEL
                        },
                    )
                    GroupRow(
                        title = "Mode",
                        icon = Icons.Outlined.Tune,
                        subtitle = if (modesAvailable) null else "Update Teyrin on your computer to use modes",
                        value = chatModeLabel(mode),
                        enabled = modesAvailable,
                        showChevron = true,
                        onClick = { page = OptionsPage.MODE },
                    )
                    if (!state.isIncognito) {
                        GroupRow(
                            title = "Project",
                            icon = Icons.Outlined.Folder,
                            value = projectLabel,
                            showChevron = true,
                            onClick = { page = OptionsPage.PROJECT },
                        )
                        if (state.codeWorkspaces.isNotEmpty() || state.supportsCodeWorkspaces || state.isDemoMode) {
                            GroupRow(
                                title = "Folder",
                                icon = Icons.Outlined.Code,
                                value = activeWorkspace?.name ?: "None",
                                showChevron = true,
                                onClick = { page = OptionsPage.FOLDER },
                            )
                        }
                    }
                }
                if (!state.isIncognito) {
                    val showBypass = state.supportsBypassPermissions || state.isDemoMode
                    val showObjective = state.supportsMissionControl || state.isDemoMode
                    if (showBypass || showObjective) {
                        GroupPanel {
                            if (showBypass) {
                                GroupRow(
                                    title = "Work without asking",
                                    icon = Icons.Outlined.Shield,
                                    subtitle = if (state.bypassPermissionsEnabled) {
                                        "On. Purchases and deletions still ask."
                                    } else {
                                        "Off. Teyrin asks before it acts."
                                    },
                                    trailing = {
                                        Switch(checked = state.bypassPermissionsEnabled, onCheckedChange = onBypassChange)
                                    },
                                )
                            }
                            if (showObjective) {
                                GroupRow(
                                    title = "Hand over a bigger job",
                                    icon = Icons.Outlined.Hub,
                                    subtitle = "Set a goal and a spending limit",
                                    showChevron = true,
                                    onClick = onStartObjective,
                                )
                            }
                        }
                    }
                }
            }

            OptionsPage.MODEL -> ModelChoices(
                models = state.models,
                selectedValue = state.selectedModelValue,
                onSelect = {
                    onSelectModel(it)
                    onDismiss()
                },
            )

            OptionsPage.MODE -> GroupPanel {
                for ((value, label, detail) in CHAT_MODES) {
                    GroupRow(
                        title = label,
                        subtitle = detail,
                        selected = value == mode,
                        onClick = {
                            onSelectChatMode(value)
                            onDismiss()
                        },
                    )
                }
            }

            OptionsPage.PROJECT -> GroupPanel {
                GroupRow(
                    title = "No project",
                    selected = state.activeProjectId == "workspace_root",
                    onClick = {
                        onSelectProject("workspace_root")
                        onDismiss()
                    },
                )
                for (item in remember(state.projects) { organizeProjectsHierarchy(state.projects) }) {
                    GroupRow(
                        title = item.project.name,
                        subtitle = item.parentName?.takeIf { item.isChild && it.isNotBlank() }?.let { "In $it" },
                        selected = state.activeProjectId == item.project.id,
                        modifier = Modifier.padding(start = if (item.isChild) 18.dp else 0.dp),
                        onClick = {
                            onSelectProject(item.project.id)
                            onDismiss()
                        },
                    )
                }
            }

            OptionsPage.FOLDER -> {
                val (usable, elsewhere) = state.codeWorkspaces.partition {
                    it.projectId == null || it.projectId == state.activeProjectId
                }
                GroupPanel {
                    GroupRow(
                        title = "None",
                        subtitle = "Chat without a folder",
                        selected = activeWorkspace == null,
                        onClick = {
                            onSelectCodeWorkspace(null)
                            onDismiss()
                        },
                    )
                    for (workspace in usable) {
                        GroupRow(
                            title = workspace.name,
                            subtitle = workspace.branch?.takeIf { it.isNotBlank() },
                            selected = activeWorkspace?.id == workspace.id,
                            onClick = {
                                onSelectCodeWorkspace(workspace.id)
                                onDismiss()
                            },
                        )
                    }
                }
                if (state.codeWorkspaces.isEmpty()) {
                    SheetNote("Open a folder in Teyrin's Code tab on your computer and it will appear here.")
                } else if (elsewhere.isNotEmpty()) {
                    val names = elsewhere.joinToString(", ") { it.name }
                    SheetNote("In other projects: $names. Switch project to use them.")
                }
            }
        }
        if (page != OptionsPage.ROOT) {
            TextButton(onClick = { page = OptionsPage.ROOT }) { Text("All options") }
        }
    }
}

@Composable
private fun ModelChoices(
    models: List<ModelOptionDto>,
    selectedValue: String,
    onSelect: (String) -> Unit,
) {
    val grouped = remember(models) { models.groupBy { it.provider } }
    if (grouped.isEmpty()) SheetNote("Models appear here once your computer is connected.")
    for ((provider, options) in grouped) {
        // "Auto" is its own provider; a heading that repeats the only row says nothing.
        if (options.size > 1 || options.first().label != provider) {
            SectionLabel(provider, modifier = Modifier.padding(start = 6.dp, end = 6.dp, top = 6.dp))
        }
        GroupPanel {
            for (option in options) {
                GroupRow(
                    title = option.label,
                    selected = option.value == selectedValue,
                    onClick = { onSelect(option.value) },
                )
            }
        }
    }
}

@Composable
private fun SheetNote(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 6.dp),
    )
}

@Composable
private fun AttachTile(
    icon: ImageVector,
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ink = MaterialTheme.colorScheme.onSurface.copy(alpha = if (enabled) 1f else 0.4f)
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(22.dp))
            .background(MaterialTheme.colorScheme.surface)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 88.dp)
            .padding(vertical = 16.dp, horizontal = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
    ) {
        Icon(icon, contentDescription = null, tint = ink, modifier = Modifier.size(26.dp))
        Text(label, style = MaterialTheme.typography.labelLarge, color = ink, maxLines = 1)
    }
}
