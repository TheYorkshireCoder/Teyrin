package com.teyrin.companion

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.speech.RecognizerIntent
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.PasskeySignIn
import com.teyrin.companion.data.readAttachmentFromUri
import com.teyrin.companion.intents.parseActivityIntent
import com.teyrin.companion.security.BiometricApprovalHelper
import com.teyrin.companion.security.requiresBiometricGate
import kotlinx.coroutines.launch

class MainActivity : FragmentActivity() {
    private val viewModel: MainViewModel by viewModels()
    private var voiceCallback: ((String) -> Unit)? = null
    private var biometricFeedback by mutableStateOf<String?>(null)
    private var requestedNotificationPermission = false

    private val speechLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val matches = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
        val spoken = matches?.firstOrNull()?.trim()
        if (!spoken.isNullOrEmpty()) {
            voiceCallback?.invoke(spoken)
        }
        voiceCallback = null
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) (application as TeyrinApplication).syncBackgroundConnection()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        consumeIncomingIntent(intent)
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) { viewModel.keepInStep() }
        }

        setContent {
            val state by viewModel.uiState.collectAsStateWithLifecycle()

            LaunchedEffect(state.connectionState) {
                if (!requestedNotificationPermission &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    (state.connectionState == ConnectionState.CONNECTED ||
                        state.connectionState == ConnectionState.CONNECTING)
                ) {
                    requestedNotificationPermission = true
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.POST_NOTIFICATIONS,
                    ) == PackageManager.PERMISSION_GRANTED
                    if (!granted) {
                        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                }
            }

            TeyrinApp(
                viewModel = viewModel,
                onVoiceInputClick = { callback -> launchVoiceInput(callback) },
                onRequestApprovalDecision = { approval, decision ->
                    handleApprovalDecision(
                        approval = approval,
                        decision = decision,
                        requireBiometric = state.preferences.requireBiometricForApprovals,
                        isDemoMode = state.isDemoMode,
                    )
                },
                biometricFeedback = biometricFeedback,
                onDismissBiometricFeedback = { biometricFeedback = null },
            )
        }
    }

    override fun onResume() {
        super.onResume()
        viewModel.refreshSummaryOnly()
        viewModel.refreshModels()
        viewModel.refreshProactiveInbox()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIncomingIntent(intent)
    }

    private fun consumeIncomingIntent(incoming: Intent?) {
        PasskeySignIn.readReturn(incoming?.dataString)?.let { (code, state) ->
            // Used once, and not again when the screen turns.
            intent = Intent(this, MainActivity::class.java)
            viewModel.finishPasskey(code, state)
            return
        }
        val parsed = parseActivityIntent(incoming) ?: return
        viewModel.handleLaunchIntent(parsed)
        if (parsed.sharedUris.isNotEmpty()) {
            lifecycleScope.launch {
                parsed.sharedUris.forEach { uri ->
                    readAttachmentFromUri(this@MainActivity, uri, compressIfImage = true)
                        .onSuccess { attachment -> viewModel.addPendingAttachment(attachment) }
                }
            }
        }
    }

    private fun launchVoiceInput(callback: (String) -> Unit) {
        voiceCallback = callback
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(
                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
            )
            putExtra(RecognizerIntent.EXTRA_PROMPT, "Speak to Teyrin")
        }
        runCatching { speechLauncher.launch(intent) }
    }

    private fun handleApprovalDecision(
        approval: ApprovalItemDto,
        decision: String,
        requireBiometric: Boolean,
        isDemoMode: Boolean,
    ) {
        if (!requiresBiometricGate(requireBiometric, decision)) {
            viewModel.decideApproval(approval.approvalId, decision, approval.payloadDigest)
            return
        }
        BiometricApprovalHelper.authenticateForApproval(
            activity = this,
            approval = approval,
            onSuccess = {
                biometricFeedback = null
                viewModel.decideApproval(approval.approvalId, decision, approval.payloadDigest)
            },
            onFailure = { message ->
                biometricFeedback = message
            },
            allowDemoFallbackWhenUnavailable = isDemoMode,
        )
    }
}
