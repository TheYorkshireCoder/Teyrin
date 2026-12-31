package com.teyrin.companion.ui

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.CallEnd
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.MobileVoiceController
import com.teyrin.companion.data.VoiceSessionState

@Composable
fun VoiceConversationSheet(
    state: CompanionUiState,
    isCloudVoiceEligible: () -> Boolean,
    onSynthesizeCloudVoice: suspend (String, String, String) -> ByteArray,
    onSendVoicePrompt: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()

    var awaitingReplyAfterMsgId by remember { mutableStateOf<String?>(null) }
    var sawActiveRunSinceSubmit by remember { mutableStateOf(false) }
    var hasMicPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }

    // The controller outlives many replies, so it must see the chat as it is now.
    val currentState by rememberUpdatedState(state)
    val currentSend by rememberUpdatedState(onSendVoicePrompt)
    val controller = remember(context) {
        MobileVoiceController.createAndroid(
            context = context,
            scope = scope,
            onUserUtterance = { spoken ->
                awaitingReplyAfterMsgId = currentState.activeMessages.lastOrNull { it.role == "assistant" }?.id
                sawActiveRunSinceSubmit = false
                currentSend(spoken)
            },
            cloudSpeechEligibleProvider = isCloudVoiceEligible,
            cloudSpeechSynthesizer = { text, voice, format ->
                onSynthesizeCloudVoice(text, voice, format)
            },
        )
    }
    val voiceState by controller.state.collectAsStateWithLifecycle()

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasMicPermission = granted
        if (granted) {
            controller.startSession()
        }
    }

    DisposableEffect(lifecycleOwner, controller) {
        val lifecycle = lifecycleOwner.lifecycle
        lifecycle.addObserver(controller)
        onDispose {
            lifecycle.removeObserver(controller)
            controller.teardown()
        }
    }

    LaunchedEffect(hasMicPermission) {
        if (hasMicPermission) {
            controller.startSession()
        } else {
            permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    LaunchedEffect(state.activeRunId, voiceState.sessionState) {
        if (voiceState.sessionState == VoiceSessionState.THINKING && state.activeRunId != null) {
            sawActiveRunSinceSubmit = true
        }
    }

    LaunchedEffect(state.activeRunId, state.activeMessages, voiceState.sessionState) {
        if (voiceState.sessionState != VoiceSessionState.THINKING) return@LaunchedEffect
        val latestAssistant = state.activeMessages.lastOrNull { it.role == "assistant" }
        val isNewFinishedReply = state.activeRunId == null &&
            latestAssistant != null &&
            latestAssistant.content.isNotBlank() &&
            latestAssistant.id != awaitingReplyAfterMsgId &&
            (sawActiveRunSinceSubmit || !latestAssistant.id.startsWith("stream-"))
        if (isNewFinishedReply) {
            awaitingReplyAfterMsgId = latestAssistant.id
            sawActiveRunSinceSubmit = false
            controller.speakAssistantReply(latestAssistant.content)
        }
    }

    Dialog(
        onDismissRequest = {
            controller.endSession()
            onDismiss()
        },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        val scheme = MaterialTheme.colorScheme
        val infinite = rememberInfiniteTransition(label = "voice-orb")
        val breathScale by infinite.animateFloat(
            initialValue = 0.94f,
            targetValue = 1.08f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1200, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "breath",
        )
        val levelBoost by animateFloatAsState(
            targetValue = when (voiceState.sessionState) {
                VoiceSessionState.LISTENING -> 1f + voiceState.amplitudeLevel * 0.28f
                VoiceSessionState.SPEAKING -> breathScale
                VoiceSessionState.THINKING -> 0.98f + (breathScale - 1f) * 0.45f
                else -> 1f
            },
            label = "level-boost",
        )

        val orbColor = when (voiceState.sessionState) {
            VoiceSessionState.LISTENING -> scheme.primary
            VoiceSessionState.THINKING -> scheme.secondary
            VoiceSessionState.SPEAKING -> scheme.tertiary
            VoiceSessionState.ERROR -> scheme.error
            VoiceSessionState.IDLE -> scheme.surfaceVariant
        }

        val statusTitle = when {
            !hasMicPermission -> "Microphone permission needed"
            voiceState.isMuted -> "Microphone muted"
            voiceState.sessionState == VoiceSessionState.LISTENING -> "Listening…"
            voiceState.sessionState == VoiceSessionState.THINKING -> "Thinking…"
            voiceState.sessionState == VoiceSessionState.SPEAKING -> "Speaking…"
            voiceState.sessionState == VoiceSessionState.ERROR -> "Couldn't hear clearly"
            else -> "Tap orb to speak"
        }

        val subtitleHint = when {
            !hasMicPermission -> "Grant microphone access to talk hands-free with Teyrin."
            voiceState.sessionState == VoiceSessionState.SPEAKING -> "Tap anywhere on the orb to interrupt and speak"
            voiceState.sessionState == VoiceSessionState.LISTENING -> "Speak naturally — sends automatically when you pause"
            voiceState.sessionState == VoiceSessionState.THINKING -> "Preparing your reply…"
            voiceState.isMuted -> "Unmute below to resume listening"
            else -> "Tap the orb to start listening"
        }

        Surface(
            modifier = Modifier.fillMaxSize(),
            color = scheme.background,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .padding(horizontal = 24.dp, vertical = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column {
                        Text(
                            text = if (state.isIncognito) "Voice · Incognito" else "Voice conversation",
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        )
                        Text(
                            text = if (voiceState.usingCloudVoice && !state.isIncognito) {
                                "Natural voice"
                            } else {
                                "On-device voice"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = scheme.onSurfaceVariant,
                        )
                    }
                    CircleIconButton(
                        icon = Icons.Rounded.Close,
                        contentDescription = "End voice conversation",
                        onClick = {
                            controller.endSession()
                            onDismiss()
                        },
                    )
                }

                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(24.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier.size(210.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(196.dp)
                                .scale(levelBoost)
                                .clip(CircleShape)
                                .background(orbColor.copy(alpha = 0.16f)),
                        )
                        Box(
                            modifier = Modifier
                                .size(152.dp)
                                .scale(1f + (levelBoost - 1f) * 0.65f)
                                .clip(CircleShape)
                                .background(orbColor.copy(alpha = 0.30f)),
                        )
                        Box(
                            modifier = Modifier
                                .size(116.dp)
                                .clip(CircleShape)
                                .background(orbColor)
                                .clickable(role = Role.Button) {
                                    if (!hasMicPermission) {
                                        permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                    } else if (voiceState.sessionState == VoiceSessionState.SPEAKING) {
                                        controller.interruptAndListen()
                                    } else if (voiceState.sessionState == VoiceSessionState.IDLE ||
                                        voiceState.sessionState == VoiceSessionState.ERROR
                                    ) {
                                        controller.resumeListening()
                                    }
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = when (voiceState.sessionState) {
                                    VoiceSessionState.SPEAKING -> Icons.AutoMirrored.Rounded.VolumeUp
                                    VoiceSessionState.LISTENING -> Icons.Rounded.GraphicEq
                                    else -> if (voiceState.isMuted) Icons.Rounded.MicOff else Icons.Rounded.Mic
                                },
                                contentDescription = statusTitle,
                                tint = if (voiceState.sessionState == VoiceSessionState.IDLE) scheme.onSurface else scheme.onPrimary,
                                modifier = Modifier.size(44.dp),
                            )
                        }
                    }

                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = statusTitle,
                            style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.SemiBold),
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = voiceState.errorMessage ?: subtitleHint,
                            style = MaterialTheme.typography.bodyMedium,
                            color = if (voiceState.errorMessage != null) scheme.error else scheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                        )
                    }

                    // Live transcript / assistant caption pill
                    val captionText = when {
                        voiceState.partialTranscript.isNotBlank() -> voiceState.partialTranscript
                        voiceState.sessionState == VoiceSessionState.THINKING && voiceState.finalTranscript.isNotBlank() ->
                            "“${voiceState.finalTranscript}”"
                        voiceState.sessionState == VoiceSessionState.SPEAKING && voiceState.lastAssistantSnippet.isNotBlank() ->
                            voiceState.lastAssistantSnippet
                        else -> null
                    }
                    if (!captionText.isNullOrBlank()) {
                        Surface(
                            shape = RoundedCornerShape(18.dp),
                            color = scheme.surface,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(
                                text = captionText,
                                style = MaterialTheme.typography.bodyLarge,
                                color = scheme.onSurface,
                                maxLines = 4,
                                overflow = TextOverflow.Ellipsis,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.padding(horizontal = 18.dp, vertical = 14.dp),
                            )
                        }
                    } else {
                        Spacer(modifier = Modifier.height(48.dp))
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircleIconButton(
                        icon = if (voiceState.isMuted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                        contentDescription = if (voiceState.isMuted) "Unmute microphone" else "Mute microphone",
                        onClick = { controller.toggleMute() },
                        container = if (voiceState.isMuted) scheme.errorContainer else scheme.surfaceVariant,
                        tint = if (voiceState.isMuted) scheme.error else scheme.onSurface,
                        diameter = 56.dp,
                        iconSize = 26.dp,
                        modifier = Modifier.size(60.dp),
                    )
                    Button(
                        onClick = {
                            controller.endSession()
                            onDismiss()
                        },
                        shape = RoundedCornerShape(999.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = scheme.error,
                            contentColor = scheme.onError,
                        ),
                        modifier = Modifier.height(56.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.CallEnd,
                            contentDescription = null,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "End",
                            style = MaterialTheme.typography.labelLarge,
                            modifier = Modifier.padding(start = 8.dp, end = 6.dp),
                        )
                    }
                }
            }
        }
    }
}
