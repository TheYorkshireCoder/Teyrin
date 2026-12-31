package com.teyrin.companion.ui

import android.os.Build
import android.util.Log
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.ui.theme.LocalTeyrinColors

private const val SCANNER_FAILED =
    "The scanner couldn't open. It may still be downloading, so try again in a minute, or paste the link below."

@Composable
fun PairingScreen(
    state: CompanionUiState,
    onPairWithUri: (String, String) -> Unit,
    onStartFreeStarter: () -> Unit = {},
    onActivateCloudPlan: (String) -> Unit = {},
    onSignInWithPasskey: () -> Unit = {},
    onSaveDirectProviderKey: (String, String) -> Unit = { _, _ -> },
    onStartDemoMode: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    var showManual by remember { mutableStateOf(false) }
    var showCloudSetup by remember { mutableStateOf(false) }
    var pastedUri by remember { mutableStateOf("") }
    var activationCode by remember { mutableStateOf("") }
    var selectedProvider by remember { mutableStateOf("openai") }
    var apiKeyInput by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf<String?>(null) }

    val deviceName = remember {
        "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".trim()
    }

    val scannerFailed = {
        localError = SCANNER_FAILED
        showManual = true
    }
    val startScan = {
        localError = null
        // Opening the scanner can throw as well as report a failure.
        try {
            val options = GmsBarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                .enableAutoZoom()
                .build()
            GmsBarcodeScanning.getClient(context, options)
                .startScan()
                .addOnSuccessListener { barcode ->
                    val raw = barcode.rawValue
                    if (raw.isNullOrBlank()) scannerFailed() else onPairWithUri(raw, deviceName)
                }
                .addOnFailureListener { err ->
                    Log.w("PairingScreen", "The scanner failed", err)
                    scannerFailed()
                }
        } catch (err: RuntimeException) {
            Log.w("PairingScreen", "The scanner did not open", err)
            scannerFailed()
        }
        Unit
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(LocalTeyrinColors.current.sidebar)
            .systemBarsPadding()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
    ) {
        TeyrinLogoMark(size = 84.dp, cornerRadius = 25.dp)
        Text(
            text = "Teyrin, in your pocket",
            style = MaterialTheme.typography.headlineMedium,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 14.dp).semantics { heading() },
        )
        Text(
            text = "Chat right away with AI on your phone — even with your computer off — or pair your Mac, Windows or Linux computer for files, coding and connected apps.",
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )

        val errorToShow = localError ?: state.errorMessage
        if (errorToShow != null) {
            NoticeBar(text = errorToShow, tone = NoticeTone.ERROR)
        }

        Button(
            onClick = onStartFreeStarter,
            enabled = !state.isPairingBusy,
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp).heightIn(min = 56.dp),
        ) {
            if (state.isPairingBusy) {
                CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                Text("Setting up…", modifier = Modifier.padding(start = 12.dp))
            } else {
                Icon(Icons.Outlined.AutoAwesome, contentDescription = null)
                Text(
                    "Start chatting free",
                    style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.padding(start = 10.dp),
                )
            }
        }

        FilledTonalButton(
            onClick = startScan,
            enabled = !state.isPairingBusy,
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        ) {
            Icon(Icons.Outlined.QrCodeScanner, contentDescription = null)
            Text(
                "Pair with computer (QR code)",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.padding(start = 10.dp),
            )
        }

        FilledTonalButton(
            onClick = {
                localError = null
                onSignInWithPasskey()
            },
            enabled = !state.isPairingBusy && !state.passkeyBusy,
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        ) {
            Icon(Icons.Outlined.Fingerprint, contentDescription = null)
            Text(
                "Sign in with a passkey",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.padding(start = 10.dp),
            )
        }

        OutlinedButton(
            onClick = { showCloudSetup = !showCloudSetup },
            enabled = !state.isPairingBusy,
            modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
        ) {
            Icon(Icons.Outlined.Key, contentDescription = null)
            Text(
                if (showCloudSetup) "Hide code & API key setup" else "Use a plan code or own API key",
                modifier = Modifier.padding(start = 10.dp),
            )
        }

        AnimatedVisibility(visible = showCloudSetup) {
            GroupPanel {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        text = "Activate a Teyrin Plus, Pro or Cloud Sync plan",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    OutlinedTextField(
                        value = activationCode,
                        onValueChange = { activationCode = it },
                        label = { Text("Activation code (from Teyrin Desktop)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    FilledTonalButton(
                        onClick = {
                            localError = null
                            onActivateCloudPlan(activationCode)
                        },
                        enabled = activationCode.isNotBlank() && !state.isPairingBusy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Activate plan on this phone") }

                    Text(
                        text = "Or use your own model API key directly",
                        style = MaterialTheme.typography.titleSmall,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        OkHttpDirectAiClient.SUPPORTED_MOBILE_BYOK_PROVIDERS.forEach { (id, label) ->
                            FilterChip(
                                selected = selectedProvider == id,
                                onClick = { selectedProvider = id },
                                label = { Text(label) },
                            )
                        }
                    }
                    OutlinedTextField(
                        value = apiKeyInput,
                        onValueChange = { apiKeyInput = it },
                        label = { Text("Provider API key (kept in Android Keystore)") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    FilledTonalButton(
                        onClick = {
                            localError = null
                            onSaveDirectProviderKey(selectedProvider, apiKeyInput)
                            apiKeyInput = ""
                        },
                        enabled = apiKeyInput.trim().length >= 16 && !state.isPairingBusy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Save API key & start chatting") }
                }
            }
        }

        GroupPanel(modifier = Modifier.padding(top = 6.dp)) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Pairing a computer unlocks local files, coding & connectors:", style = MaterialTheme.typography.labelLarge)
                PairingStep(1, "On your computer, open Teyrin, then Settings, then Phone.")
                PairingStep(2, "Turn on Phone access, then press Connect.")
                PairingStep(3, "Press Show the code, then scan it here.")
            }
        }

        TextButton(onClick = onStartDemoMode, enabled = !state.isPairingBusy) {
            Text("Try demo mode")
        }
        TextButton(onClick = { showManual = !showManual }) {
            Text(if (showManual) "Hide manual pairing link" else "Pair without the camera")
        }

        AnimatedVisibility(visible = showManual) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "On your computer, press Copy pairing link and send it to this phone. It works once, for ten minutes.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FilledTonalButton(
                    onClick = {
                        val copied = clipboard.getText()?.text.orEmpty()
                        if (copied.isBlank()) {
                            localError = "There is nothing to paste yet. Copy the link on this phone first."
                        } else {
                            localError = null
                            pastedUri = copied
                            onPairWithUri(copied, deviceName)
                        }
                    },
                    enabled = !state.isPairingBusy,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                ) { Text("Paste link and pair") }
                OutlinedTextField(
                    value = pastedUri,
                    onValueChange = { pastedUri = it },
                    label = { Text("Pairing link") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                FilledTonalButton(
                    onClick = {
                        localError = null
                        onPairWithUri(pastedUri, deviceName)
                    },
                    enabled = pastedUri.isNotBlank() && !state.isPairingBusy,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                ) { Text("Pair with link") }
            }
        }
    }
}

@Composable
private fun PairingStep(number: Int, text: String) {
    Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
        Text(
            text = "$number",
            style = MaterialTheme.typography.titleMedium,
            color = MaterialTheme.colorScheme.primary,
        )
        Text(text = text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
    }
}
