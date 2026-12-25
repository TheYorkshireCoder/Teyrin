package com.teyrin.companion.ui

import android.os.Build
import android.util.Log
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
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
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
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
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import com.teyrin.companion.data.CompanionUiState

private const val SCANNER_FAILED =
    "The scanner couldn't open. It may still be downloading, so try again in a minute, or paste the link below."

@Composable
fun PairingScreen(
    state: CompanionUiState,
    onPairWithUri: (String, String) -> Unit,
    onStartDemoMode: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    var showManual by remember { mutableStateOf(false) }
    var pastedUri by remember { mutableStateOf("") }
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
            .background(MaterialTheme.colorScheme.background)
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
            text = "Your chats, approvals and jobs, straight from your own computer. Keys and files stay there.",
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )

        GroupPanel(modifier = Modifier.padding(top = 18.dp)) {
            Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                PairingStep(1, "On your computer, open Teyrin, then Settings, then Phone.")
                PairingStep(2, "Turn on Phone access, then press Connect.")
                PairingStep(3, "Press Show the code, then scan it here.")
            }
        }

        val errorToShow = localError ?: state.errorMessage
        if (errorToShow != null) {
            NoticeBar(text = errorToShow, tone = NoticeTone.ERROR)
        }

        Button(
            onClick = startScan,
            enabled = !state.isPairingBusy,
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp).heightIn(min = 56.dp),
        ) {
            if (state.isPairingBusy) {
                CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                Text("Connecting", modifier = Modifier.padding(start = 12.dp))
            } else {
                Icon(Icons.Outlined.QrCodeScanner, contentDescription = null)
                Text("Scan code", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(start = 10.dp))
            }
        }
        FilledTonalButton(
            onClick = onStartDemoMode,
            enabled = !state.isPairingBusy,
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        ) {
            Text("Try demo mode", style = MaterialTheme.typography.titleMedium)
        }
        TextButton(onClick = { showManual = !showManual }) {
            Text(if (showManual) "Hide other ways to pair" else "Pair without the camera")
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
