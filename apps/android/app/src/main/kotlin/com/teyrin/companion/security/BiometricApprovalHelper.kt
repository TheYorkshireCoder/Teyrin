package com.teyrin.companion.security

import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.teyrin.companion.data.ApprovalItemDto

/**
 * Returns true when an approval decision requires local biometric or device-credential confirmation.
 */
fun requiresBiometricGate(requireBiometricPref: Boolean, decision: String): Boolean =
    requireBiometricPref && (decision == "allow_once" || decision == "allow_session")

object BiometricApprovalHelper {
    /**
     * Approvals unlock consequential actions on the owner's computer, so only
     * Class 3 (strong) biometrics or the device PIN/pattern/password count;
     * Class 2 (weak) face unlock does not. Android 9-10 cannot combine strong
     * biometrics with the device credential, so there it is strong only.
     */
    private val ALLOWED_AUTHENTICATORS: Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_STRONG
        }

    fun authenticateForApproval(
        activity: FragmentActivity,
        approval: ApprovalItemDto,
        onSuccess: () -> Unit,
        onFailure: (String) -> Unit,
        allowDemoFallbackWhenUnavailable: Boolean = false,
    ) {
        val manager = BiometricManager.from(activity)
        when (manager.canAuthenticate(ALLOWED_AUTHENTICATORS)) {
            BiometricManager.BIOMETRIC_SUCCESS -> {
                val builder = BiometricPrompt.PromptInfo.Builder()
                    .setTitle("Approve Teyrin action")
                    .setSubtitle("${approval.title} (${approval.toolName})")
                    .setAllowedAuthenticators(ALLOWED_AUTHENTICATORS)
                // Without the device credential the prompt needs a cancel button.
                if ((ALLOWED_AUTHENTICATORS and
                        BiometricManager.Authenticators.DEVICE_CREDENTIAL) == 0
                ) {
                    builder.setNegativeButtonText("Cancel")
                }
                val promptInfo = builder.build()
                val prompt = BiometricPrompt(
                    activity,
                    ContextCompat.getMainExecutor(activity),
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                            onSuccess()
                        }

                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                            if (errorCode != BiometricPrompt.ERROR_USER_CANCELED &&
                                errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON
                            ) {
                                onFailure(errString.toString())
                            }
                        }
                    },
                )
                prompt.authenticate(promptInfo)
            }
            else -> {
                if (allowDemoFallbackWhenUnavailable) {
                    onSuccess()
                } else {
                    onFailure(
                        "Set a screen lock or a fingerprint on this device (approvals need strong biometrics or your device PIN), or turn off biometric confirmation in Settings.",
                    )
                }
            }
        }
    }
}
