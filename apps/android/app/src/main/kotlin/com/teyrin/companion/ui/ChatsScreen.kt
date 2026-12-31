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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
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
import com.teyrin.companion.data.ConversationSearchMatch
import com.teyrin.companion.data.ConversationSummaryDto
import com.teyrin.companion.data.filterConversationsWithSnippets
import com.teyrin.companion.ui.theme.LocalTeyrinColors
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
    onArchive: (String, Boolean) -> Unit = { _, _ -> },
    onArchiveBulk: (Collection<String>, Boolean) -> Unit = { ids, archived -> ids.forEach { onArchive(it, archived) } },
    onDelete: (String, Boolean) -> Unit,
    onDeleteBulk: (Collection<String>, Boolean) -> Unit = { ids, everywhere -> ids.forEach { onDelete(it, everywhere) } },
    modifier: Modifier = Modifier,
    onlyActiveProject: Boolean = false,
    onShowOnlyActiveProject: (Boolean) -> Unit = {},
    onSearchLocal: (String, Boolean, Boolean) -> List<ConversationSearchMatch> = { q, archived, projectOnly ->
        filterConversationsWithSnippets(
            conversations = state.conversations,
            messagesByConversationId = emptyMap(),
            projectNames = state.projects.associate { it.id to it.name },
            workspaceNames = state.codeWorkspaces.associate { it.id to it.name },
            query = q,
            showArchived = archived,
            activeProjectId = if (projectOnly) state.activeProjectId else null,
        )
    },
) {
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var selectMode by remember { mutableStateOf(false) }
    var showArchived by remember { mutableStateOf(false) }
    var selectedIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var confirmBulkDelete by remember { mutableStateOf(false) }
    val filterToActiveProject = onlyActiveProject && state.projects.isNotEmpty()
    var renameTarget by remember { mutableStateOf<ConversationSummaryDto?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<ConversationSummaryDto?>(null) }

    val archivedCount = remember(state.conversations) { state.conversations.count { it.archived } }
    LaunchedEffect(archivedCount) {
        if (showArchived && archivedCount == 0) showArchived = false
    }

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

    val searchMatches = remember(
        state.conversations,
        searchQuery,
        filterToActiveProject,
        state.activeProjectId,
        projectNames,
        workspacesById,
        showArchived,
    ) {
        onSearchLocal(searchQuery, showArchived, filterToActiveProject)
    }
    val snippetByConvId = remember(searchMatches) {
        searchMatches.mapNotNull { m -> m.matchedSnippet?.let { m.conversation.id to it } }.toMap()
    }
    val filtered = remember(searchMatches) { searchMatches.map { it.conversation } }
    val pinned = remember(filtered) { filtered.filter { it.pinned } }
    val recent = remember(filtered) { filtered.filterNot { it.pinned } }
    val visibleIds = remember(filtered) { filtered.map { it.id }.toSet() }
    val activeSelectedIds = remember(selectedIds, visibleIds) { selectedIds.intersect(visibleIds) }
    val allSelected = visibleIds.isNotEmpty() && visibleIds.all { it in activeSelectedIds }

    val hasProjects = state.projects.isNotEmpty()
    val rowFor: @Composable (ConversationSummaryDto) -> Unit = { conv ->
        val isSelected = conv.id in activeSelectedIds
        ConversationRow(
            conv = conv,
            matchedSnippet = snippetByConvId[conv.id],
            place = listOfNotNull(
                conv.projectId?.takeUnless { it.isBlank() || it == "workspace_root" }?.let { projectNames[it] },
                conv.codeWorkspaceId?.let { workspacesById[it]?.name },
            ).distinct().joinToString(" · "),
            selectMode = selectMode,
            selected = isSelected,
            onClick = {
                if (selectMode) {
                    selectedIds = if (isSelected) selectedIds - conv.id else selectedIds + conv.id
                } else {
                    onOpenChat(conv.id)
                }
            },
            onStartSelect = {
                selectMode = true
                selectedIds = setOf(conv.id)
            },
            onRename = {
                renameTarget = conv
                renameDraft = conv.title
            },
            onPin = { onPin(conv.id, !conv.pinned) },
            onArchive = { onArchive(conv.id, !conv.archived) },
            onDelete = { deleteTarget = conv },
        )
    }

    val listState = rememberLazyListState()
    // The words are for arriving; further down the list the button must not hide a row.
    val showNewChatLabel by remember {
        derivedStateOf { listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0 }
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        containerColor = LocalTeyrinColors.current.sidebar,
        floatingActionButton = {
            if (!selectMode) {
                ExtendedFloatingActionButton(
                    onClick = onNewChat,
                    expanded = showNewChatLabel,
                    shape = RoundedCornerShape(999.dp),
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                    icon = {
                        Icon(Icons.Rounded.Add, contentDescription = if (showNewChatLabel) null else "New chat")
                    },
                    text = { Text("New chat", style = MaterialTheme.typography.labelLarge) },
                )
            }
        },
    ) { innerPadding ->
        Column(modifier = Modifier.fillMaxSize().padding(innerPadding)) {
            ScreenHeader(
                title = if (selectMode) "${activeSelectedIds.size} selected" else if (showArchived) "Archived" else "Chats",
                connectionState = state.connectionState,
                hostName = state.hostName,
                isDemoMode = state.isDemoMode,
                lastUpdatedAt = state.lastUpdatedAt,
                cloudChatActive = state.cloudChatActive || state.freeStarterEnabled || state.configuredDirectProviders.isNotEmpty(),
            ) {
                if (filtered.isNotEmpty() || selectMode) {
                    CircleIconButton(
                        icon = if (selectMode) Icons.Rounded.Close else Icons.Outlined.Checklist,
                        contentDescription = if (selectMode) "Cancel selection" else "Select chats",
                        onClick = {
                            selectMode = !selectMode
                            if (!selectMode) selectedIds = emptySet()
                        },
                    )
                }
                if (!selectMode) {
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
            }

            if (selectMode) {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.surface,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        TextButton(
                            onClick = {
                                selectedIds = if (allSelected) emptySet() else visibleIds
                            },
                        ) {
                            Text(if (allSelected) "Clear all" else "Select all")
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            TextButton(
                                enabled = activeSelectedIds.isNotEmpty(),
                                onClick = {
                                    onArchiveBulk(activeSelectedIds, !showArchived)
                                    selectedIds = emptySet()
                                    selectMode = false
                                },
                            ) {
                                Icon(
                                    imageVector = if (showArchived) Icons.Outlined.Unarchive else Icons.Outlined.Archive,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = if (showArchived) "Restore" else "Archive",
                                    modifier = Modifier.padding(start = 4.dp),
                                )
                            }
                            TextButton(
                                enabled = activeSelectedIds.isNotEmpty(),
                                onClick = { confirmBulkDelete = true },
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.DeleteOutline,
                                    contentDescription = null,
                                    tint = if (activeSelectedIds.isNotEmpty()) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = "Delete",
                                    color = if (activeSelectedIds.isNotEmpty()) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(start = 4.dp),
                                )
                            }
                        }
                    }
                }
            }

            if (archivedCount > 0) {
                SegmentedChoice(
                    options = listOf(false to "Active", true to "Archived ($archivedCount)"),
                    selected = showArchived,
                    onSelect = {
                        showArchived = it
                        selectedIds = emptySet()
                    },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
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
                    placeholder = { Text("Search chats, messages and projects") },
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
                    state = listState,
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

    if (confirmBulkDelete && activeSelectedIds.isNotEmpty()) {
        val syncedStandalone = state.isStandaloneCloudMode && state.cloudSyncEnabled
        AlertDialog(
            onDismissRequest = { confirmBulkDelete = false },
            title = { Text("Delete ${activeSelectedIds.size} chat${if (activeSelectedIds.size == 1) "" else "s"}?") },
            text = {
                Text(
                    if (syncedStandalone) {
                        "Choose whether to remove the selected chats from this phone only or delete them from all synced devices."
                    } else {
                        "Selected chats will be permanently deleted from your computer and this phone. This can't be undone."
                    },
                )
            },
            confirmButton = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Button(
                        onClick = {
                            onDeleteBulk(activeSelectedIds, true)
                            confirmBulkDelete = false
                            selectedIds = emptySet()
                            selectMode = false
                        },
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.error,
                            contentColor = MaterialTheme.colorScheme.onError,
                        ),
                    ) { Text(if (syncedStandalone) "Delete everywhere" else "Delete") }
                    if (syncedStandalone) {
                        TextButton(
                            onClick = {
                                onDeleteBulk(activeSelectedIds, false)
                                confirmBulkDelete = false
                                selectedIds = emptySet()
                                selectMode = false
                            },
                        ) { Text("Remove on this phone only") }
                    }
                }
            },
            dismissButton = { TextButton(onClick = { confirmBulkDelete = false }) { Text("Cancel") } },
        )
    }

    deleteTarget?.let { target ->
        val syncedStandalone = state.isStandaloneCloudMode && state.cloudSyncEnabled
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("Delete this chat?") },
            text = {
                Text(
                    if (syncedStandalone) {
                        "Choose whether to remove “${target.title.ifBlank { "Untitled chat" }}” from this phone only or delete it across all synced devices."
                    } else {
                        "“${target.title.ifBlank { "Untitled chat" }}” will be deleted from your computer and this phone. This can't be undone."
                    },
                )
            },
            confirmButton = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Button(
                        onClick = {
                            onDelete(target.id, true)
                            deleteTarget = null
                        },
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.error,
                            contentColor = MaterialTheme.colorScheme.onError,
                        ),
                    ) { Text(if (syncedStandalone) "Delete everywhere" else "Delete") }
                    if (syncedStandalone) {
                        TextButton(
                            onClick = {
                                onDelete(target.id, false)
                                deleteTarget = null
                            },
                        ) { Text("Remove on this phone only") }
                    }
                }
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
    matchedSnippet: String? = null,
    selectMode: Boolean = false,
    selected: Boolean = false,
    onClick: () -> Unit,
    onStartSelect: () -> Unit = {},
    onRename: () -> Unit,
    onPin: () -> Unit,
    onArchive: () -> Unit = {},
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
                onLongClickLabel = if (selectMode) "Toggle selection" else "Select chat",
                onLongClick = { if (selectMode) onClick() else onStartSelect() },
            )
            .padding(start = if (selectMode) 4.dp else 12.dp, top = 10.dp, bottom = 10.dp, end = if (selectMode) 12.dp else 0.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (selectMode) {
            Checkbox(
                checked = selected,
                onCheckedChange = { onClick() },
            )
        }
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
            } else if (!matchedSnippet.isNullOrBlank()) {
                Text(
                    text = matchedSnippet,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.primary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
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
        if (!selectMode) {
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
                        text = { Text("Select") },
                        onClick = {
                            menuOpen = false
                            onStartSelect()
                        },
                    )
                    DropdownMenuItem(
                        text = { Text(if (conv.pinned) "Unpin" else "Pin") },
                        onClick = {
                            menuOpen = false
                            onPin()
                        },
                    )
                    DropdownMenuItem(
                        text = { Text(if (conv.archived) "Restore" else "Archive") },
                        onClick = {
                            menuOpen = false
                            onArchive()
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
}

/** Previews are the raw start of a reply; Markdown symbols are noise at this size. */
internal fun plainPreview(text: String): String =
    com.teyrin.companion.data.MobileCloudResearch.formatChatPreview(text, maxChars = 140)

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
