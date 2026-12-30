package com.teyrin.companion.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.CloudDownload
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.LaptopMac
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.NotificationsNone
import androidx.compose.material.icons.outlined.Bedtime
import androidx.compose.material.icons.outlined.GraphicEq
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.ShoppingBag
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
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import android.app.Activity
import androidx.compose.foundation.shape.RoundedCornerShape
import com.teyrin.companion.BuildConfig
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.GooglePlayBillingClient
import com.teyrin.companion.data.MobileStoreCatalog
import com.teyrin.companion.data.MobileStorePlanUi
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.PlayPurchaseOutcome
import com.teyrin.companion.data.RegionalFormatting
import com.teyrin.companion.ui.theme.ThemeMode
import kotlinx.coroutines.launch

internal fun shouldShowCloudPushControls(
    cloudPushConfigured: Boolean = BuildConfig.CLOUD_PUSH_CONFIGURED,
): Boolean = cloudPushConfigured

@Composable
fun SettingsScreen(
    state: CompanionUiState,
    onReconnect: () -> Unit,
    onSwitchComputer: (String) -> Unit = {},
    onAddComputer: () -> Unit = {},
    onRemoveComputer: (String) -> Unit = {},
    onThemeChange: (ThemeMode) -> Unit,
    onUnitSystemChange: (String) -> Unit = {},
    onRegionCountryChange: (String) -> Unit = {},
    onCurrencyDisplayChange: (String) -> Unit = {},
    onDateFormatChange: (String) -> Unit = {},
    onBiometricChange: (Boolean) -> Unit,
    onBackgroundAlertsChange: (Boolean) -> Unit,
    onLocationSharingChange: (Boolean) -> Unit = {},
    onPreferCloudChatChange: (Boolean) -> Unit = {},
    onCloudWebSearchChange: (Boolean) -> Unit = {},
    onEnhancedCloudVoiceChange: (Boolean) -> Unit = {},
    onUpdatePushPreferences: (
        enabled: Boolean,
        quietHoursEnabled: Boolean,
        quietHoursStartHour: Int?,
        quietHoursEndHour: Int?,
    ) -> Unit = { _, _, _, _ -> },
    onStartFreeStarter: () -> Unit = {},
    onActivateCloudPlan: (String) -> Unit = {},
    onCompleteGooglePlayPurchase: (String, String, String?) -> Unit = { _, _, _ -> },
    onRestoreGooglePlayPurchases: (List<Pair<String, String>>, String?) -> Unit = { _, _ -> },
    onReclaimPendingGooglePlayPurchase: () -> Unit = {},
    onDismissPendingStoreReclaim: () -> Unit = {},
    onIssueDesktopActivationCode: () -> Unit = {},
    onDismissIssuedActivationCode: () -> Unit = {},
    onIssueDeviceTransferCode: () -> Unit = {},
    onDismissIssuedDeviceTransferCode: () -> Unit = {},
    onDismissGeneratedRecoveryKey: () -> Unit = {},
    onConnectCloudSyncVault: (String) -> Unit = {},
    onSetCloudSyncEnabled: (Boolean) -> Unit = {},
    onDeleteAllSyncedCloudData: () -> Unit = {},
    onSyncCloudVaultNow: () -> Unit = {},
    onSetCloudSyncProviderKeys: (Boolean) -> Unit = {},
    onResolveImportedKeySyncConsent: (Boolean) -> Unit = {},
    onImportCloudFromComputer: () -> Unit = {},
    onSaveDirectProviderKey: (String, String) -> Unit = { _, _ -> },
    onRemoveDirectProviderKey: (String, Boolean) -> Unit = { _, _ -> },
    onSavePersonalMemory: (String, String, String) -> Unit = { _, _, _ -> },
    onAutomaticMemoryChange: (Boolean) -> Unit = {},
    onConfirmMemorySuggestion: (String) -> Unit = {},
    onDismissMemorySuggestion: (String) -> Unit = {},
    onDeletePersonalMemory: (String) -> Unit = {},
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
    var showPersonalMemoriesDialog by remember { mutableStateOf(false) }
    var memoryCategoryInput by remember { mutableStateOf("profile") }
    var memoryTextInput by remember { mutableStateOf("") }
    var selectedKeyProvider by remember { mutableStateOf("openai") }
    var apiKeyInput by remember { mutableStateOf("") }
    var showKeySyncConfirm by remember { mutableStateOf(false) }
    var showDeleteCloudDataConfirm by remember { mutableStateOf(false) }
    var pendingRemoveKeyProvider by remember { mutableStateOf<String?>(null) }
    var showStorePlansDialog by remember { mutableStateOf(false) }
    var storeCatalog by remember { mutableStateOf(MobileStoreCatalog.defaultPlans) }
    var storeNotice by remember { mutableStateOf<String?>(null) }
    var storeBusy by remember { mutableStateOf(false) }
    var transferCodeInput by remember { mutableStateOf("") }
    var showRegionDialog by remember { mutableStateOf(false) }
    var showCurrencyDialog by remember { mutableStateOf(false) }
    var showDateFormatDialog by remember { mutableStateOf(false) }
    var showAdvancedPlanSetup by remember { mutableStateOf(false) }

    val context = LocalContext.current
    val uriHandler = LocalUriHandler.current
    val clipboard = LocalClipboardManager.current
    val uiScope = rememberCoroutineScope()
    val billingGateway = remember(context) { GooglePlayBillingClient(context) }

    DisposableEffect(billingGateway) {
        onDispose { billingGateway.endConnection() }
    }

    LaunchedEffect(showStorePlansDialog) {
        if (showStorePlansDialog) {
            storeCatalog = runCatching { billingGateway.loadCatalog() }
                .getOrDefault(MobileStoreCatalog.defaultPlans)
        }
    }

    if (showStorePlansDialog) {
        AlertDialog(
            onDismissRequest = { if (!storeBusy) showStorePlansDialog = false },
            title = { Text("Teyrin Plans") },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        "Subscribe via Google Play to use Teyrin standalone on your phone and unlock your computers with a one-time activation code. Subscriptions renew automatically unless cancelled in Google Play.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    storeNotice?.let { msg ->
                        Text(
                            msg,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    storeCatalog.forEach { plan: MobileStorePlanUi ->
                        val isCurrent = state.cloudPlanId == plan.planId
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    Text(
                                        plan.title,
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.weight(1f).padding(end = 8.dp),
                                    )
                                    Text(
                                        plan.displayPrice,
                                        style = MaterialTheme.typography.titleSmall,
                                        color = MaterialTheme.colorScheme.primary,
                                        maxLines = 2,
                                        textAlign = androidx.compose.ui.text.style.TextAlign.End,
                                    )
                                }
                                Text(plan.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                plan.features.forEach { feat ->
                                    Text("• $feat", style = MaterialTheme.typography.labelSmall)
                                }
                                val actionLabel = when {
                                    isCurrent -> "Current plan"
                                    state.cloudPlanId != null &&
                                        MobileStoreCatalog.planTierRank(plan.productId) > MobileStoreCatalog.planTierRank(state.cloudPlanId) ->
                                        "Upgrade · ${plan.displayPrice}"
                                    state.cloudPlanId != null ->
                                        "Switch · ${plan.displayPrice}"
                                    else -> "Subscribe · ${plan.displayPrice}"
                                }
                                Button(
                                    onClick = {
                                        val activity = context as? Activity
                                        if (activity == null) {
                                            storeNotice = "Open Teyrin normally to complete checkout."
                                            return@Button
                                        }
                                        storeBusy = true
                                        storeNotice = null
                                        uiScope.launch {
                                            when (
                                                val outcome = billingGateway.launchSubscriptionPurchase(
                                                    activity = activity,
                                                    productId = plan.productId,
                                                    obfuscatedAccountId = state.storeAccountToken.takeIf { it.isNotBlank() },
                                                )
                                            ) {
                                                is PlayPurchaseOutcome.Purchased -> {
                                                    storeBusy = false
                                                    showStorePlansDialog = false
                                                    val code = transferCodeInput.trim().takeIf { it.isNotEmpty() }
                                                    transferCodeInput = ""
                                                    onCompleteGooglePlayPurchase(outcome.grant.purchaseToken, outcome.grant.productId, code)
                                                }
                                                PlayPurchaseOutcome.Pending -> {
                                                    storeBusy = false
                                                    storeNotice = "Purchase is pending Google Play approval."
                                                }
                                                PlayPurchaseOutcome.Cancelled -> {
                                                    storeBusy = false
                                                }
                                                is PlayPurchaseOutcome.Error -> {
                                                    storeBusy = false
                                                    storeNotice = outcome.message
                                                }
                                            }
                                        }
                                    },
                                    enabled = !storeBusy && !isCurrent,
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(top = 4.dp),
                                ) {
                                    Text(
                                        actionLabel,
                                        maxLines = 2,
                                        softWrap = true,
                                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                    OutlinedTextField(
                        value = transferCodeInput,
                        onValueChange = { transferCodeInput = it.uppercase().take(16) },
                        label = { Text("Device transfer code (optional)") },
                        placeholder = { Text("8-character code from your first phone") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                storeBusy = true
                                storeNotice = null
                                uiScope.launch {
                                    val result = billingGateway.queryActiveSubscriptions()
                                    storeBusy = false
                                    result.onSuccess { grants ->
                                        showStorePlansDialog = false
                                        val code = transferCodeInput.trim().takeIf { it.isNotEmpty() }
                                        transferCodeInput = ""
                                        onRestoreGooglePlayPurchases(
                                            grants.map { it.purchaseToken to it.productId },
                                            code,
                                        )
                                    }.onFailure { err ->
                                        storeNotice = err.message ?: "Could not restore purchases."
                                    }
                                }
                            },
                            enabled = !storeBusy,
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("Restore purchases")
                        }
                        OutlinedButton(
                            onClick = { runCatching { uriHandler.openUri(MobileStoreCatalog.PLAY_SUBSCRIPTIONS_URL) } },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("Manage")
                        }
                    }
                    if (state.pendingStoreReclaim != null) {
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.35f),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    "Plan linked to another phone",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                Text(
                                    "Reinstalled Teyrin or lost your previous phone? Moving your plan signs out the previous lost phone (capped at 3 moves per 30 days).",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                Button(
                                    onClick = {
                                        showStorePlansDialog = false
                                        onReclaimPendingGooglePlayPurchase()
                                    },
                                    enabled = !storeBusy && !state.cloudSyncBusy,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text("Move my plan to this phone")
                                }
                            }
                        }
                    }
                    Text(
                        "Subscriptions renew monthly through Google Play until cancelled in Google Play Subscriptions.",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = { showStorePlansDialog = false }, enabled = !storeBusy) {
                    Text("Close")
                }
            },
        )
    }

    state.pendingStoreReclaim?.let { pendingReclaim ->
        AlertDialog(
            onDismissRequest = onDismissPendingStoreReclaim,
            title = { Text("Move my plan to this phone?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        pendingReclaim.errorMessage,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Text(
                        "If you reinstalled Teyrin or lost your previous phone, tap \"Move my plan to this phone\" below. This signs out the previous lost phone and is capped at 3 moves per 30 days.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        "Adding a second phone instead? Tap \"Enter Recovery Key\" or use a transfer code from your other device.",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = onReclaimPendingGooglePlayPurchase,
                    enabled = !state.cloudSyncBusy,
                ) {
                    Text("Move my plan to this phone")
                }
            },
            dismissButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(
                        onClick = {
                            onDismissPendingStoreReclaim()
                            showRecoveryKeyDialog = true
                        },
                    ) { Text("Enter Recovery Key") }
                    TextButton(onClick = onDismissPendingStoreReclaim) { Text("Cancel") }
                }
            },
        )
    }

    if (showDeleteCloudDataConfirm) {
        AlertDialog(
            onDismissRequest = { showDeleteCloudDataConfirm = false },
            title = { Text("Delete your synced cloud data?") },
            text = {
                Text(
                    "This permanently deletes your encrypted chats, backups, cloud connectors, and briefings for this account. On a Team plan, only your own synced data is deleted — colleagues' data is untouched.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showDeleteCloudDataConfirm = false
                        onDeleteAllSyncedCloudData()
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
                ) { Text("Delete my cloud data") }
            },
            dismissButton = {
                TextButton(onClick = { showDeleteCloudDataConfirm = false }) { Text("Cancel") }
            },
        )
    }

    state.issuedDesktopActivationCode?.let { code ->
        AlertDialog(
            onDismissRequest = onDismissIssuedActivationCode,
            title = { Text("Add a computer") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Open Teyrin Desktop on your Mac, Windows PC or Linux computer → Settings → Plans & Usage → Enter activation code:",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = code,
                            style = MaterialTheme.typography.titleMedium.copy(fontFamily = FontFamily.Monospace),
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                        )
                    }
                    Text(
                        "Single-use code valid for 24 hours. Your mobile subscription unlocks Desktop automatically.",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    clipboard.setText(AnnotatedString(code))
                    onDismissIssuedActivationCode()
                }) {
                    Text("Copy code")
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissIssuedActivationCode) { Text("Done") }
            },
        )
    }

    state.issuedDeviceTransferCode?.let { transferCode ->
        AlertDialog(
            onDismissRequest = onDismissIssuedDeviceTransferCode,
            title = { Text("Transfer subscription to another phone") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "On your second phone, open Teyrin → Settings → Subscribe or manage plan, enter this one-time transfer code, and tap Restore purchases:",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = transferCode,
                            style = MaterialTheme.typography.titleMedium.copy(fontFamily = FontFamily.Monospace),
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                        )
                    }
                    Text(
                        "Single-use code valid for 10 minutes. Keep this code private.",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    clipboard.setText(AnnotatedString(transferCode))
                    onDismissIssuedDeviceTransferCode()
                }) {
                    Text("Copy code")
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissIssuedDeviceTransferCode) { Text("Done") }
            },
        )
    }

    state.generatedRecoveryKeyToBackup?.let { newKey ->
        AlertDialog(
            onDismissRequest = onDismissGeneratedRecoveryKey,
            title = { Text("Save your Sync Recovery Key") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Teyrin created an end-to-end encrypted sync key on this phone. Save it in a password manager — you will enter this same key on your computer to sync chats privately.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = newKey,
                            style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                            modifier = Modifier.fillMaxWidth().padding(12.dp),
                        )
                    }
                }
            },
            confirmButton = {
                Button(onClick = {
                    clipboard.setText(AnnotatedString(newKey))
                    onDismissGeneratedRecoveryKey()
                }) {
                    Text("Copy & saved")
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissGeneratedRecoveryKey) { Text("Later") }
            },
        )
    }

    val locationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        onLocationSharingChange(granted)
    }

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        onBackgroundAlertsChange(granted)
        onUpdatePushPreferences(
            granted,
            state.preferences.quietHoursEnabled,
            state.preferences.quietHoursStartHour,
            state.preferences.quietHoursEndHour,
        )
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

    if (showPersonalMemoriesDialog) {
        val memoryCategories = listOf(
            "profile" to "Profile",
            "preferences" to "Preferences",
            "family" to "Family",
            "projects" to "Projects",
            "general" to "General",
        )
        AlertDialog(
            onDismissRequest = { showPersonalMemoriesDialog = false },
            title = { Text("Personal memories") },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        "End-to-end encrypted with your Sync Recovery Key and synced across your devices. Excluded from Incognito, Local-only, and Google Workspace isolated chats.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        memoryCategories.forEach { (id, label) ->
                            FilterChip(
                                selected = memoryCategoryInput == id,
                                onClick = { memoryCategoryInput = id },
                                label = { Text(label) },
                            )
                        }
                    }
                    OutlinedTextField(
                        value = memoryTextInput,
                        onValueChange = { memoryTextInput = it },
                        label = { Text("Add a personal fact") },
                        placeholder = { Text("e.g. Staying near Consett with dog Mylo") },
                        singleLine = false,
                        maxLines = 3,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Button(
                        onClick = {
                            val cleanText = memoryTextInput.trim()
                            if (cleanText.isNotEmpty()) {
                                val slug = cleanText.lowercase()
                                    .replace(Regex("[^a-z0-9]+"), "_")
                                    .trim('_')
                                    .take(28)
                                    .ifBlank { "note" }
                                onSavePersonalMemory("user.$memoryCategoryInput.$slug", memoryCategoryInput, cleanText)
                                memoryTextInput = ""
                            }
                        },
                        enabled = memoryTextInput.trim().length >= 3,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Save memory")
                    }
                    if (state.pendingMemorySuggestions.isNotEmpty()) {
                        Text(
                            "Suggested memories (inactive until saved)",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                        )
                        state.pendingMemorySuggestions.forEach { suggestion ->
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.35f),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(
                                    modifier = Modifier.fillMaxWidth().padding(10.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = suggestion.text,
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        TextButton(onClick = { onConfirmMemorySuggestion(suggestion.id) }) {
                                            Text("Save")
                                        }
                                        TextButton(onClick = { onDismissMemorySuggestion(suggestion.id) }) {
                                            Text("Dismiss")
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (state.personalMemories.isEmpty()) {
                        Text(
                            "No personal memories saved yet.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    } else {
                        state.personalMemories.forEach { memory ->
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = memory.category.replaceFirstChar { it.uppercase() },
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.primary,
                                        )
                                        Text(
                                            text = memory.text,
                                            style = MaterialTheme.typography.bodySmall,
                                        )
                                    }
                                    IconButton(onClick = { onDeletePersonalMemory(memory.id) }) {
                                        Icon(
                                            imageVector = Icons.Outlined.DeleteOutline,
                                            contentDescription = "Delete memory",
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showPersonalMemoriesDialog = false }) { Text("Done") }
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
                SectionLabel("Plan & Sync", modifier = Modifier.padding(start = 6.dp, top = 14.dp))
                GroupPanel {
                    if (state.shouldPromptComputerCloudImport) {
                        GroupRow(
                            title = if (!state.computerCloudPlanName.isNullOrBlank()) {
                                "Turn on ${state.computerCloudPlanName} from ${state.hostName.ifBlank { "computer" }}"
                            } else {
                                "Turn on Cloud Sync from ${state.hostName.ifBlank { "computer" }}"
                            },
                            subtitle = "One tap — brings your plan and encrypted sync to this phone",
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
                        title = state.cloudPlanName?.let { "Teyrin $it" }
                            ?: if (state.freeStarterEnabled) "Teyrin Free Starter" else "Choose a plan",
                        subtitle = when {
                            state.cloudPlanName != null -> "Active · Manage plan or upgrade"
                            state.freeStarterEnabled -> "Upgrade for more AI & Cloud Sync"
                            else -> "Free Starter, Cloud Sync, Plus or Pro"
                        },
                        icon = Icons.Outlined.ShoppingBag,
                        showChevron = true,
                        onClick = { showStorePlansDialog = true },
                    )
                    if (state.cloudPlanName == null && !state.freeStarterEnabled) {
                        GroupRow(
                            title = "Enable Teyrin Free Starter",
                            subtitle = "Free daily chat model — no card needed",
                            icon = Icons.Outlined.AutoAwesome,
                            showChevron = true,
                            onClick = onStartFreeStarter,
                        )
                    }
                    if (state.cloudPlanName != null || state.cloudSyncEnabled || state.hasCloudRecoveryKey) {
                        SwitchRow(
                            title = "Direct Cloud Sync",
                            subtitle = when {
                                state.cloudSyncEnabled -> "On · Synced ${formatLastUpdatedLabel(state.cloudSyncLastSyncedAt)}"
                                state.hasCloudRecoveryKey -> "Paused · Turn back on any time"
                                else -> "Off · Sync chats, memories and settings encrypted"
                            },
                            icon = Icons.Outlined.Sync,
                            checked = state.cloudSyncEnabled,
                            enabled = !state.cloudSyncBusy,
                            onCheckedChange = onSetCloudSyncEnabled,
                        )
                    }
                    SwitchRow(
                        title = "Cloud Web Search",
                        subtitle = "Live web citations when your computer is off",
                        icon = Icons.Outlined.Language,
                        checked = state.cloudWebSearchEnabled,
                        onCheckedChange = onCloudWebSearchChange,
                    )
                    SwitchRow(
                        title = "Enhanced cloud voice",
                        subtitle = if (state.enhancedCloudVoiceAvailable) {
                            "Natural British voice in Voice mode"
                        } else {
                            "Included with Plus and Pro plans"
                        },
                        icon = Icons.Outlined.GraphicEq,
                        checked = state.preferences.enhancedCloudVoiceEnabled && state.enhancedCloudVoiceAvailable,
                        enabled = state.enhancedCloudVoiceAvailable,
                        onCheckedChange = onEnhancedCloudVoiceChange,
                    )
                    if (state.pairedComputers.isNotEmpty() &&
                        (state.cloudPlanName != null || state.freeStarterEnabled || state.configuredDirectProviders.isNotEmpty())
                    ) {
                        SwitchRow(
                            title = "Prefer Cloud Chat",
                            subtitle = "Chat in the cloud even when your computer is online",
                            icon = Icons.Outlined.Cloud,
                            checked = state.preferCloudChat,
                            onCheckedChange = onPreferCloudChatChange,
                        )
                    }
                    SwitchRow(
                        title = "Automatic memory",
                        subtitle = if (state.preferences.automaticMemoryEnabled) {
                            "Saves everyday facts with Undo; sensitive details ask first"
                        } else {
                            "Off · Only saves when you add facts manually"
                        },
                        icon = Icons.Outlined.AutoAwesome,
                        checked = state.preferences.automaticMemoryEnabled,
                        onCheckedChange = onAutomaticMemoryChange,
                    )
                    GroupRow(
                        title = "Personal memories",
                        subtitle = if (state.personalMemories.isNotEmpty()) {
                            "${state.personalMemories.size} saved · Encrypted & synced"
                        } else {
                            "Facts Teyrin remembers about you"
                        },
                        icon = Icons.Outlined.BookmarkBorder,
                        showChevron = true,
                        onClick = { showPersonalMemoriesDialog = true },
                    )
                    val showStandaloneActivationRow =
                        state.connectionState == ConnectionState.UNPAIRED && state.cloudPlanName == null
                    if (showStandaloneActivationRow) {
                        GroupRow(
                            title = "Already subscribed on desktop?",
                            subtitle = "Enter your one-time activation code",
                            icon = Icons.Outlined.Cloud,
                            showChevron = true,
                            onClick = { showPlanCodeDialog = true },
                        )
                    }
                    GroupRow(
                        title = "Manual setup & advanced",
                        subtitle = "Codes, recovery key, own API keys, reset",
                        icon = if (showAdvancedPlanSetup) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        onClick = { showAdvancedPlanSetup = !showAdvancedPlanSetup },
                    )
                    if (showAdvancedPlanSetup) {
                        if (state.connectionState == ConnectionState.CONNECTED && !state.shouldPromptComputerCloudImport) {
                            GroupRow(
                                title = "Import plan & Cloud Sync from computer",
                                subtitle = "One tap (asks on your computer first)",
                                icon = Icons.Outlined.CloudDownload,
                                trailing = if (state.cloudSyncBusy) {
                                    { CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) }
                                } else {
                                    null
                                },
                                onClick = onImportCloudFromComputer,
                            )
                        }
                        if (!showStandaloneActivationRow) {
                            GroupRow(
                                title = "Enter activation code",
                                subtitle = "Use a one-time code from desktop",
                                icon = Icons.Outlined.Cloud,
                                showChevron = true,
                                onClick = { showPlanCodeDialog = true },
                            )
                        }
                        if (state.cloudPlanName != null) {
                            GroupRow(
                                title = "Add a computer (Get activation code)",
                                subtitle = "Use this plan on Mac, Windows or Linux",
                                icon = Icons.Outlined.LaptopMac,
                                showChevron = true,
                                onClick = onIssueDesktopActivationCode,
                            )
                            GroupRow(
                                title = "Transfer subscription to another phone",
                                subtitle = "Creates a 10-minute one-time code",
                                icon = Icons.Outlined.VpnKey,
                                showChevron = true,
                                onClick = onIssueDeviceTransferCode,
                            )
                        }
                        GroupRow(
                            title = if (state.cloudSyncEnabled) "Sync vault now" else "Enter existing Sync Recovery Key",
                            subtitle = if (state.cloudSyncEnabled) {
                                "Last synced ${formatLastUpdatedLabel(state.cloudSyncLastSyncedAt)}"
                            } else {
                                "Connect manually to a vault from another device"
                            },
                            icon = Icons.Outlined.VpnKey,
                            trailing = if (state.cloudSyncBusy) {
                                { CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) }
                            } else {
                                null
                            },
                            onClick = {
                                if (state.cloudSyncEnabled) onSyncCloudVaultNow() else showRecoveryKeyDialog = true
                            },
                        )
                        GroupRow(
                            title = "Own AI model API keys",
                            subtitle = if (state.configuredDirectProviders.isNotEmpty()) {
                                "${state.configuredDirectProviders.size} saved (${state.configuredDirectProviders.joinToString(", ")})"
                            } else {
                                "OpenAI, Anthropic, Mistral, DeepSeek, Gemini or OpenRouter"
                            },
                            icon = Icons.Outlined.Key,
                            showChevron = true,
                            onClick = { showApiKeysDialog = true },
                        )
                        if (state.cloudSyncEnabled) {
                            SwitchRow(
                                title = "Sync AI model API keys (optional)",
                                subtitle = if (state.configuredDirectProviders.isNotEmpty()) {
                                    "Active keys: ${state.configuredDirectProviders.joinToString(", ")}"
                                } else {
                                    "Off by default — encrypted under a separate vault key"
                                },
                                icon = Icons.Outlined.VpnKey,
                                checked = state.cloudSyncProviderKeys,
                                onCheckedChange = { next ->
                                    if (next) showKeySyncConfirm = true else onSetCloudSyncProviderKeys(false)
                                },
                            )
                        }
                        if (state.cloudPlanName != null) {
                            GroupRow(
                                title = "Delete my synced cloud data",
                                subtitle = "Wipes your synced chats, connectors and briefings",
                                icon = Icons.Outlined.DeleteOutline,
                                titleColor = MaterialTheme.colorScheme.error,
                                onClick = { showDeleteCloudDataConfirm = true },
                            )
                        }
                        if (state.cloudPlanName != null || state.freeStarterEnabled || state.cloudSyncEnabled || state.configuredDirectProviders.isNotEmpty()) {
                            GroupRow(
                                title = "Clear cloud chat & keys on this phone",
                                titleColor = MaterialTheme.colorScheme.error,
                                onClick = onSignOutCloudAccount,
                            )
                        }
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

            SectionLabel("Region and units", modifier = Modifier.padding(start = 6.dp, top = 14.dp))
            SegmentedChoice(
                options = RegionalFormatting.SUPPORTED_UNIT_SYSTEMS,
                selected = state.preferences.unitSystem,
                onSelect = onUnitSystemChange,
            )
            Spacer(Modifier.height(8.dp))
            GroupPanel {
                GroupRow(
                    title = "Region",
                    subtitle = RegionalFormatting.countryLabel(state.preferences.regionCountry),
                    icon = Icons.Outlined.Language,
                    showChevron = true,
                    onClick = { showRegionDialog = true },
                )
                GroupRow(
                    title = "Currency",
                    subtitle = RegionalFormatting.currencyLabel(state.preferences.currencyDisplay),
                    icon = Icons.Outlined.ShoppingBag,
                    showChevron = true,
                    onClick = { showCurrencyDialog = true },
                )
                GroupRow(
                    title = "Date format",
                    subtitle = RegionalFormatting.dateFormatLabel(state.preferences.dateFormat),
                    icon = Icons.Outlined.Schedule,
                    showChevron = true,
                    onClick = { showDateFormatDialog = true },
                )
            }

            if (showRegionDialog) {
                AlertDialog(
                    onDismissRequest = { showRegionDialog = false },
                    title = { Text("Region") },
                    text = {
                        Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                            for ((code, label) in RegionalFormatting.SUPPORTED_COUNTRIES) {
                                TextButton(
                                    onClick = {
                                        onRegionCountryChange(code)
                                        showRegionDialog = false
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = if (state.preferences.regionCountry == code) "✓ $label" else label,
                                        modifier = Modifier.fillMaxWidth(),
                                        textAlign = TextAlign.Start,
                                    )
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showRegionDialog = false }) { Text("Close") }
                    },
                )
            }
            if (showCurrencyDialog) {
                AlertDialog(
                    onDismissRequest = { showCurrencyDialog = false },
                    title = { Text("Currency") },
                    text = {
                        Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                            for ((code, label) in RegionalFormatting.SUPPORTED_CURRENCIES) {
                                TextButton(
                                    onClick = {
                                        onCurrencyDisplayChange(code)
                                        showCurrencyDialog = false
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = if (state.preferences.currencyDisplay == code) "✓ $label" else label,
                                        modifier = Modifier.fillMaxWidth(),
                                        textAlign = TextAlign.Start,
                                    )
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showCurrencyDialog = false }) { Text("Close") }
                    },
                )
            }
            if (showDateFormatDialog) {
                AlertDialog(
                    onDismissRequest = { showDateFormatDialog = false },
                    title = { Text("Date format") },
                    text = {
                        Column {
                            for ((code, label) in RegionalFormatting.SUPPORTED_DATE_FORMATS) {
                                TextButton(
                                    onClick = {
                                        onDateFormatChange(code)
                                        showDateFormatDialog = false
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(
                                        text = if (state.preferences.dateFormat == code) "✓ $label" else label,
                                        modifier = Modifier.fillMaxWidth(),
                                        textAlign = TextAlign.Start,
                                    )
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showDateFormatDialog = false }) { Text("Close") }
                    },
                )
            }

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
                val showCloudPushControls = shouldShowCloudPushControls()
                val hasPairedComputer = state.pairedComputers.isNotEmpty() || !state.isStandaloneCloudMode
                if (showCloudPushControls || hasPairedComputer) {
                    SwitchRow(
                        title = if (showCloudPushControls) "Notifications" else "Computer connection alerts",
                        subtitle = if (showCloudPushControls) {
                            "Zero-content alerts for approvals, 24/7 briefings, and finished tasks. Private text is never placed in notifications."
                        } else {
                            "Local connection alerts while connected to your paired computer."
                        },
                        icon = Icons.Outlined.NotificationsNone,
                        checked = state.preferences.backgroundAlertsEnabled,
                        onCheckedChange = { next ->
                            if (next && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            } else {
                                onBackgroundAlertsChange(next)
                                if (showCloudPushControls) {
                                    onUpdatePushPreferences(
                                        next,
                                        state.preferences.quietHoursEnabled,
                                        state.preferences.quietHoursStartHour,
                                        state.preferences.quietHoursEndHour,
                                    )
                                }
                            }
                        },
                    )
                }
                if (showCloudPushControls) {
                    SwitchRow(
                        title = "Quiet hours",
                        subtitle = if (state.preferences.quietHoursEnabled) {
                            val start = state.preferences.quietHoursStartHour ?: 22
                            val end = state.preferences.quietHoursEndHour ?: 7
                            "Silence cloud wake alerts from %02d:00 to %02d:00 (%s).".format(
                                start,
                                end,
                                java.util.TimeZone.getDefault().id,
                            )
                        } else {
                            "Pause cloud push alerts overnight in your local timezone."
                        },
                        icon = Icons.Outlined.Bedtime,
                        checked = state.preferences.quietHoursEnabled,
                        enabled = state.preferences.backgroundAlertsEnabled,
                        onCheckedChange = { nextQuiet ->
                            onUpdatePushPreferences(
                                state.preferences.backgroundAlertsEnabled,
                                nextQuiet,
                                state.preferences.quietHoursStartHour ?: 22,
                                state.preferences.quietHoursEndHour ?: 7,
                            )
                        },
                    )
                    if (state.preferences.backgroundAlertsEnabled && state.preferences.quietHoursEnabled) {
                        val qStart = state.preferences.quietHoursStartHour ?: 22
                        val qEnd = state.preferences.quietHoursEndHour ?: 7
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 18.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                TextButton(
                                    onClick = {
                                        onUpdatePushPreferences(true, true, (qStart + 23) % 24, qEnd)
                                    },
                                ) { Text("Start %02d:00 -".format(qStart)) }
                                TextButton(
                                    onClick = {
                                        onUpdatePushPreferences(true, true, (qStart + 1) % 24, qEnd)
                                    },
                                ) { Text("+") }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                TextButton(
                                    onClick = {
                                        onUpdatePushPreferences(true, true, qStart, (qEnd + 23) % 24)
                                    },
                                ) { Text("End %02d:00 -".format(qEnd)) }
                                TextButton(
                                    onClick = {
                                        onUpdatePushPreferences(true, true, qStart, (qEnd + 1) % 24)
                                    },
                                ) { Text("+") }
                            }
                        }
                    }
                }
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
