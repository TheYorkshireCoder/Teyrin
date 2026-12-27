package com.teyrin.companion.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.teyrin.companion.data.AutomationDto
import com.teyrin.companion.data.BuildDestinationDto
import com.teyrin.companion.data.BuildProfileSummaryDto
import com.teyrin.companion.data.BuildReleaseResponseDto
import com.teyrin.companion.data.BuildWorkspaceDto
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.ReleaseRunDto
import com.teyrin.companion.ui.theme.TeyrinTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AutomationsAndReleaseScreenTest {
    @get:Rule val compose = createComposeRule()

    private fun show(
        state: CompanionUiState,
        onSetAutomationEnabled: (String, Boolean) -> Unit = { _, _ -> },
        onInspectDiff: (String) -> Unit = {},
        onSetShowBuilds: (Boolean) -> Unit = {},
    ) = compose.setContent {
        TeyrinTheme {
            AutomationsScreen(
                state = state,
                showBuilds = false,
                onSetShowBuilds = onSetShowBuilds,
                onRefresh = {},
                onStopActiveRun = {},
                onDecideApproval = { _, _, _ -> },
                onRunBriefingNow = {},
                onSetAutomationEnabled = onSetAutomationEnabled,
                onApproveProactive = {},
                onSnoozeProactive = {},
                onDismissProactive = {},
                onStepAction = { _, _, _ -> },
                onInspectDiff = onInspectDiff,
                onDismissDiff = {},
                onMergeGoal = { _, _ -> },
                onOpenConversation = {},
                onStartObjective = { _, _, _, _, _, _, _ -> },
                onDismissFeedback = {},
                onRefreshBuildRelease = {},
                onPlanBuild = { _, _, _, _, _ -> },
                onStartBuild = { _, _ -> },
                onClearBuildPlan = {},
                onCancelOperation = {},
                onPrepareRelease = { _, _ -> },
                onReleaseAction = { _, _, _ -> },
                onDismissReleaseApproval = {},
                onDownloadBuildArtifact = { Result.failure(IllegalStateException("unused")) },
            )
        }
    }

    @Test fun automationsPageSaysHowToStartWhenNothingIsScheduled() {
        show(CompanionUiState(connectionState = ConnectionState.CONNECTED))
        compose.onNodeWithText("Nothing scheduled yet").assertIsDisplayed()
    }

    @Test fun anAutomationCanBeSwitchedOffFromThePhone() {
        val changes = mutableListOf<Pair<String, Boolean>>()
        show(
            CompanionUiState(
                connectionState = ConnectionState.CONNECTED,
                automations = listOf(AutomationDto("s1", "Morning brief", timing = "Weekdays at 08:00")),
            ),
            onSetAutomationEnabled = { id, on -> changes.add(id to on) },
        )
        compose.onNodeWithText("Weekdays at 08:00").assertIsDisplayed()
        compose.onNodeWithContentDescription("Morning brief is on").performClick()
        compose.runOnIdle { assertEquals(listOf("s1" to false), changes) }
    }

    @Test fun buildsAndReleasesOpenFromTheirOwnRow() {
        var opened = false
        show(
            CompanionUiState(connectionState = ConnectionState.CONNECTED, supportsBuildRelease = true),
            onSetShowBuilds = { opened = it },
        )
        compose.onNodeWithText("Builds and releases").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(true, opened) }
    }

    @Test fun buildReleaseContentPlansBuildAndInvokesReleaseRunActions() {
        var plannedArgs: List<String?>? = null
        val prepared = mutableListOf<Pair<String, String>>()
        val actions = mutableListOf<Triple<String, String, String?>>()

        val snapshot = BuildReleaseResponseDto(
            workspaces = listOf(
                BuildWorkspaceDto(id = "ws-1", name = "Teyrin", hostCapable = true),
            ),
            profiles = listOf(
                BuildProfileSummaryDto(
                    profileId = "prof-1",
                    projectId = "proj-1",
                    projectName = "Teyrin Mobile",
                    platforms = listOf("android"),
                ),
            ),
            destinations = listOf(
                BuildDestinationDto(
                    id = "dest-play",
                    profileId = "prof-1",
                    platform = "android",
                    label = "Google Play",
                    defaultTrack = "internal",
                ),
            ),
            runs = listOf(
                ReleaseRunDto(
                    runId = "run-verified",
                    version = "1.2.0",
                    buildNumber = "12",
                    destinationId = "Google Play",
                    track = "internal",
                    stage = "verified",
                    statusText = "Checksum verified locally.",
                ),
                ReleaseRunDto(
                    runId = "run-ready",
                    version = "1.2.1",
                    buildNumber = "13",
                    destinationId = "Google Play",
                    track = "internal",
                    stage = "ready_for_submission",
                    statusText = "Uploaded and ready to submit.",
                ),
            ),
        )

        compose.setContent {
            TeyrinTheme {
                BuildReleaseContent(
                    state = CompanionUiState(
                        supportsBuildRelease = true,
                        buildRelease = snapshot,
                    ),
                    onRefresh = {},
                    onPlanBuild = { ws, prof, plat, kind, ver ->
                        plannedArgs = listOf(ws, prof, plat, kind, ver)
                    },
                    onStartBuild = { _, _ -> },
                    onClearBuildPlan = {},
                    onCancelOperation = {},
                    onPrepareRelease = { runId, purpose ->
                        prepared.add(runId to purpose)
                    },
                    onReleaseAction = { runId, action, digest ->
                        actions.add(Triple(runId, action, digest))
                    },
                    onDismissApproval = {},
                    onDownloadArtifact = { Result.failure(IllegalStateException("unused")) },
                )
            }
        }

        compose.onNodeWithText("Plan build").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(listOf("ws-1", "prof-1", "android", "release", null), plannedArgs)
        }

        compose.onNodeWithText("Prepare upload").performScrollTo().performClick()
        compose.onNodeWithText("Prepare submission").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(
                listOf("run-verified" to "upload", "run-ready" to "publish"),
                prepared,
            )
        }
    }
}
