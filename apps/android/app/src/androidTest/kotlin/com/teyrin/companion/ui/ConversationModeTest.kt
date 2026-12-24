package com.teyrin.companion.ui

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.ui.theme.TeyrinTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConversationModeTest {
    @get:Rule val compose = createComposeRule()

    @Test fun planModeCanBeSelected() {
        var selected = "auto"
        compose.setContent {
            TeyrinTheme {
                ConversationScreen(
                    state = CompanionUiState(isDemoMode = true),
                    onBack = {}, onSend = {}, onStop = {}, onSelectModel = {},
                    onSelectChatMode = { selected = it },
                    onAddAttachment = {}, onRemoveAttachment = {}, onDecideApproval = { _, _, _ -> },
                    onDownloadArtifact = { Result.failure(IllegalStateException("unused")) },
                    onReportReply = { _, _, _ -> Result.success(Unit) },
                    onVoiceInputClick = {},
                )
            }
        }
        compose.onNodeWithContentDescription("Chat options").performClick()
        compose.onNodeWithText("Mode").performClick()
        compose.onNodeWithText("Plan").performClick()
        compose.runOnIdle { assertEquals("plan", selected) }
    }

    @Test fun normalDraftSurvivesStateRestoration() {
        val restoration = StateRestorationTester(compose)
        restoration.setContent {
            TeyrinTheme {
                ConversationScreen(
                    state = CompanionUiState(isDemoMode = true),
                    onBack = {}, onSend = {}, onStop = {}, onSelectModel = {}, onSelectChatMode = {},
                    onAddAttachment = {}, onRemoveAttachment = {}, onDecideApproval = { _, _, _ -> },
                    onDownloadArtifact = { Result.failure(IllegalStateException("unused")) },
                    onReportReply = { _, _, _ -> Result.success(Unit) },
                    onVoiceInputClick = {},
                )
            }
        }
        compose.onNode(hasSetTextAction()).performTextInput("Draft for later")
        restoration.emulateSavedInstanceStateRestore()
        compose.onNode(hasSetTextAction()).assertTextEquals("Draft for later")
    }

    @Test fun incognitoDraftIsNotSavedForRestoration() {
        val restoration = StateRestorationTester(compose)
        restoration.setContent {
            TeyrinTheme {
                ConversationScreen(
                    state = CompanionUiState(isDemoMode = true, isIncognito = true),
                    onBack = {}, onSend = {}, onStop = {}, onSelectModel = {}, onSelectChatMode = {},
                    onAddAttachment = {}, onRemoveAttachment = {}, onDecideApproval = { _, _, _ -> },
                    onDownloadArtifact = { Result.failure(IllegalStateException("unused")) },
                    onReportReply = { _, _, _ -> Result.success(Unit) },
                    onVoiceInputClick = {},
                )
            }
        }
        compose.onNode(hasSetTextAction()).performTextInput("Private draft")
        restoration.emulateSavedInstanceStateRestore()
        compose.onNode(hasSetTextAction()).assertTextEquals("")
    }
}
