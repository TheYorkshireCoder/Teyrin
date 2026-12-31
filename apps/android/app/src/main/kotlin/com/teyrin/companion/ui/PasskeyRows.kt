package com.teyrin.companion.ui

import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.PasskeySummary
import java.text.DateFormat
import java.util.Date

/** Signing in with a passkey, or the passkeys on this plan. */
@Composable
internal fun PasskeyRows(
    state: CompanionUiState,
    onSignIn: () -> Unit,
    onAdd: () -> Unit,
    onRefresh: () -> Unit,
    onRemove: (String) -> Unit,
) {
    var removing by remember { mutableStateOf<PasskeySummary?>(null) }
    val spinner: (@Composable () -> Unit)? = if (state.passkeyBusy) {
        { CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp) }
    } else {
        null
    }
    if (state.cloudPlanName == null) {
        GroupRow(
            title = "Sign in with a passkey",
            subtitle = "Brings your plan and your chats to this phone",
            icon = Icons.Outlined.Fingerprint,
            trailing = spinner,
            onClick = onSignIn,
        )
        return
    }
    if (!state.cloudSyncEnabled) return
    LaunchedEffect(state.cloudPlanName, state.cloudSyncEnabled) { onRefresh() }
    GroupRow(
        title = if (state.passkeys.isEmpty()) "Add a passkey" else "Add another passkey",
        subtitle = "Sign in on your other devices, with no code to copy",
        icon = Icons.Outlined.Fingerprint,
        trailing = spinner,
        onClick = onAdd,
    )
    state.passkeys.forEach { passkey ->
        GroupRow(
            title = "Passkey from ${passkeyMadeOn(passkey.madeOn)}",
            subtitle = "Added ${shortDate(passkey.addedAt)} · " +
                (passkey.lastUsedAt?.let { "Last used ${shortDate(it)}" } ?: "Not used yet"),
            icon = Icons.Outlined.Fingerprint,
            showChevron = true,
            onClick = { removing = passkey },
        )
    }
    removing?.let { passkey ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text("Remove this passkey?") },
            text = {
                Text(
                    "It will no longer sign you in to Teyrin. Devices that are already signed in stay signed in. " +
                        "You can also delete it from your passwords app.",
                )
            },
            confirmButton = {
                Button(onClick = {
                    removing = null
                    onRemove(passkey.id)
                }) { Text("Remove") }
            },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("Cancel") } },
        )
    }
}

internal fun passkeyMadeOn(device: String): String = when (device) {
    "android" -> "an Android phone"
    "ios" -> "an iPhone"
    "mac" -> "a Mac"
    "windows" -> "a Windows computer"
    else -> "a Linux computer"
}

private fun shortDate(at: Long): String = DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(at))
