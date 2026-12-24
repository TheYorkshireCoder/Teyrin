package com.teyrin.companion.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConversationSummaryDto
import java.time.Duration
import java.time.Instant

@Composable
fun ChatsScreen(
    state: CompanionUiState,
    onNewChat: () -> Unit,
    onStartIncognito: () -> Unit = {},
    onOpenChat: (String) -> Unit,
    onOpenProjects: () -> Unit = {},
    onRefresh: () -> Unit,
    onRename: (String, String) -> Unit,
    onPin: (String, Boolean) -> Unit,
    onDelete: (String) -> Unit,
    modifier: Modifier = Modifier,
    onlyActiveProject: Boolean = false,
    onShowOnlyActiveProject: (Boolean) -> Unit = {},
) {
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    val filterToActiveProject = onlyActiveProject && state.projects.isNotEmpty()
    var renameTarget by remember { mutableStateOf<ConversationSummaryDto?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<ConversationSummaryDto?>(null) }

    val projectNames = remember(state.projects) {
        state.projects.associate { it.id to it.name }
    }
    val workspacesById = remember(state.codeWorkspaces) {
        state.codeWorkspaces.associateBy { it.id }
    }
    val activeProjectName = remember(state.activeProjectId, projectNames) {
        if (state.activeProjectId == "workspace_root") "No project"
        else projectNames[state.activeProjectId] ?: "No project"
    }

    val filtered = remember(state.conversations, searchQuery, filterToActiveProject, state.activeProjectId, projectNames, workspacesById) {
        val q = searchQuery.trim().lowercase()
        state.conversations.filter { conv ->
            val convProjectId = conv.projectId ?: "workspace_root"
            val matchesScope = !filterToActiveProject || convProjectId == state.activeProjectId
            val matchesQuery = if (q.isEmpty()) {
                true
            } else {
                val pName = if (convProjectId == "workspace_root") "no project" else projectNames[convProjectId].orEmpty().lowercase()
                val wsName = conv.codeWorkspaceId?.let { workspacesById[it]?.name }.orEmpty().lowercase()
                conv.title.lowercase().contains(q) ||
                    conv.preview.lowercase().contains(q) ||
                    pName.contains(q) ||
                    wsName.contains(q)
            }
            matchesScope && matchesQuery
        }
    }
    val pinned = remember(filtered) { filtered.filter { it.pinned } }
    val recent = remember(filtered) { filtered.filterNot { it.pinned } }

    val hasProjects = state.projects.isNotEmpty()
    val rowFor: @Composable (ConversationSummaryDto) -> Unit = { conv ->
        ConversationRow(
            conv = conv,
            place = listOfNotNull(
                conv.projectId?.takeUnless { it.isBlank() || it == "workspace_root" }?.let { projectNames[it] ?: it },
                conv.codeWorkspaceId?.let { workspacesById[it]?.name },
            ).distinct().joinToString(" · "),
            onClick = { onOpenChat(conv.id) },
            onRename = {
                renameTarget = conv
                renameDraft = conv.title
            },
            onPin = { onPin(conv.id, !conv.pinned) },
            onDelete = { deleteTarget = conv },
        )
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        containerColor = MaterialTheme.colorScheme.background,
        floatingActionButton = {
            ExtendedFloatingActionButton(
                onClick = onNewChat,
                shape = RoundedCornerShape(999.dp),
                containerColor = MaterialTheme.colorScheme.primary,
                contentColor = MaterialTheme.colorScheme.onPrimary,
                icon = { Icon(Icons.Rounded.Add, contentDescription = null) },
                text = { Text("New chat", style = MaterialTheme.typography.labelLarge) },
            )
        },
    ) { innerPadding ->
        Column(modifier = Modifier.fillMaxSize().padding(innerPadding)) {
            ScreenHeader(
                title = "Chats",
                connectionState = state.connectionState,
                hostName = state.hostName,
                isDemoMode = state.isDemoMode,
                lastUpdatedAt = state.lastUpdatedAt,
            ) {
                CircleIconButton(
                    icon = Icons.Outlined.VisibilityOff,
                    contentDescription = "New incognito chat",
                    onClick = onStartIncognito,
                )
                CircleIconButton(
                    icon = if (searchOpen) Icons.Rounded.Close else Icons.Rounded.Search,
                    contentDescription = if (searchOpen) "Close search" else "Search chats",
                    onClick = {
                        searchOpen = !searchOpen
                        if (!searchOpen) searchQuery = ""
                    },
                )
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

            if (searchOpen) {
                val focus = remember { FocusRequester() }
                LaunchedEffect(Unit) { focus.requestFocus() }
                TextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    placeholder = { Text("Search titles, projects and folders") },
                    leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
                    singleLine = true,
                    shape = RoundedCornerShape(999.dp),
                    colors = TextFieldDefaults.colors(
                        focusedContainerColor = MaterialTheme.colorScheme.surface,
                        unfocusedContainerColor = MaterialTheme.colorScheme.surface,
                        focusedIndicatorColor = Color.Transparent,
                        unfocusedIndicatorColor = Color.Transparent,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .focusRequester(focus),
                )
            }

            if (hasProjects) {
                SegmentedChoice(
                    options = listOf(false to "All chats", true to activeProjectName),
                    selected = filterToActiveProject,
                    onSelect = onShowOnlyActiveProject,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }

            PullToSync(
                isRefreshing = state.isRefreshing,
                onRefresh = onRefresh,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(top = 4.dp, bottom = 104.dp),
                ) {
                    if (filtered.isEmpty()) {
                        item(key = "empty") {
                            Column(
                                modifier = Modifier.fillParentMaxHeight(0.8f).fillMaxWidth().padding(horizontal = 40.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
                            ) {
                                Text(
                                    text = when {
                                        searchQuery.isNotBlank() -> "Nothing found"
                                        filterToActiveProject -> "No chats in $activeProjectName yet"
                                        state.isRefreshing -> "Getting your chats"
                                        else -> "No chats yet"
                                    },
                                    style = MaterialTheme.typography.titleLarge,
                                    textAlign = TextAlign.Center,
                                )
                                if (searchQuery.isNotBlank() || !state.isRefreshing) {
                                    Text(
                                        text = when {
                                            searchQuery.isNotBlank() -> "Try another word from the title, project or folder."
                                            filterToActiveProject -> "A new chat will start in this project."
                                            else -> "Ask a question, share a photo, or hand Teyrin a job."
                                        },
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                    if (pinned.isNotEmpty()) {
                        item(key = "pinned-label") {
                            SectionLabel("Pinned", modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 10.dp, bottom = 4.dp))
                        }
                        items(pinned, key = { it.id }) { rowFor(it) }
                    }
                    if (recent.isNotEmpty()) {
                        item(key = "recent-label") {
                            SectionLabel("Recent", modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 10.dp, bottom = 4.dp))
                        }
                        items(recent, key = { it.id }) { rowFor(it) }
                    }
                }
            }
        }
    }

    deleteTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("Delete this chat?") },
            text = {
                Text("“${target.title.ifBlank { "Untitled chat" }}” will be deleted from your computer and this phone. This can't be undone.")
            },
            confirmButton = {
                Button(
                    onClick = {
                        onDelete(target.id)
                        deleteTarget = null
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) { Text("Delete") }
            },
            dismissButton = { TextButton(onClick = { deleteTarget = null }) { Text("Cancel") } },
        )
    }

    renameTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            title = { Text("Rename chat") },
            text = {
                OutlinedTextField(
                    value = renameDraft,
                    onValueChange = { renameDraft = it },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (renameDraft.isNotBlank()) onRename(target.id, renameDraft)
                        renameTarget = null
                    },
                ) { Text("Save") }
            },
            dismissButton = {
                TextButton(onClick = { renameTarget = null }) { Text("Cancel") }
            },
        )
    }
}

/** One line per chat: what it is, when, and the last thing said. Long-press or the dots for actions. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ConversationRow(
    conv: ConversationSummaryDto,
    place: String,
    onClick: () -> Unit,
    onRename: () -> Unit,
    onPin: () -> Unit,
    onDelete: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp)
            .clip(RoundedCornerShape(18.dp))
            .combinedClickable(
                onClick = onClick,
                onLongClickLabel = "Chat actions",
                onLongClick = { menuOpen = true },
            )
            .padding(start = 12.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = conv.title.ifBlank { "Untitled chat" },
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (!conv.hasActiveRun) {
                    Text(
                        text = formatRelativeTime(conv.updatedAt).removeSuffix(" ago"),
                        style = MaterialTheme.typography.labelMedium,
                        color = muted,
                        maxLines = 1,
                    )
                }
            }
            if (conv.hasActiveRun) {
                Text(
                    text = "Working on it",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.primary,
                    maxLines = 1,
                )
            } else if (conv.preview.isNotBlank()) {
                Text(
                    text = plainPreview(conv.preview),
                    style = MaterialTheme.typography.bodyMedium,
                    color = muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (place.isNotBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    modifier = Modifier.padding(top = 2.dp),
                ) {
                    Icon(Icons.Outlined.Folder, contentDescription = null, tint = muted, modifier = Modifier.size(14.dp))
                    Text(
                        text = place,
                        style = MaterialTheme.typography.labelMedium,
                        color = muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        Box {
            CircleIconButton(
                icon = Icons.Rounded.MoreVert,
                contentDescription = "Actions for ${conv.title.ifBlank { "Untitled chat" }}",
                onClick = { menuOpen = true },
                container = Color.Transparent,
                tint = muted.copy(alpha = 0.7f),
                iconSize = 20.dp,
            )
            DropdownMenu(
                expanded = menuOpen,
                onDismissRequest = { menuOpen = false },
                shape = RoundedCornerShape(18.dp),
            ) {
                DropdownMenuItem(
                    text = { Text(if (conv.pinned) "Unpin" else "Pin") },
                    onClick = {
                        menuOpen = false
                        onPin()
                    },
                )
                DropdownMenuItem(
                    text = { Text("Rename") },
                    onClick = {
                        menuOpen = false
                        onRename()
                    },
                )
                DropdownMenuItem(
                    text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
                    onClick = {
                        menuOpen = false
                        onDelete()
                    },
                )
            }
        }
    }
}

/** Previews are the raw start of a reply; Markdown symbols are noise at this size. */
internal fun plainPreview(text: String): String =
    text.lineSequence()
        .map { it.trim().trimStart('#', '>', '-', '*', ' ') }
        .filter { it.isNotEmpty() }
        .joinToString(" ")
        .replace("**", "")
        .replace("`", "")

fun formatRelativeTime(iso: String): String {
    val ms = runCatching { Instant.parse(iso).toEpochMilli() }.getOrNull() ?: return ""
    val diff = Duration.ofMillis((System.currentTimeMillis() - ms).coerceAtLeast(0))
    return when {
        diff.toMinutes() < 1 -> "Just now"
        diff.toHours() < 1 -> "${diff.toMinutes()}m ago"
        diff.toDays() < 1 -> "${diff.toHours()}h ago"
        diff.toDays() < 7 -> "${diff.toDays()}d ago"
        else -> iso.take(10)
    }
}
