package com.teyrin.companion.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.NotificationsNone
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.teyrin.companion.BuildConfig
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.ui.theme.ThemeMode

@Composable
fun SettingsScreen(
    state: CompanionUiState,
    onReconnect: () -> Unit,
    onSwitchComputer: (String) -> Unit = {},
    onAddComputer: () -> Unit = {},
    onRemoveComputer: (String) -> Unit = {},
    onThemeChange: (ThemeMode) -> Unit,
    onBiometricChange: (Boolean) -> Unit,
    onBackgroundAlertsChange: (Boolean) -> Unit,
    onBypassPermissionsChange: (Boolean) -> Unit = {},
    onOpenConnections: () -> Unit = {},
    onUnpair: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var showBypassConfirm by remember { mutableStateOf(false) }
    var showUnpairConfirm by remember { mutableStateOf(false) }

    if (showBypassConfirm) {
        BypassConfirmDialog(
            onConfirm = {
                showBypassConfirm = false
                onBypassPermissionsChange(true)
            },
            onDismiss = { showBypassConfirm = false },
        )
    }
    if (showUnpairConfirm) {
        AlertDialog(
            onDismissRequest = { showUnpairConfirm = false },
            title = { Text("Unpair this phone?") },
            text = {
                Text("Chats saved on this phone and any unsent messages are removed. Everything stays on your computer. You'll need to scan a new code to reconnect.")
            },
            confirmButton = {
                Button(
                    onClick = {
                        showUnpairConfirm = false
                        onUnpair()
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) { Text("Unpair") }
            },
            dismissButton = { TextButton(onClick = { showUnpairConfirm = false }) { Text("Cancel") } },
        )
    }

    Column(modifier = modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        ScreenHeader(
            title = "Settings",
            // The connection has its own row just below.
            connectionState = ConnectionState.CONNECTED,
            hostName = state.hostName,
            isDemoMode = state.isDemoMode,
            lastUpdatedAt = null,
        )
        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            GroupPanel {
                GroupRow(
                    title = when {
                        state.isDemoMode -> "Demo mode"
                        else -> state.hostName.ifBlank { "Your computer" }
                    },
                    icon = Icons.Outlined.Computer,
                    subtitle = if (state.isDemoMode) {
                        "Sample data only. Pair your computer for real chats."
                    } else {
                        when (state.connectionState) {
                            ConnectionState.CONNECTED -> "Connected"
                            ConnectionState.CONNECTING -> "Connecting"
                            ConnectionState.RECONNECTING -> "Reconnecting · ${formatLastUpdatedLabel(state.lastUpdatedAt)}"
                            else -> "Offline · ${formatLastUpdatedLabel(state.lastUpdatedAt)}"
                        }
                    },
                )
                if (state.outbox.isNotEmpty()) {
                    val waiting = state.outbox.size
                    GroupRow(
                        title = if (waiting == 1) "1 message waiting" else "$waiting messages waiting",
                        icon = Icons.Outlined.Schedule,
                        subtitle = "Sent as soon as your computer is ready",
                    )
                }
                GroupRow(
                    title = if (state.isDemoMode) "Pair your computer" else "Sync now",
                    icon = if (state.isDemoMode) Icons.Outlined.QrCodeScanner else Icons.Outlined.Sync,
                    showChevron = state.isDemoMode,
                    trailing = if (state.isRefreshing) {
                        { CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) }
                    } else {
                        null
                    },
                    onClick = onReconnect,
                )
                GroupRow(
                    title = "Connection library",
                    subtitle = if (state.connections.isNotEmpty()) {
                        val active = state.connections.count { it.connected }
                        "$active connected · ${state.connections.size} available"
                    } else {
                        "View and manage apps & connectors"
                    },
                    icon = Icons.Outlined.Cable,
                    showChevron = true,
                    onClick = onOpenConnections,
                )
            }

            if (!state.isDemoMode) {
                SectionLabel("Computers", modifier = Modifier.padding(start = 6.dp, top = 14.dp))
                GroupPanel {
                    state.pairedComputers.forEach { computer ->
                        val isActive = computer.deviceId == state.activeComputerId ||
                            (state.activeComputerId == null && computer.hostName == state.hostName)
                        GroupRow(
                            title = computer.hostName.ifBlank { "Computer" },
                            icon = Icons.Outlined.Computer,
                            subtitle = if (isActive) {
                                "Active · ${computer.serverUrl.removePrefix("https://")}"
                            } else {
                                "Tap to switch · ${computer.serverUrl.removePrefix("https://")}"
                            },
                            trailing = {
                                if (isActive) {
                                    Icon(
                                        imageVector = Icons.Outlined.Check,
                                        contentDescription = "Active computer",
                                        tint = MaterialTheme.colorScheme.primary,
                                    )
                                } else {
                                    IconButton(onClick = { onRemoveComputer(computer.deviceId) }) {
                                        Icon(
                                            imageVector = Icons.Outlined.DeleteOutline,
                                            contentDescription = "Remove ${computer.hostName}",
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            },
                            onClick = if (!isActive) {
                                { onSwitchComputer(computer.deviceId) }
                            } else {
                                null
                            },
                        )
                    }
                    GroupRow(
                        title = "Add another computer",
                        subtitle = "Pair a second Mac, Windows, or Linux PC via private link",
                        icon = Icons.Outlined.Add,
                        showChevron = true,
                        onClick = onAddComputer,
                    )
                }
            }

            SectionLabel("Appearance", modifier = Modifier.padding(start = 6.dp, top = 14.dp))
            SegmentedChoice(
                options = listOf(ThemeMode.SYSTEM to "System", ThemeMode.LIGHT to "Light", ThemeMode.DARK to "Dark"),
                selected = state.preferences.themeMode,
                onSelect = onThemeChange,
            )

            SectionLabel("Safety and alerts", modifier = Modifier.padding(start = 6.dp, top = 14.dp))
            GroupPanel {
                val bypassAvailable = state.isDemoMode || state.supportsBypassPermissions
                SwitchRow(
                    title = "Work without asking",
                    subtitle = if (bypassAvailable) {
                        "Teyrin runs commands, edits files and uses Git without checking first. Purchases and deleting personal data still ask."
                    } else {
                        "Update Teyrin on your computer to change this from here."
                    },
                    icon = Icons.Outlined.Shield,
                    checked = state.bypassPermissionsEnabled,
                    enabled = bypassAvailable,
                    onCheckedChange = { next -> if (next) showBypassConfirm = true else onBypassPermissionsChange(false) },
                )
                SwitchRow(
                    title = "Fingerprint or face to approve",
                    subtitle = "Unlock before approving anything from this phone.",
                    icon = Icons.Outlined.Fingerprint,
                    checked = state.preferences.requireBiometricForApprovals,
                    onCheckedChange = onBiometricChange,
                )
                SwitchRow(
                    title = "Notifications",
                    subtitle = "Approvals and finished automations.",
                    icon = Icons.Outlined.NotificationsNone,
                    checked = state.preferences.backgroundAlertsEnabled,
                    onCheckedChange = onBackgroundAlertsChange,
                )
            }

            GroupPanel(modifier = Modifier.padding(top = 14.dp)) {
                GroupRow(
                    title = if (state.isDemoMode) "Leave demo mode" else "Unpair this phone",
                    titleColor = MaterialTheme.colorScheme.error,
                    onClick = { if (state.isDemoMode) onUnpair() else showUnpairConfirm = true },
                )
            }
            Text(
                text = "Teyrin Companion ${BuildConfig.VERSION_NAME}",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
            )
        }
    }
}

/** The whole row toggles, not only the switch. */
@Composable
private fun SwitchRow(
    title: String,
    subtitle: String,
    icon: ImageVector,
    checked: Boolean,
    enabled: Boolean = true,
    onCheckedChange: (Boolean) -> Unit,
) {
    GroupRow(
        title = title,
        subtitle = subtitle,
        icon = icon,
        enabled = enabled,
        modifier = Modifier.toggleable(
            value = checked,
            enabled = enabled,
            role = Role.Switch,
            onValueChange = onCheckedChange,
        ),
        trailing = { Switch(checked = checked, enabled = enabled, onCheckedChange = null) },
    )
}
