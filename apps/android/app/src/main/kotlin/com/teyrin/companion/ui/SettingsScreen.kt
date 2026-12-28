package com.teyrin.companion.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.CloudDownload
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.NotificationsNone
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material.icons.outlined.VpnKey
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.teyrin.companion.BuildConfig
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.OkHttpDirectAiClient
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
    onLocationSharingChange: (Boolean) -> Unit = {},
    onPreferCloudChatChange: (Boolean) -> Unit = {},
    onStartFreeStarter: () -> Unit = {},
    onActivateCloudPlan: (String) -> Unit = {},
    onConnectCloudSyncVault: (String) -> Unit = {},
    onSyncCloudVaultNow: () -> Unit = {},
    onSetCloudSyncProviderKeys: (Boolean) -> Unit = {},
    onResolveImportedKeySyncConsent: (Boolean) -> Unit = {},
    onImportCloudFromComputer: () -> Unit = {},
    onSaveDirectProviderKey: (String, String) -> Unit = { _, _ -> },
    onRemoveDirectProviderKey: (String, Boolean) -> Unit = { _, _ -> },
    onSignOutCloudAccount: () -> Unit = {},
    onBypassPermissionsChange: (Boolean) -> Unit = {},
    onOpenConnections: () -> Unit = {},
    onUnpair: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var showBypassConfirm by remember { mutableStateOf(false) }
    var showUnpairConfirm by remember { mutableStateOf(false) }
    var showPlanCodeDialog by remember { mutableStateOf(false) }
    var planCodeInput by remember { mutableStateOf("") }
    var showRecoveryKeyDialog by remember { mutableStateOf(false) }
    var recoveryKeyInput by remember { mutableStateOf("") }
    var showApiKeysDialog by remember { mutableStateOf(false) }
    var selectedKeyProvider by remember { mutableStateOf("openai") }
    var apiKeyInput by remember { mutableStateOf("") }
    var showKeySyncConfirm by remember { mutableStateOf(false) }
    var pendingRemoveKeyProvider by remember { mutableStateOf<String?>(null) }

    val locationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        onLocationSharingChange(granted)
    }

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        onBackgroundAlertsChange(granted)
    }

    if (showPlanCodeDialog) {
        AlertDialog(
            onDismissRequest = { showPlanCodeDialog = false },
            title = { Text("Activate Teyrin plan") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Enter a one-time activation code from Teyrin Desktop (Settings → Plans & Usage → Add device).")
                    OutlinedTextField(
                        value = planCodeInput,
                        onValueChange = { planCodeInput = it },
                        label = { Text("Activation code") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val code = planCodeInput.trim()
                        showPlanCodeDialog = false
                        planCodeInput = ""
                        onActivateCloudPlan(code)
                    },
                    enabled = planCodeInput.isNotBlank(),
                ) { Text("Activate") }
            },
            dismissButton = { TextButton(onClick = { showPlanCodeDialog = false }) { Text("Cancel") } },
        )
    }

    if (showRecoveryKeyDialog) {
        AlertDialog(
            onDismissRequest = { showRecoveryKeyDialog = false },
            title = { Text("Connect Cloud Sync vault") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Enter your Sync Recovery Key (starts with TEYRIN-SYNC-) to decrypt and sync your chats and projects directly on this phone.")
                    OutlinedTextField(
                        value = recoveryKeyInput,
                        onValueChange = { recoveryKeyInput = it },
                        label = { Text("Sync Recovery Key") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val key = recoveryKeyInput.trim()
                        showRecoveryKeyDialog = false
                        recoveryKeyInput = ""
                        onConnectCloudSyncVault(key)
                    },
                    enabled = recoveryKeyInput.isNotBlank(),
                ) { Text("Connect vault") }
            },
            dismissButton = { TextButton(onClick = { showRecoveryKeyDialog = false }) { Text("Cancel") } },
        )
    }

    if (showKeySyncConfirm) {
        AlertDialog(
            onDismissRequest = { showKeySyncConfirm = false },
            title = { Text("Sync AI model API keys?") },
            text = {
                Text(
                    "Approved model API keys (OpenAI, Anthropic, Mistral, DeepSeek, Google Gemini, OpenRouter) are encrypted on-device using a separate key derived from your Sync Recovery Key and stored inside Android Keystore. Teyrin servers never see your keys and cloud backups never include them. If you lose a device, revoke it and rotate synced keys at your provider.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showKeySyncConfirm = false
                        onSetCloudSyncProviderKeys(true)
                    },
                ) { Text("Turn on key sync") }
            },
            dismissButton = { TextButton(onClick = { showKeySyncConfirm = false }) { Text("Cancel") } },
        )
    }

    if (state.pendingKeySyncConsentFromImport) {
        AlertDialog(
            onDismissRequest = { onResolveImportedKeySyncConsent(false) },
            title = { Text("Import AI model API keys?") },
            text = {
                Text(
                    "Your chats and projects are synced on this phone. Your computer also has Encrypted API Key Sync turned on.\n\n" +
                        "Do you want to import your synced model API keys into Android Keystore too, or keep chats only?",
                )
            },
            confirmButton = {
                Button(onClick = { onResolveImportedKeySyncConsent(true) }) {
                    Text("Import model keys")
                }
            },
            dismissButton = {
                TextButton(onClick = { onResolveImportedKeySyncConsent(false) }) {
                    Text("Keep chats only")
                }
            },
        )
    }

    val removeKeyTarget = pendingRemoveKeyProvider
    if (removeKeyTarget != null) {
        val providerLabel = OkHttpDirectAiClient.providerDisplayName(removeKeyTarget)
        val syncedActive = state.cloudSyncEnabled && state.cloudSyncProviderKeys
        AlertDialog(
            onDismissRequest = { pendingRemoveKeyProvider = null },
            title = { Text("Remove $providerLabel API key?") },
            text = {
                Text(
                    buildString {
                        if (syncedActive) {
                            append("Choose whether to remove this key from this phone only or from all synced devices.\n\n")
                        } else {
                            append("This removes the key from this phone's Keystore.\n\n")
                        }
                        append("Removing a key in Teyrin does not revoke it at your AI provider. To invalidate the key itself, revoke it in your provider's dashboard.")
                    },
                )
            },
            confirmButton = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (syncedActive) {
                        Button(
                            onClick = {
                                pendingRemoveKeyProvider = null
                                onRemoveDirectProviderKey(removeKeyTarget, true)
                            },
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.error,
                                contentColor = MaterialTheme.colorScheme.onError,
                            ),
                        ) { Text("Remove from all synced devices") }
                    }
                    TextButton(
                        onClick = {
                            pendingRemoveKeyProvider = null
                            onRemoveDirectProviderKey(removeKeyTarget, false)
                        },
                    ) { Text(if (syncedActive) "Remove on this phone only" else "Remove on this phone") }
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingRemoveKeyProvider = null }) { Text("Cancel") }
            },
        )
    }

    if (showApiKeysDialog) {
        AlertDialog(
            onDismissRequest = { showApiKeysDialog = false },
            title = { Text("AI model API keys") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Keys stay inside Android Keystore and call your chosen model provider directly over HTTPS.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        OkHttpDirectAiClient.SUPPORTED_MOBILE_BYOK_PROVIDERS.forEach { (id, label) ->
                            FilterChip(
                                selected = selectedKeyProvider == id,
                                onClick = { selectedKeyProvider = id },
                                label = { Text(label) },
                            )
                        }
                    }
                    OutlinedTextField(
                        value = apiKeyInput,
                        onValueChange = { apiKeyInput = it },
                        label = { Text("API key for $selectedKeyProvider") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (state.configuredDirectProviders.isNotEmpty()) {
                        Text("Saved keys on this phone:", style = MaterialTheme.typography.labelMedium)
                        state.configuredDirectProviders.forEach { pid ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(OkHttpDirectAiClient.providerDisplayName(pid), style = MaterialTheme.typography.bodyMedium)
                                TextButton(onClick = { pendingRemoveKeyProvider = pid }) {
                                    Text("Remove")
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val key = apiKeyInput.trim()
                        apiKeyInput = ""
                        onSaveDirectProviderKey(selectedKeyProvider, key)
                    },
                    enabled = apiKeyInput.trim().length >= 16,
                ) { Text("Save key") }
            },
            dismissButton = { TextButton(onClick = { showApiKeysDialog = false }) { Text("Done") } },
        )
    }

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
                        state.connectionState == ConnectionState.UNPAIRED -> "No computer paired"
                        else -> state.hostName.ifBlank { "Your computer" }
                    },
                    icon = Icons.Outlined.Computer,
                    subtitle = if (state.isDemoMode) {
                        "Sample data only. Pair your computer for real chats."
                    } else if (state.connectionState == ConnectionState.UNPAIRED) {
                        if (state.cloudChatActive || state.freeStarterEnabled || state.configuredDirectProviders.isNotEmpty()) {
                            "Using standalone Cloud Chat · Pair a computer for local files & apps"
                        } else {
                            "Pair a computer for local files & apps, or start Cloud Chat below"
                        }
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
                SectionLabel("Cloud Chat, Sync & AI Keys", modifier = Modifier.padding(start = 6.dp, top = 14.dp))
                GroupPanel {
                    if (state.connectionState == ConnectionState.CONNECTED) {
                        GroupRow(
                            title = "Import plan & Cloud Sync from computer",
                            subtitle = "One tap to copy your plan and encrypted sync vault (asks on your computer first)",
                            icon = Icons.Outlined.CloudDownload,
                            trailing = if (state.cloudSyncBusy) {
                                { CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) }
                            } else {
                                null
                            },
                            onClick = onImportCloudFromComputer,
                        )
                    }
                    GroupRow(
                        title = state.cloudPlanName?.let { "Teyrin $it active" }
                            ?: if (state.freeStarterEnabled) "Teyrin Free Starter active" else "Activate Teyrin plan",
                        subtitle = if (state.cloudPlanName != null) {
                            "Chat directly on this phone even when every computer is off"
                        } else {
                            "Enter an activation code from Teyrin Desktop"
                        },
                        icon = Icons.Outlined.Cloud,
                        showChevron = true,
                        onClick = { showPlanCodeDialog = true },
                    )
                    if (state.cloudPlanName == null && !state.freeStarterEnabled) {
                        GroupRow(
                            title = "Enable Teyrin Free Starter",
                            subtitle = "Chat right away with the included free model (daily fair-use cap)",
                            icon = Icons.Outlined.AutoAwesome,
                            showChevron = true,
                            onClick = onStartFreeStarter,
                        )
                    }
                    if (state.pairedComputers.isNotEmpty() &&
                        (state.cloudPlanName != null || state.freeStarterEnabled || state.configuredDirectProviders.isNotEmpty())
                    ) {
                        SwitchRow(
                            title = "Prefer Cloud Chat",
                            subtitle = "Chat directly in the cloud even while your computer is online (local files & coding still use your computer).",
                            icon = Icons.Outlined.Cloud,
                            checked = state.preferCloudChat,
                            onCheckedChange = onPreferCloudChatChange,
                        )
                    }
                    GroupRow(
                        title = if (state.cloudSyncEnabled) "Direct Cloud Sync is on" else "Connect Cloud Sync vault",
                        subtitle = if (state.cloudSyncEnabled) {
                            "Synced ${formatLastUpdatedLabel(state.cloudSyncLastSyncedAt)} · Tap to sync now"
                        } else {
                            "Enter your Sync Recovery Key to sync chats and projects directly on this phone"
                        },
                        icon = Icons.Outlined.Sync,
                        trailing = if (state.cloudSyncBusy) {
                            { CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) }
                        } else {
                            null
                        },
                        onClick = {
                            if (state.cloudSyncEnabled) onSyncCloudVaultNow() else showRecoveryKeyDialog = true
                        },
                    )
                    if (state.cloudSyncEnabled) {
                        SwitchRow(
                            title = "Sync AI model API keys (optional)",
                            subtitle = if (state.configuredDirectProviders.isNotEmpty()) {
                                "Active keys: ${state.configuredDirectProviders.joinToString(", ")}"
                            } else {
                                "Off by default. Syncs approved model keys encrypted under a separate vault key."
                            },
                            icon = Icons.Outlined.VpnKey,
                            checked = state.cloudSyncProviderKeys,
                            onCheckedChange = { next ->
                                if (next) showKeySyncConfirm = true else onSetCloudSyncProviderKeys(false)
                            },
                        )
                    }
                    GroupRow(
                        title = "Own AI model API keys",
                        subtitle = if (state.configuredDirectProviders.isNotEmpty()) {
                            "${state.configuredDirectProviders.size} saved (${state.configuredDirectProviders.joinToString(", ")})"
                        } else {
                            "Add OpenAI, Anthropic, Mistral, DeepSeek, Gemini or OpenRouter keys"
                        },
                        icon = Icons.Outlined.Key,
                        showChevron = true,
                        onClick = { showApiKeysDialog = true },
                    )
                    if (state.cloudPlanName != null || state.freeStarterEnabled || state.cloudSyncEnabled || state.configuredDirectProviders.isNotEmpty()) {
                        GroupRow(
                            title = "Clear cloud chat & keys on this phone",
                            titleColor = MaterialTheme.colorScheme.error,
                            onClick = onSignOutCloudAccount,
                        )
                    }
                }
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
                    subtitle = "Approvals, Cloud Chat replies and finished automations.",
                    icon = Icons.Outlined.NotificationsNone,
                    checked = state.preferences.backgroundAlertsEnabled,
                    onCheckedChange = { next ->
                        if (next && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        } else {
                            onBackgroundAlertsChange(next)
                        }
                    },
                )
                SwitchRow(
                    title = "Share approximate location in chats",
                    subtitle = if (state.preferences.locationSharingEnabled) {
                        state.approximateLocationPreview?.let { place ->
                            "Sharing approx. $place while the app is open (fixes older than 30 min are ignored; never used in Incognito or Local-only chats)."
                        } ?: "On · waiting for a fresh approximate location fix (under 30 min old). Never used in Incognito or Local-only chats."
                    } else {
                        "Optional, off by default. Uses approximate city-level location only while the app is open (never in Incognito or Local-only chats)."
                    },
                    icon = Icons.Outlined.LocationOn,
                    checked = state.preferences.locationSharingEnabled,
                    onCheckedChange = { next ->
                        if (next) {
                            locationPermissionLauncher.launch(Manifest.permission.ACCESS_COARSE_LOCATION)
                        } else {
                            onLocationSharingChange(false)
                        }
                    },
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
