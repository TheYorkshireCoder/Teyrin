package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ProjectSummaryDto
import com.teyrin.companion.data.StandaloneProjectV1
import com.teyrin.companion.data.editableProjectFor
import com.teyrin.companion.ui.theme.LocalTeyrinColors

@Composable
fun ProjectsScreen(
    state: CompanionUiState,
    onSelectProject: (String) -> Unit,
    onSelectCodeWorkspace: (String?) -> Unit = {},
    onCreateProject: (name: String, instructions: String) -> Unit = { _, _ -> },
    onUpdateProject: (projectId: String, name: String, instructions: String) -> Unit = { _, _, _ -> },
    onDeleteProject: (projectId: String) -> Unit = {},
    onRefresh: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val hierarchy = remember(state.projects) {
        organizeProjectsHierarchy(state.projects)
    }
    val chatCounts = remember(state.conversations) {
        state.conversations.filterNot { it.archived }.groupingBy { it.projectId }.eachCount()
    }
    var showCreateDialog by remember { mutableStateOf(false) }
    var editingProject by remember { mutableStateOf<StandaloneProjectV1?>(null) }
    var deletingProject by remember { mutableStateOf<StandaloneProjectV1?>(null) }
    var dialogName by remember { mutableStateOf("") }
    var dialogInstructions by remember { mutableStateOf("") }
    // Projects inside another one stay tucked away until that one is opened,
    // as on the computer. The one in use is never hidden.
    val activeParent = state.projects.firstOrNull { it.id == state.activeProjectId }?.parentProjectId
    var openParents by remember(activeParent) { mutableStateOf(setOfNotNull(activeParent)) }
    val visibleHierarchy = remember(hierarchy, openParents) {
        visibleProjects(hierarchy, openParents)
    }
    val rootChatCount = remember(state.conversations) {
        state.conversations.count { it.projectId.isNullOrBlank() || it.projectId == "workspace_root" }
    }
    val foldersByProject = remember(state.codeWorkspaces) {
        state.codeWorkspaces.groupBy { it.projectId ?: "workspace_root" }
    }

    Column(modifier = modifier.fillMaxSize().background(LocalTeyrinColors.current.sidebar)) {
        ScreenHeader(
            title = "Projects",
            connectionState = state.connectionState,
            hostName = state.hostName,
            isDemoMode = state.isDemoMode,
            lastUpdatedAt = state.lastUpdatedAt,
            cloudChatActive = state.cloudChatActive || state.freeStarterEnabled || state.configuredDirectProviders.isNotEmpty(),
        ) {
            if (!state.isDemoMode) {
                CircleIconButton(
                    icon = Icons.Rounded.Add,
                    contentDescription = "New project",
                    onClick = {
                        dialogName = ""
                        dialogInstructions = ""
                        editingProject = null
                        showCreateDialog = true
                    },
                )
            }
        }

        val syncBanner = state.syncWarning ?: state.errorMessage
        if (!syncBanner.isNullOrBlank()) {
            NoticeBar(
                text = syncBanner,
                tone = NoticeTone.WARNING,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                actionLabel = "Retry",
                onAction = onRefresh,
            )
        }

        PullToSync(isRefreshing = state.isRefreshing, onRefresh = onRefresh, modifier = Modifier.weight(1f)) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Hint("Pick one to see its chats. New chats start there.")
                GroupPanel {
                    for (item in visibleHierarchy) {
                        val project = item.project
                        val collapsed = project.id !in openParents
                        val standalone = editableProjectFor(project, state.standaloneProjects)
                        val baseSubtitle = projectSubtitle(
                            maxOf(project.conversationCount, chatCounts[project.id] ?: 0),
                            foldersByProject[project.id]?.firstOrNull()?.name,
                            projectCount = if (item.isChild) 0 else item.childCount,
                        )
                        val instructionsNote = standalone?.instructions?.takeIf { it.isNotBlank() }?.let { "Custom instructions" }
                        val combinedSubtitle = listOfNotNull(baseSubtitle.takeIf { it.isNotBlank() }, instructionsNote)
                            .joinToString(" · ")
                        GroupRow(
                            title = project.name,
                            leading = { ProjectTile(project) },
                            subtitle = combinedSubtitle,
                            selected = state.activeProjectId == project.id,
                            modifier = Modifier.padding(start = if (item.isChild) 26.dp else 0.dp),
                            trailing = {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    if (standalone != null) {
                                        CircleIconButton(
                                            icon = Icons.Outlined.Edit,
                                            contentDescription = "Edit ${project.name}",
                                            onClick = {
                                                editingProject = standalone
                                                dialogName = standalone.name
                                                dialogInstructions = standalone.instructions
                                                showCreateDialog = true
                                            },
                                            container = Color.Transparent,
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                            iconSize = 18.dp,
                                        )
                                    }
                                    if (standalone != null && standalone.projectId == project.id) {
                                        CircleIconButton(
                                            icon = Icons.Outlined.DeleteOutline,
                                            contentDescription = "Delete ${project.name}",
                                            onClick = { deletingProject = standalone },
                                            container = Color.Transparent,
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                            iconSize = 18.dp,
                                        )
                                    }
                                    if (!item.isChild && item.childCount > 0) {
                                        CircleIconButton(
                                            icon = if (collapsed) Icons.Rounded.ExpandMore else Icons.Rounded.ExpandLess,
                                            contentDescription = if (collapsed) {
                                                "Show projects inside ${project.name}"
                                            } else {
                                                "Hide projects inside ${project.name}"
                                            },
                                            onClick = {
                                                openParents = if (collapsed) {
                                                    openParents + project.id
                                                } else {
                                                    openParents - project.id
                                                }
                                            },
                                            container = Color.Transparent,
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            },
                            onClick = { onSelectProject(project.id) },
                        )
                    }
                    GroupRow(
                        title = "No project",
                        leading = {
                            Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) {
                                Icon(
                                    Icons.Outlined.ChatBubbleOutline,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(22.dp),
                                )
                            }
                        },
                        subtitle = projectSubtitle(rootChatCount, null),
                        selected = state.activeProjectId == "workspace_root",
                        onClick = { onSelectProject("workspace_root") },
                    )
                }

                // A project brings its own folder. Only folders outside every project need choosing here.
                val looseFolders = state.codeWorkspaces.filter { it.projectId == null || it.projectId == "workspace_root" }
                if (looseFolders.isNotEmpty()) {
                    SectionLabel("Other folders", modifier = Modifier.padding(start = 6.dp, end = 6.dp, top = 16.dp))
                    GroupPanel {
                        for (workspace in looseFolders) {
                            val selected = state.activeCodeWorkspaceId == workspace.id
                            GroupRow(
                                title = workspace.name,
                                icon = Icons.Outlined.Folder,
                                subtitle = workspace.branch?.takeIf { it.isNotBlank() },
                                selected = selected,
                                onClick = { onSelectCodeWorkspace(if (selected) null else workspace.id) },
                            )
                        }
                    }
                }
                if (state.projects.isEmpty()) {
                    Hint("Tap + to create a project with custom instructions (synced end-to-end across your devices), or pair your computer.")
                }
            }
        }
    }

    if (showCreateDialog) {
        val editing = editingProject
        AlertDialog(
            onDismissRequest = { showCreateDialog = false },
            title = { Text(if (editing == null) "New project" else "Edit project") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = dialogName,
                        onValueChange = { dialogName = it },
                        label = { Text("Project name") },
                        placeholder = { Text("e.g. House Move or Product Launch") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = dialogInstructions,
                        onValueChange = { dialogInstructions = it },
                        label = { Text("Custom instructions (optional)") },
                        placeholder = { Text("Applied automatically in standalone chats in this project (never used in Incognito or Google-isolated chats).") },
                        minLines = 3,
                        maxLines = 6,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = dialogName.trim().isNotEmpty(),
                    onClick = {
                        val name = dialogName.trim()
                        val instructions = dialogInstructions.trim()
                        showCreateDialog = false
                        if (editing == null) {
                            onCreateProject(name, instructions)
                        } else {
                            onUpdateProject(editing.projectId, name, instructions)
                        }
                    },
                ) { Text(if (editing == null) "Create" else "Save") }
            },
            dismissButton = {
                TextButton(onClick = { showCreateDialog = false }) { Text("Cancel") }
            },
        )
    }

    deletingProject?.let { target ->
        AlertDialog(
            onDismissRequest = { deletingProject = null },
            title = { Text("Delete “${target.name}”?") },
            text = {
                Text("Chats inside this project are kept, but the project and its custom instructions will be removed across synced devices.")
            },
            confirmButton = {
                Button(
                    onClick = {
                        deletingProject = null
                        onDeleteProject(target.projectId)
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) { Text("Delete") }
            },
            dismissButton = {
                TextButton(onClick = { deletingProject = null }) { Text("Cancel") }
            },
        )
    }
}

private val PROJECT_TONES = listOf(0xFF0E8FB8, 0xFF7C5CD6, 0xFF2F9E6B, 0xFFD9822B, 0xFFD2517A, 0xFF4A72D8).map(::Color)

/** The same letter and colour the project has on the computer. */
@Composable
private fun ProjectTile(project: ProjectSummaryDto) {
    val tone = PROJECT_TONES[projectTone(project.id)]
    Box(
        modifier = Modifier
            .size(36.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(tone.copy(alpha = 0.15f)),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = project.name.trim().take(1).uppercase().ifEmpty { "?" },
            style = MaterialTheme.typography.titleMedium,
            color = lerp(MaterialTheme.colorScheme.onSurface, tone, 0.72f),
        )
    }
}

/** Matches the computer's choice, which walks whole characters rather than halves of an emoji. */
internal fun projectTone(id: String): Int {
    var hash = 0
    var index = 0
    while (index < id.length) {
        hash = (hash * 31 + id[index].code) % 997
        index += if (id[index].isHighSurrogate() && index + 1 < id.length) 2 else 1
    }
    return hash % PROJECT_TONES.size
}

@Composable
private fun Hint(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 6.dp),
    )
}

private fun projectSubtitle(chatCount: Int, folderName: String?, projectCount: Int = 0): String = listOfNotNull(
    when (projectCount) {
        0 -> null
        1 -> "1 project"
        else -> "$projectCount projects"
    },
    when (chatCount) {
        0 -> "No chats"
        1 -> "1 chat"
        else -> "$chatCount chats"
    },
    folderName,
).joinToString(" · ")
