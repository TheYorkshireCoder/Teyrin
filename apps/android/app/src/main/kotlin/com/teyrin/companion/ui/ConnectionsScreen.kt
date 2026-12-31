package com.teyrin.companion.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CloudConnectorDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionItemDto
import com.teyrin.companion.data.OkHttpCloudConnectorClient
import com.teyrin.companion.ui.theme.LocalTeyrinColors

internal val CONNECTION_FILTERS = listOf(
    "all" to "All",
    "connected" to "Connected",
    "mail_calendar" to "Mail & Calendar",
    "developer" to "Developer",
    "productivity" to "Productivity",
    "knowledge" to "Knowledge",
    "design_data" to "Design & Data",
    "finance_crm" to "Finance & CRM",
    "custom" to "Custom",
)

internal fun formatConnectionCategoryLabel(category: String, kind: String): String {
    if (kind == "mcp_custom" || category == "custom") return "Custom MCP"
    return when (category.trim().lowercase()) {
        "mail_calendar", "email", "calendar", "communication" -> "Mail & Calendar"
        "developer", "code", "engineering", "databases", "deploys", "hosting", "cloud" -> "Developer"
        "productivity" -> "Productivity"
        "knowledge" -> "Knowledge"
        "design_data" -> "Design & Data"
        "finance_crm" -> "Finance & CRM"
        else -> "Integration"
    }
}

internal fun filterConnections(
    connections: List<ConnectionItemDto>,
    searchQuery: String,
    activeFilter: String,
): List<ConnectionItemDto> {
    val q = searchQuery.trim().lowercase()
    return connections.filter { item ->
        val cat = item.category.trim().lowercase()
        val matchesFilter = when (activeFilter) {
            "all" -> true
            "connected" -> item.connected
            "mail_calendar" -> cat in setOf("email", "calendar", "communication", "mail_calendar")
            "developer" -> cat in setOf("developer", "code", "engineering", "databases", "deploys", "hosting", "cloud") ||
                item.id.lowercase() in setOf("cloudflare", "vercel", "netlify")
            "productivity" -> cat == "productivity"
            "knowledge" -> cat == "knowledge"
            "design_data" -> cat == "design_data"
            "finance_crm" -> cat == "finance_crm"
            "custom" -> item.kind == "mcp_custom" || cat == "custom" || item.canToggle
            else -> true
        }
        val matchesQuery = q.isEmpty() ||
            item.name.lowercase().contains(q) ||
            item.id.lowercase().contains(q) ||
            item.description.lowercase().contains(q) ||
            cat.contains(q)
        matchesFilter && matchesQuery
    }
}

/** What the "when your computer is off" card says and offers. */
internal data class WhenOffCardState(
    val title: String,
    val text: String,
    val isOn: Boolean = false,
    val showsSwitch: Boolean = false,
    val canLink: Boolean = false,
    val canAdd: Boolean = false,
    /** Added on this phone, so not from the computer's list. */
    val ownConnectors: List<CloudConnectorDto> = emptyList(),
)

internal fun whenComputerIsOff(state: CompanionUiState): WhenOffCardState? {
    if (state.isDemoMode) return null
    val hasPlan = state.cloudPlanName != null
    if (state.connectionState == com.teyrin.companion.data.ConnectionState.UNPAIRED) {
        return WhenOffCardState(
            title = "Connections on this phone",
            text = when {
                !hasPlan -> "Use GitHub, Notion, Microsoft 365 and more without a computer. Comes with a Teyrin plan."
                state.cloudConnectors.isEmpty() -> "The easiest way is to pair a computer. You sign in once there, and this phone can use the same connections."
                else -> "These work without a computer."
            },
            canAdd = hasPlan,
            ownConnectors = state.cloudConnectors,
        )
    }
    val host = state.hostName.ifBlank { "your computer" }
    val title = "When $host is off"
    val sharing = state.connectionSharing
    val fromComputer = state.connections.mapNotNull { it.cloudConnectorId }.toSet()
    if (sharing == null) {
        val working = state.cloudConnectors.filter { it.enabled }.map { it.displayName.substringBefore(" (") }
        return when {
            working.isNotEmpty() -> WhenOffCardState(title, "Working on this phone now: ${working.joinToString(", ")}.")
            state.isConnectionsLoading -> null
            state.connections.isEmpty() -> WhenOffCardState(title, "$host can't be reached right now. When it's back, you can let this phone use its connections.")
            else -> WhenOffCardState(title, "Update Teyrin on $host, then you can let this phone use its connections.")
        }
    }
    val own = state.cloudConnectors.filterNot { it.connectorId in fromComputer }
    return when (sharing.state) {
        "on" -> {
            val shared = state.connections.filter { it.whenOff == "on" }
            val arrived = state.cloudConnectors.map { it.connectorId }.toSet()
            val isLinked = hasPlan &&
                (!state.cloudConnectorsLoaded || shared.isEmpty() || shared.any { it.cloudConnectorId in arrived })
            WhenOffCardState(
                title = title,
                text = when {
                    !isLinked -> "$host is sharing its connections. Link this phone to your plan to use them."
                    shared.isEmpty() -> "Anything you connect on $host will work here too."
                    else -> "This phone can still use ${shared.joinToString(", ") { it.name }}. Anything you add on $host works here too."
                },
                isOn = true,
                showsSwitch = true,
                canLink = !isLinked,
                ownConnectors = own,
            )
        }
        "off" -> WhenOffCardState(
            title = title,
            text = "Let this phone keep using your connections. You don't sign in again: just say yes once on $host.",
            showsSwitch = true,
            ownConnectors = own,
        )
        "needs_plan" -> WhenOffCardState(title, "Using your connections while $host is off comes with a Teyrin plan.", ownConnectors = own)
        "needs_sync" -> WhenOffCardState(title, "First turn on Cloud Sync on $host, in Settings.", ownConnectors = own)
        else -> null
    }
}

internal fun connectionInfoNote(item: ConnectionItemDto, hostName: String): String = when {
    item.connected && item.whenOff == "on" ->
        "Connected on $hostName. An encrypted copy of the sign-in is kept in Teyrin Cloud, so this phone can use it on its own."
    item.connected && item.whenOff == "never" -> "Connected on $hostName. It only works while $hostName is on."
    !item.setupNote.isNullOrBlank() -> item.setupNote
    item.connected -> "Connected on $hostName. The sign-in stays encrypted there."
    else -> "Sign in on $hostName, in Settings → Connections. Nothing is stored on this phone."
}

@Composable
private fun WhenOffCard(
    card: WhenOffCardState,
    busy: Boolean,
    linking: Boolean,
    onAdd: () -> Unit,
    onLinkPlan: () -> Unit,
    onShare: (Boolean) -> Unit,
    onSaveCloudConnector: (String, String, String, String?, String?, Boolean) -> Unit,
    onTestCloudConnector: (String) -> Unit,
    onDeleteCloudConnector: (String) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = card.title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = card.text,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (busy && (card.showsSwitch || card.canAdd)) {
                    CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                } else if (card.showsSwitch) {
                    Switch(checked = card.isOn, onCheckedChange = onShare)
                } else if (card.canAdd) {
                    TextButton(onClick = onAdd) { Text("Add") }
                }
            }
            if (card.canLink) {
                FilledTonalButton(onClick = onLinkPlan, enabled = !linking, modifier = Modifier.fillMaxWidth()) {
                    Text(if (linking) "Linking…" else "Link this phone")
                }
            }
            if (card.ownConnectors.isNotEmpty() && !card.canAdd) {
                Text(
                    text = "Added on this phone",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            card.ownConnectors.forEach { own ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = own.displayName,
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = { onTestCloudConnector(own.connectorId) }, enabled = !busy) { Text("Test") }
                    TextButton(onClick = { onDeleteCloudConnector(own.connectorId) }, enabled = !busy) {
                        Text("Remove", color = MaterialTheme.colorScheme.error)
                    }
                    Switch(
                        checked = own.enabled,
                        enabled = !busy,
                        onCheckedChange = { next ->
                            onSaveCloudConnector(own.connectorId, own.providerKind, own.displayName, own.endpointUrl, null, next)
                        },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConnectionsScreen(
    state: CompanionUiState,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onToggleConnection: (String, Boolean) -> Unit,
    onTestConnection: (String) -> Unit,
    onRemoveConnection: (String) -> Unit,
    onOpenConnectionOnComputer: (String, String) -> Unit = { _, _ -> },
    onRefreshCloudConnectors: () -> Unit = {},
    onShareConnections: (Boolean, String?) -> Unit = { _, _ -> },
    onLinkPlan: () -> Unit = {},
    onSaveCloudConnector: (String, String, String, String?, String?, Boolean) -> Unit = { _, _, _, _, _, _ -> },
    onTestCloudConnector: (String) -> Unit = {},
    onDeleteCloudConnector: (String) -> Unit = {},
    onDismissStatus: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    var searchQuery by remember { mutableStateOf("") }
    var activeFilter by remember { mutableStateOf("all") }
    var selectedConnectionId by remember { mutableStateOf<String?>(null) }
    var removeTarget by remember { mutableStateOf<ConnectionItemDto?>(null) }
    var showAddCloudConnector by remember { mutableStateOf(false) }
    var cloudKind by remember { mutableStateOf("github") }
    var cloudName by remember { mutableStateOf("GitHub") }
    var cloudEndpoint by remember { mutableStateOf("") }
    var cloudSecret by remember { mutableStateOf("") }

    LaunchedEffect(state.cloudPlanName) {
        if (state.cloudPlanName != null) {
            onRefreshCloudConnectors()
        }
    }

    val filtered = remember(state.connections, searchQuery, activeFilter) {
        filterConnections(state.connections, searchQuery, activeFilter)
    }
    val selectedConnection = remember(state.connections, selectedConnectionId) {
        selectedConnectionId?.let { id -> state.connections.find { it.id == id } }
    }
    val connectedCount = remember(state.connections) { state.connections.count { it.connected } }
    val hostName = state.hostName.ifBlank { "your computer" }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(LocalTeyrinColors.current.sidebar)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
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
                onDismiss = onDismissStatus,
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
                whenComputerIsOff(state)?.let { card ->
                    item(key = "when-off") {
                        WhenOffCard(
                            card = card,
                            busy = state.connectionSharingBusy || state.cloudConnectorBusy,
                            linking = state.cloudSyncBusy,
                            onAdd = { showAddCloudConnector = true },
                            onLinkPlan = onLinkPlan,
                            onShare = { enabled -> onShareConnections(enabled, null) },
                            onSaveCloudConnector = onSaveCloudConnector,
                            onTestCloudConnector = onTestCloudConnector,
                            onDeleteCloudConnector = onDeleteCloudConnector,
                        )
                    }
                }
                if (filtered.isEmpty()) {
                    item(key = "empty-connections") {
                        if (state.connectionState == com.teyrin.companion.data.ConnectionState.UNPAIRED && state.connections.isEmpty() && !state.isConnectionsLoading) {
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = MaterialTheme.colorScheme.surface,
                                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 12.dp),
                            ) {
                                Column(
                                    modifier = Modifier.padding(16.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = "Pair a computer for the full list",
                                        style = MaterialTheme.typography.titleMedium,
                                        color = MaterialTheme.colorScheme.onSurface,
                                    )
                                    Text(
                                        text = "Sign in once on your computer and this phone can use the same connections, such as Microsoft 365, Google, GitHub and Notion.",
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        } else {
                            Text(
                                text = if (state.isConnectionsLoading) "Loading connection library..." else "No matching connections.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(vertical = 28.dp, horizontal = 8.dp),
                            )
                        }
                    }
                } else {
                    items(filtered, key = { "${it.kind}-${it.id}" }) { item ->
                        ConnectionLibraryCard(
                            item = item,
                            hostName = hostName,
                            busy = state.busyConnectionId == item.id,
                            sharing = state.connectionSharing?.state == "on",
                            onClick = { selectedConnectionId = item.id },
                            onToggle = { enabled -> onToggleConnection(item.id, enabled) },
                        )
                    }
                }
            }
        }
    }

    if (showAddCloudConnector) {
        AlertDialog(
            onDismissRequest = { showAddCloudConnector = false },
            title = { Text("Add a connection") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "For using Teyrin without a computer. If you have one, pair it instead and there is nothing to paste here. The key is kept encrypted in Teyrin Cloud, and sending, changing or deleting always asks you first.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        OkHttpCloudConnectorClient.AVAILABLE_CLOUD_PROVIDERS.forEach { option ->
                            FilterChip(
                                selected = cloudKind == option.kind,
                                enabled = option.enabledForCloudOptIn,
                                onClick = {
                                    if (option.enabledForCloudOptIn) {
                                        cloudKind = option.kind
                                        cloudName = option.label.substringBefore(" (")
                                    }
                                },
                                label = { Text(option.label.substringBefore(" (")) },
                            )
                        }
                    }
                    OutlinedTextField(
                        value = cloudName,
                        onValueChange = { cloudName = it },
                        label = { Text("Name") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (cloudKind == "remote_mcp") {
                        OutlinedTextField(
                            value = cloudEndpoint,
                            onValueChange = { cloudEndpoint = it },
                            label = { Text("Web address of the MCP server") },
                            placeholder = { Text("https://mcp.example.com/rpc") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    OutlinedTextField(
                        value = cloudSecret,
                        onValueChange = { cloudSecret = it },
                        label = { Text(if (cloudKind == "remote_mcp") "Key, if it needs one" else "Access token from ${cloudName.ifBlank { "the service" }}") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val slug = cloudName.lowercase().replace(Regex("[^a-z0-9]+"), "_").trim('_').ifBlank { cloudKind }
                        onSaveCloudConnector(
                            slug,
                            cloudKind,
                            cloudName.trim(),
                            if (cloudKind == "remote_mcp") cloudEndpoint.trim() else null,
                            cloudSecret.trim().takeIf { it.isNotBlank() },
                            true,
                        )
                        cloudSecret = ""
                        cloudEndpoint = ""
                        showAddCloudConnector = false
                    },
                    enabled = cloudName.isNotBlank() &&
                        (cloudKind != "remote_mcp" || cloudEndpoint.trim().startsWith("https://")),
                ) {
                    Text("Add")
                }
            },
            dismissButton = {
                TextButton(onClick = { showAddCloudConnector = false }) { Text("Cancel") }
            },
        )
    }

    if (selectedConnection != null) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { selectedConnectionId = null },
            sheetState = sheetState,
            containerColor = MaterialTheme.colorScheme.surface,
        ) {
            ConnectionDetailSheetContent(
                item = selectedConnection,
                hostName = hostName,
                busy = state.busyConnectionId == selectedConnection.id,
                isRefreshing = state.isConnectionsLoading,
                statusFeedback = state.statusMessage,
                onToggle = { enabled -> onToggleConnection(selectedConnection.id, enabled) },
                canShare = state.connectionSharing?.state.let { it == "on" || it == "off" },
                onShare = { enabled -> onShareConnections(enabled, selectedConnection.id) },
                onTest = { onTestConnection(selectedConnection.id) },
                onRemove = { removeTarget = selectedConnection },
                onOpenOnComputer = {
                    onOpenConnectionOnComputer(selectedConnection.id, selectedConnection.name)
                },
                onRefresh = onRefresh,
            )
        }
    }

    removeTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { removeTarget = null },
            title = { Text("Remove ${target.name}?") },
            text = { Text("Teyrin will disconnect this connector on $hostName.") },
            confirmButton = {
                Button(
                    onClick = {
                        onRemoveConnection(target.id)
                        if (selectedConnectionId == target.id) {
                            selectedConnectionId = null
                        }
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
    sharing: Boolean,
    onClick: () -> Unit,
    onToggle: (Boolean) -> Unit,
) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ConnectorBrandLogo(item = item, size = 42.dp)
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = item.name,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (item.connected) {
                            Icon(
                                imageVector = Icons.Rounded.CheckCircle,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                        Text(
                            text = when {
                                item.connected && sharing && item.whenOff == "on" -> "Connected · works on its own"
                                item.connected && sharing && item.whenOff != null -> "Connected · needs $hostName on"
                                item.connected -> "Connected"
                                item.canToggle -> "Paused"
                                else -> "Not connected"
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.labelMedium,
                            color = if (item.connected) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            },
                        )
                    }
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
                } else if (busy) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        contentDescription = "Open ${item.name}",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(22.dp),
                    )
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
            if (!item.connected && !item.canToggle) {
                Text(
                    text = item.setupNote?.takeIf { it.isNotBlank() }
                        ?: "Tap for setup options on $hostName.",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun ConnectionDetailSheetContent(
    item: ConnectionItemDto,
    hostName: String,
    busy: Boolean,
    isRefreshing: Boolean,
    statusFeedback: String?,
    onToggle: (Boolean) -> Unit,
    canShare: Boolean,
    onShare: (Boolean) -> Unit,
    onTest: () -> Unit,
    onRemove: () -> Unit,
    onOpenOnComputer: () -> Unit,
    onRefresh: () -> Unit,
) {
    val categoryLabel = formatConnectionCategoryLabel(item.category, item.kind)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(horizontal = 20.dp)
            .padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            ConnectorBrandLogo(item = item, size = 52.dp)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = item.name,
                    style = MaterialTheme.typography.titleLarge,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (item.connected) {
                        Icon(
                            imageVector = Icons.Rounded.CheckCircle,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                    Text(
                        text = buildString {
                            append(
                                when {
                                    item.connected -> "Connected"
                                    item.canToggle -> "Paused"
                                    else -> "Not connected"
                                },
                            )
                            append(" · ")
                            append(categoryLabel)
                        },
                        style = MaterialTheme.typography.labelLarge,
                        color = if (item.connected) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
            }
        }

        if (item.description.isNotBlank()) {
            Text(
                text = item.description,
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }

        val infoNote = connectionInfoNote(item, hostName)

        Surface(
            shape = RoundedCornerShape(14.dp),
            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f)),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(
                text = infoNote,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            )
        }

        if (!statusFeedback.isNullOrBlank()) {
            NoticeBar(
                text = statusFeedback,
                tone = NoticeTone.INFO,
            )
        }

        if (item.canToggle) {
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = if (item.enabled ?: item.connected) "Connector enabled" else "Connector paused",
                            style = MaterialTheme.typography.titleSmall,
                        )
                        Text(
                            text = "Allow Teyrin to use ${item.name} tools on $hostName.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (busy) {
                        CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                    } else {
                        Switch(
                            checked = item.enabled ?: item.connected,
                            onCheckedChange = onToggle,
                        )
                    }
                }
            }
        }

        if (item.connected && canShare && (item.whenOff == "on" || item.whenOff == "off")) {
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "Use when $hostName is off",
                        style = MaterialTheme.typography.titleSmall,
                        modifier = Modifier.weight(1f),
                    )
                    if (busy) {
                        CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                    } else {
                        Switch(checked = item.whenOff == "on", onCheckedChange = onShare)
                    }
                }
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (item.canTest) {
                FilledTonalButton(
                    onClick = onTest,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.PlayArrow,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.size(8.dp))
                    Text(if (busy) "Testing…" else "Test connection")
                }
            }

            if (!item.canToggle) {
                Button(
                    onClick = onOpenOnComputer,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Computer,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.size(8.dp))
                    Text(
                        when {
                            busy -> "Opening on $hostName…"
                            item.connected -> "Manage on $hostName"
                            else -> "Open setup on $hostName"
                        },
                    )
                }

                OutlinedButton(
                    onClick = onRefresh,
                    enabled = !isRefreshing && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Refresh,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.size(8.dp))
                    Text(if (isRefreshing) "Refreshing…" else "Refresh status")
                }
            }

            if (item.canRemove) {
                OutlinedButton(
                    onClick = onRemove,
                    enabled = !busy,
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = MaterialTheme.colorScheme.error,
                    ),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.DeleteOutline,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.size(8.dp))
                    Text("Remove connection")
                }
            }
        }

        Spacer(Modifier.height(4.dp))
    }
}
