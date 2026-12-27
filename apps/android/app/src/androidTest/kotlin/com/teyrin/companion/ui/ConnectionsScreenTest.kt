package com.teyrin.companion.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionItemDto
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.ui.theme.TeyrinTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConnectionsScreenTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun tappingConnectionOpensDetailSheetAndTriggersComputerSetup() {
        var openedId: String? = null
        var openedName: String? = null
        val state = CompanionUiState(
            connectionState = ConnectionState.CONNECTED,
            hostName = "Hedley Mac",
            connections = listOf(
                ConnectionItemDto(
                    id = "microsoft",
                    name = "Microsoft 365",
                    description = "Outlook, OneDrive & SharePoint",
                    category = "mail_calendar",
                    kind = "builtin",
                    logoKey = "microsoft",
                    connected = false,
                    setupNote = "Sign in with a Microsoft work or school account.",
                ),
            ),
        )

        compose.setContent {
            TeyrinTheme {
                ConnectionsScreen(
                    state = state,
                    onBack = {},
                    onRefresh = {},
                    onToggleConnection = { _, _ -> },
                    onTestConnection = {},
                    onRemoveConnection = {},
                    onOpenConnectionOnComputer = { id, name ->
                        openedId = id
                        openedName = name
                    },
                )
            }
        }

        compose.onNodeWithText("Microsoft 365").performClick()
        compose.onNodeWithText("Open setup on Hedley Mac").assertIsDisplayed().performClick()
        assertEquals("microsoft", openedId)
        assertEquals("Microsoft 365", openedName)
    }
}
