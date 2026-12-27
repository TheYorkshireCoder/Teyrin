package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionItemDto

private val CONNECTION_FILTERS = listOf(
    "all" to "All",
    "connected" to "Connected",
    "mail_calendar" to "Mail & Calendar",
    "developer" to "Developer",
    "deploys" to "Deploys",
    "custom" to "Custom",
)

@Composable
fun ConnectionsScreen(
    state: CompanionUiState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onToggleConnection: (String, Boolean) -> Unit,
    onTestConnection: (String) -> Unit,
    onRemoveConnection: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var searchQuery by remember { mutableStateOf("") }
    var activeFilter by remember { mutableStateOf("all") }
    var removeTarget by remember { mutableStateOf<ConnectionItemDto?>(null) }

    val filtered = remember(state.connections, searchQuery, activeFilter) {
        val q = searchQuery.trim().lowercase()
        state.connections.filter { item ->
            val matchesFilter = when (activeFilter) {
                "all" -> true
                "connected" -> item.connected
                "mail_calendar" -> item.category in setOf("email", "calendar", "communication", "mail_calendar")
                "developer" -> item.category in setOf("developer", "code", "engineering", "databases")
                "deploys" -> item.category in setOf("deploys", "hosting", "cloud") || item.id in setOf("cloudflare", "vercel", "netlify")
                "custom" -> item.kind == "mcp_custom" || item.canToggle
                else -> true
            }
            val matchesQuery = q.isEmpty() ||
                item.name.lowercase().contains(q) ||
                item.description.lowercase().contains(q) ||
                item.category.lowercase().contains(q)
            matchesFilter && matchesQuery
        }
    }
    val connectedCount = remember(state.connections) { state.connections.count { it.connected } }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            CircleIconButton(
                icon = Icons.AutoMirrored.Rounded.ArrowBack,
                contentDescription = "Back",
                onClick = onBack,
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "Connections",
                    style = MaterialTheme.typography.titleLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "$connectedCount connected · ${state.connections.size} in library",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (state.isConnectionsLoading) {
                CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
            } else {
                CircleIconButton(
                    icon = Icons.Outlined.Refresh,
                    contentDescription = "Refresh connections",
                    onClick = onRefresh,
                )
            }
        }

        TextField(
            value = searchQuery,
            onValueChange = { searchQuery = it },
            placeholder = { Text("Search apps and connectors") },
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
                .padding(horizontal = 16.dp, vertical = 4.dp),
        )

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            CONNECTION_FILTERS.forEach { (id, label) ->
                FilterChip(
                    selected = activeFilter == id,
                    onClick = { activeFilter = id },
                    label = { Text(label) },
                )
            }
        }

        if (!state.statusMessage.isNullOrBlank()) {
            NoticeBar(
                text = state.statusMessage,
                tone = NoticeTone.INFO,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        PullToSync(
            isRefreshing = state.isConnectionsLoading,
            onRefresh = onRefresh,
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (filtered.isEmpty()) {
                    item(key = "empty-connections") {
                        Text(
                            text = if (state.isConnectionsLoading) "Loading connection library..." else "No matching connections.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(vertical = 28.dp, horizontal = 8.dp),
                        )
                    }
                } else {
                    items(filtered, key = { "${it.kind}-${it.id}" }) { item ->
                        ConnectionLibraryCard(
                            item = item,
                            hostName = state.hostName.ifBlank { "your computer" },
                            busy = state.busyConnectionId == item.id,
                            onToggle = { enabled -> onToggleConnection(item.id, enabled) },
                            onTest = { onTestConnection(item.id) },
                            onRemove = { removeTarget = item },
                        )
                    }
                }
            }
        }
    }

    removeTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { removeTarget = null },
            title = { Text("Remove ${target.name}?") },
            text = { Text("Teyrin will disconnect this connector on your computer.") },
            confirmButton = {
                Button(
                    onClick = {
                        onRemoveConnection(target.id)
                        removeTarget = null
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) { Text("Remove") }
            },
            dismissButton = { TextButton(onClick = { removeTarget = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun ConnectionLibraryCard(
    item: ConnectionItemDto,
    hostName: String,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onTest: () -> Unit,
    onRemove: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = if (item.connected) Icons.Rounded.CheckCircle else Icons.Outlined.Cable,
                    contentDescription = null,
                    tint = if (item.connected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(20.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = item.name,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = if (item.connected) "Connected" else if (item.canToggle) "Paused" else "Not connected",
                        style = MaterialTheme.typography.labelMedium,
                        color = if (item.connected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (item.canToggle) {
                    if (busy) {
                        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                    } else {
                        Switch(
                            checked = item.enabled ?: item.connected,
                            onCheckedChange = onToggle,
                        )
                    }
                }
            }
            if (item.description.isNotBlank()) {
                Text(
                    text = item.description,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (item.canTest || item.canRemove) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (item.canTest) {
                        TextButton(onClick = onTest, enabled = !busy) { Text("Test") }
                    }
                    if (item.canRemove) {
                        TextButton(onClick = onRemove, enabled = !busy) {
                            Text("Remove", color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            } else if (!item.connected) {
                Text(
                    text = item.setupNote?.takeIf { it.isNotBlank() } ?: "Sign in via Settings → Connections on $hostName.",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
