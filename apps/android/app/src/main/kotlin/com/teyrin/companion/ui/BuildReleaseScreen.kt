package com.teyrin.companion.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.BuildArtifactDto
import com.teyrin.companion.data.BuildPlanResponseDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ReleaseRunDto
import java.io.File
import java.util.Locale
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/*
 * Builds and releases on the phone.
 *
 * Monitoring, starting a build after seeing the exact plan, downloading the
 * checksummed artifact, preparing and approving an upload/submission, and
 * polling the store. Release-profile editing stays on the desktop because it
 * includes signing and destination configuration.
 */

private val BUILD_PLATFORMS = listOf("android", "ios", "macos", "windows", "linux", "web")
private val BUILD_KINDS = listOf("debug", "preview", "release", "production", "test")

@Composable
fun BuildReleaseContent(
    state: CompanionUiState,
    onRefresh: () -> Unit,
    onPlanBuild: (workspaceId: String, profileId: String, platform: String, kind: String, version: String?) -> Unit,
    onStartBuild: (destinationId: String?, track: String?) -> Unit,
    onClearBuildPlan: () -> Unit,
    onCancelOperation: (operationId: String) -> Unit,
    onPrepareRelease: (runId: String, purpose: String) -> Unit,
    onReleaseAction: (runId: String, action: String, digest: String?) -> Unit,
    onDismissApproval: () -> Unit,
    onDownloadArtifact: suspend (BuildArtifactDto) -> Result<File>,
    modifier: Modifier = Modifier,
) {
    val snapshot = state.buildRelease
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var workspaceId by remember { mutableStateOf("") }
    var profileId by remember { mutableStateOf("") }
    var platform by remember { mutableStateOf("android") }
    var kind by remember { mutableStateOf("release") }
    var version by remember { mutableStateOf("") }
    var destinationId by remember { mutableStateOf("") }
    var track by remember { mutableStateOf("") }
    var toast by remember { mutableStateOf<String?>(null) }
    var downloadJob by remember { mutableStateOf<Job?>(null) }

    LaunchedEffect(snapshot) {
        if (workspaceId.isBlank()) {
            workspaceId = snapshot?.workspaces?.firstOrNull { it.hostCapable }?.id.orEmpty()
        }
        if (profileId.isBlank()) {
            profileId = snapshot?.profiles?.firstOrNull()?.profileId.orEmpty()
        }
        if (destinationId.isBlank()) {
            destinationId = snapshot?.destinations?.firstOrNull()?.id.orEmpty()
        }
    }

    val profile = snapshot?.profiles?.firstOrNull { it.profileId == profileId }
    val destinations = snapshot?.destinations?.filter { it.profileId == profileId }.orEmpty()
    val busy = state.buildReleaseBusyKey

    Box(modifier = modifier.fillMaxSize()) {
        LazyColumn(
            contentPadding = PaddingValues(bottom = 96.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "builds_header") {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        "Building never uploads anything. Uploading and submitting each ask you first.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f).padding(horizontal = 6.dp),
                    )
                    IconButton(onClick = onRefresh) {
                        if (state.isBuildReleaseLoading) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        } else {
                            Icon(Icons.Outlined.Refresh, contentDescription = "Refresh builds")
                        }
                    }
                }
            }

            if (!state.supportsBuildRelease && !state.isDemoMode) {
                item(key = "builds_unsupported") {
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceVariant,
                        shape = MaterialTheme.shapes.medium,
                    ) {
                        Text(
                            "Update Teyrin on your computer to manage builds and releases from this phone.",
                            modifier = Modifier.padding(12.dp),
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }

            toast?.let { message ->
                item(key = "builds_toast") {
                    Surface(
                        color = MaterialTheme.colorScheme.primaryContainer,
                        shape = MaterialTheme.shapes.medium,
                    ) {
                        Row(
                            modifier = Modifier.padding(12.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(message, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                            TextButton(onClick = { toast = null }) { Text("Dismiss") }
                        }
                    }
                }
            }

            item(key = "builds_form") {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    GroupPanel {
                        BuildPicker(
                            label = "Project folder",
                            value = workspaceId,
                            options = snapshot?.workspaces.orEmpty().map {
                                it.id to "${it.name}${if (it.hostCapable) "" else " (sandbox only)"}"
                            },
                            onSelect = { workspaceId = it },
                        )
                        BuildPicker(
                            label = "Release profile",
                            value = profileId,
                            options = snapshot?.profiles.orEmpty().map {
                                it.profileId to it.projectName
                            },
                            onSelect = { profileId = it },
                        )
                        BuildPicker(
                            label = "Platform",
                            value = platform,
                            options = (profile?.platforms?.takeIf { it.isNotEmpty() } ?: BUILD_PLATFORMS).map { it to it },
                            onSelect = { platform = it },
                        )
                        BuildPicker(
                            label = "Build type",
                            value = kind,
                            options = BUILD_KINDS.map { it to it },
                            onSelect = { kind = it },
                        )
                    }
                    OutlinedTextField(
                        value = version,
                        onValueChange = { version = it },
                        label = { Text("Version (optional)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (destinations.isNotEmpty()) {
                        GroupPanel {
                            BuildPicker(
                                label = "Send it to",
                                value = destinationId,
                                options = listOf("" to "Build only") + destinations.map {
                                    it.id to "${it.label}${it.defaultTrack?.let { trackName -> " · $trackName" } ?: ""}"
                                },
                                onSelect = { id ->
                                    destinationId = id
                                    track = destinations.firstOrNull { it.id == id }?.defaultTrack.orEmpty()
                                },
                            )
                        }
                        if (track.isNotBlank()) {
                            OutlinedTextField(
                                value = track,
                                onValueChange = { track = it },
                                label = { Text("Track") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                    Button(
                        onClick = {
                            onPlanBuild(
                                workspaceId,
                                profileId,
                                platform,
                                kind,
                                version.takeIf { it.isNotBlank() },
                            )
                        },
                        enabled = workspaceId.isNotBlank() && profileId.isNotBlank() && busy == null,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        if (busy == "plan") {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        } else {
                            Text("Plan build")
                        }
                    }
                }
            }

            val activeOperations = snapshot?.operations.orEmpty().filter {
                it.status !in setOf("cancelled", "failed", "interrupted", "succeeded")
            }
            items(activeOperations, key = { "op-" + it.operationId }) { operation ->
                Surface(
                    shape = MaterialTheme.shapes.medium,
                    color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.35f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            "${operation.environment.replace('_', ' ')} · ${operation.version} (${operation.buildNumber})",
                            style = MaterialTheme.typography.titleSmall,
                        )
                        Text(
                            "${operation.status} · ${operation.stepLabel} (${operation.stepIndex}/${operation.stepCount})",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        LinearProgressIndicator(
                            progress = {
                                if (operation.stepCount <= 0) 0f
                                else (operation.stepIndex.toFloat() / operation.stepCount.toFloat()).coerceIn(0f, 1f)
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Text(operation.detail, style = MaterialTheme.typography.bodySmall)
                        operation.remoteBuildId?.let {
                            Text(
                                "EAS build id: $it",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        OutlinedButton(
                            onClick = { onCancelOperation(operation.operationId) },
                            enabled = busy == null,
                        ) { Text("Cancel build") }
                    }
                }
            }

            item(key = "builds_artifacts_header") {
                Text(
                    "Finished builds",
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            if (snapshot?.artifacts.isNullOrEmpty()) {
                item(key = "builds_no_artifacts") {
                    Text(
                        "No builds yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            } else {
                items(snapshot.artifacts, key = { it.artifactId }) { artifact ->
                    BuildArtifactCard(
                        artifact = artifact,
                        progressBytes = state.buildDownloadProgress[artifact.artifactId],
                        onDownload = {
                            downloadJob = scope.launch {
                                toast = "Downloading ${artifact.fileName}…"
                                onDownloadArtifact(artifact)
                                    .onSuccess { file ->
                                        toast = null
                                        openDownloadedFile(context, file, artifact.fileName.substringAfterLast('.', ""))
                                    }
                                    .onFailure { error ->
                                        toast = if (error is kotlinx.coroutines.CancellationException) {
                                            "Download cancelled."
                                        } else {
                                            error.message ?: "Could not download the build."
                                        }
                                    }
                                downloadJob = null
                            }
                        },
                        onCancel = {
                            downloadJob?.cancel()
                            downloadJob = null
                        },
                    )
                }
            }

            item(key = "builds_runs_header") {
                Text(
                    "Releases",
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
            if (snapshot?.runs.isNullOrEmpty()) {
                item(key = "builds_no_runs") {
                    Text(
                        "No releases yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            } else {
                items(snapshot.runs, key = { it.runId }) { run ->
                    ReleaseRunCard(
                        run = run,
                        busy = busy,
                        onPrepare = onPrepareRelease,
                        onAction = onReleaseAction,
                    )
                }
            }
        }
    }

    state.buildPlan?.let { plan ->
        BuildPlanDialog(
            plan = plan,
            busy = busy == "build",
            onDismiss = onClearBuildPlan,
            onStart = {
                onStartBuild(
                    destinationId.takeIf { it.isNotBlank() },
                    track.takeIf { it.isNotBlank() },
                )
            },
        )
    }

    state.releaseApproval?.let { approval ->
        AlertDialog(
            onDismissRequest = onDismissApproval,
            title = {
                Text(
                    if (state.releaseApprovalPurpose == "publish") {
                        "Approve submission"
                    } else {
                        "Approve upload"
                    },
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    approval.fields.forEach { field ->
                        Text(
                            "${field.label}: ${field.value}",
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    Text(
                        if (state.releaseApprovalPurpose == "publish") {
                            "This submits the exact release. It is not live until the store approves and publishes it."
                        } else {
                            "Uploading is not submitting for review and is not a production release."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        onReleaseAction(
                            approval.run.runId,
                            if (state.releaseApprovalPurpose == "publish") "publish" else "approve_upload",
                            approval.approvalDigest,
                        )
                    },
                    enabled = busy == null,
                ) {
                    Text(
                        if (state.releaseApprovalPurpose == "publish") {
                            "Approve submission"
                        } else {
                            "Approve upload"
                        },
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissApproval) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun BuildArtifactCard(
    artifact: BuildArtifactDto,
    progressBytes: Long?,
    onDownload: () -> Unit,
    onCancel: () -> Unit,
) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                "${artifact.projectName} ${artifact.version} (${artifact.buildNumber})",
                style = MaterialTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                "${artifact.platform} · ${artifact.buildKind} · ${formatBytes(artifact.sizeBytes)} · ${artifact.signingStatus}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                "commit ${artifact.commitSha.take(12)}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                "SHA-256 ${artifact.sha256}",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (progressBytes != null) {
                LinearProgressIndicator(
                    progress = {
                        if (artifact.sizeBytes <= 0) 0f
                        else (progressBytes.toFloat() / artifact.sizeBytes.toFloat()).coerceIn(0f, 1f)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "${formatBytes(progressBytes)} of ${formatBytes(artifact.sizeBytes)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedButton(onClick = onCancel, modifier = Modifier.fillMaxWidth()) {
                    Text("Cancel download")
                }
            } else {
                OutlinedButton(onClick = onDownload, modifier = Modifier.fillMaxWidth()) {
                    Icon(Icons.Outlined.Download, contentDescription = null, modifier = Modifier.size(16.dp))
                    Text("  Download ${artifact.fileName}", maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun ReleaseRunCard(
    run: ReleaseRunDto,
    busy: String?,
    onPrepare: (runId: String, purpose: String) -> Unit,
    onAction: (runId: String, action: String, digest: String?) -> Unit,
) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                "${run.version} (${run.buildNumber}) → ${run.destinationId}${run.track?.let { " · $it" } ?: ""}",
                style = MaterialTheme.typography.titleSmall,
            )
            Text(run.stage, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
            Text(
                run.statusText,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (run.stage == "verified") {
                    OutlinedButton(
                        onClick = { onPrepare(run.runId, "upload") },
                        enabled = busy == null,
                    ) { Text("Prepare upload") }
                }
                if (run.stage == "ready_for_submission") {
                    OutlinedButton(
                        onClick = { onPrepare(run.runId, "publish") },
                        enabled = busy == null,
                    ) { Text("Prepare submission") }
                }
                OutlinedButton(
                    onClick = { onAction(run.runId, "poll", null) },
                    enabled = busy == null,
                ) { Text("Check store") }
                OutlinedButton(
                    onClick = { onAction(run.runId, "cancel", null) },
                    enabled = busy == null,
                ) { Text("Cancel") }
            }
        }
    }
}

@Composable
private fun BuildPlanDialog(
    plan: BuildPlanResponseDto,
    busy: Boolean,
    onDismiss: () -> Unit,
    onStart: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Start this build?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    "${plan.platform} · ${plan.environment} · $${String.format(Locale.US, "%.2f", plan.estimatedCostUsdCents / 100.0)} estimated",
                    style = MaterialTheme.typography.bodySmall,
                )
                plan.commands.forEach { command ->
                    Text(command, style = MaterialTheme.typography.bodySmall)
                }
                plan.blockers.forEach { blocker ->
                    Text(
                        blocker,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        },
        confirmButton = {
            Button(onClick = onStart, enabled = !busy && plan.blockers.isEmpty()) {
                if (busy) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                } else {
                    Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(16.dp))
                    Text("  Start build")
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}

@Composable
private fun BuildPicker(
    label: String,
    value: String,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val selected = options.firstOrNull { it.first == value }?.second ?: value
    Box {
        GroupRow(
            title = label,
            value = selected.replaceFirstChar { it.uppercase() }.ifBlank { if (options.isEmpty()) "None" else "Choose" },
            enabled = options.isNotEmpty(),
            showChevron = true,
            onClick = { expanded = true },
        )
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            options.forEach { option ->
                DropdownMenuItem(
                    text = { Text(option.second) },
                    onClick = {
                        expanded = false
                        onSelect(option.first)
                    },
                )
            }
        }
    }
}

private fun formatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val units = listOf("KB", "MB", "GB")
    var value = bytes.toDouble() / 1024.0
    var unit = 0
    while (value >= 1024 && unit < units.lastIndex) {
        value /= 1024.0
        unit += 1
    }
    return String.format(Locale.US, if (value >= 100) "%.0f %s" else "%.1f %s", value, units[unit])
}
