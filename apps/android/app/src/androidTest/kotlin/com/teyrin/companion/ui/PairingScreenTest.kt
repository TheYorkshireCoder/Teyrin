package com.teyrin.companion.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.ui.theme.TeyrinTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PairingScreenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun demoModeCanBeSelectedWithoutPairing() {
        var demoSelections = 0
        compose.setContent {
            TeyrinTheme {
                PairingScreen(
                    state = CompanionUiState(),
                    onPairWithUri = { _, _ -> error("Unexpected pairing") },
                    onPairManual = { _, _, _ -> error("Unexpected pairing") },
                    onStartDemoMode = { demoSelections += 1 },
                )
            }
        }
        compose.onNodeWithText("Try demo mode").performScrollTo().assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals(1, demoSelections) }
    }
}
