package com.teyrin.companion.data

import com.teyrin.companion.AutoSubscriptionSyncAndLocationTest.BaseStubApi
import com.teyrin.companion.AutoSubscriptionSyncAndLocationTest.NoOpSocket
import com.teyrin.companion.AutoSubscriptionSyncAndLocationTest.TestCacheStore
import com.teyrin.companion.AutoSubscriptionSyncAndLocationTest.TestCredentialStore
import com.teyrin.companion.ui.organizeProjectsHierarchy
import java.io.File
import java.util.Base64
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ProjectCopiesTest {
    private val early = "2026-12-30T10:00:00Z"
    private val late = "2026-12-31T10:00:00Z"

    private fun project(id: String, name: String, parent: String? = null, chats: Int = 0) =
        ProjectSummaryDto(id = id, name = name, updatedAt = early, conversationCount = chats, parentProjectId = parent)

    private val onComputer = listOf(
        project("project_dev", "Development"),
        project("project_teyrin", "Teyrin", parent = "project_dev", chats = 1),
        project("project_meadow", "Meadow"),
        project("project_unit", "C012 Unit K, Riverside", parent = "project_meadow"),
    )

    /** What a computer puts in the cloud for a project. */
    private fun record(
        name: String,
        parent: String? = null,
        saysPlace: Boolean = true,
        formerNames: List<String> = emptyList(),
        instructions: String = "",
        revision: Int = 1,
        updatedAt: String = early,
    ) = SyncPlaintextRecordDto(
        id = cloudProjectId(name),
        kind = "project",
        revision = revision,
        updatedAt = updatedAt,
        payload = buildJsonObject {
            put("archived", false)
            if (formerNames.isNotEmpty()) put("formerIds", buildJsonArray { formerNames.forEach { add(cloudProjectId(it)) } })
            put("instructions", instructions)
            put("name", name)
            if (saysPlace) put("parentProjectId", parent?.let { JsonPrimitive(cloudProjectId(it)) } ?: JsonNull)
        },
    )

    private fun chat(id: String, projectName: String, revision: Int = 1) = SyncPlaintextRecordDto(
        id = id,
        kind = "conversation_delta",
        revision = revision,
        updatedAt = late,
        payload = buildJsonObject {
            put("title", "Chat $id")
            put("projectId", cloudProjectId(projectName))
            put(
                "messages",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("id", "m_$id")
                            put("role", "user")
                            put("content", "Hello")
                            put("createdAt", late)
                        },
                    )
                },
            )
        },
    )

    private class FakeCloud : CloudSyncNetworkApi {
        val waiting = mutableListOf<SyncPlaintextRecordDto>()
        val pushed = mutableListOf<SyncPlaintextRecordDto>()
        var pulls = 0
        private var cursor = 0L

        override suspend fun hasNews(
            baseUrl: String,
            licenceToken: String,
            deviceName: String,
            keys: DerivedSyncKeys,
            sinceCursor: Long,
        ): Boolean = waiting.isNotEmpty()

        override suspend fun pull(
            baseUrl: String,
            licenceToken: String,
            deviceName: String,
            keys: DerivedSyncKeys,
            sinceCursor: Long,
        ): SyncPullResult {
            pulls += 1
            val records = waiting.toList()
            waiting.clear()
            cursor += records.size
            return SyncPullResult(nextCursor = cursor, records = records)
        }

        override suspend fun push(
            baseUrl: String,
            licenceToken: String,
            deviceName: String,
            keys: DerivedSyncKeys,
            records: List<SyncPlaintextRecordDto>,
        ): SyncPushResult {
            pushed += records
            return SyncPushResult(accepted = records.size, cursor = cursor, skippedIds = emptyList())
        }
    }

    private class FakeModel : DirectAiGateway {
        val instructions = mutableListOf<String>()

        /** Runs while the reply is still being written. */
        var duringReply: suspend () -> Unit = {}
        override suspend fun requestFreePass(billingUrl: String, deviceId: String): String = error("not used")
        override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String = error("not used")
        override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
        override suspend fun streamReply(
            providerId: String,
            modelId: String,
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            billingUrl: String,
            authToken: String,
            onCallCreated: (Call) -> Unit,
            onDelta: (String) -> Unit,
        ): String {
            instructions += systemPrompt.orEmpty()
            duringReply()
            return "Done."
        }
    }

    private val cloud = FakeCloud()
    private val model = FakeModel()

    private fun phone(scope: TestScope, linked: Boolean, preferCloudChat: Boolean = false): CompanionRepository {
        val madeUpPlan = Base64.getUrlEncoder().withoutPadding().encodeToString(
            """{"plan":"professional","paidThrough":1999999999000,"expiresAt":1999999999000,"subscriptionId":"sub_1","deviceId":"phone"}"""
                .toByteArray(),
        ).let { "teyrin1.$it.sig" }
        return CompanionRepository(
            scope = scope,
            credentialStore = TestCredentialStore(
                creds = CompanionCredentials(
                    serverUrl = "https://mac.example.ts.net",
                    accessToken = "tok",
                    deviceId = "phone",
                    hostName = "Mac",
                ).takeIf { linked },
                cloudAccount = CloudAccountVaultV1(
                    licenceToken = madeUpPlan,
                    planId = "professional",
                    planName = "Plus",
                    preferCloudChat = preferCloudChat,
                    recoveryKey = CloudSyncCrypto.generateRecoveryKey(),
                    syncEnabled = true,
                ),
            ),
            cacheStore = TestCacheStore(),
            api = object : BaseStubApi() {
                override suspend fun bootstrap(creds: CompanionCredentials) = BootstrapResponseDto(
                    hostName = "Mac",
                    protocolVersion = "2026-12-05.2",
                    activeProjectId = "project_teyrin",
                    projects = onComputer,
                    conversations = listOf(
                        ConversationSummaryDto(id = "shared", title = "Chat shared", updatedAt = early, projectId = "project_teyrin"),
                    ),
                )
            },
            socket = NoOpSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = model,
            cloudSyncApi = cloud,
        )
    }

    private fun CompanionRepository.tree(): List<String> =
        organizeProjectsHierarchy(uiState.value.projects).map { item ->
            item.parentName?.let { "$it > ${item.project.name}" } ?: item.project.name
        }

    @Test
    fun `the phone works out the same cloud id as the computer`() {
        // From canonicalSyncProjectKey in the desktop app.
        assertEquals("syncproj_875b9380866e9d56", cloudProjectId("Development"))
        assertEquals("syncproj_441e188854896576", cloudProjectId("  C012  Unit K,\u00a0Riverside "))
        assertEquals("syncproj_7112a8fbdb695f9d", cloudProjectId("ÉCOLE Zürich"))
    }

    @Test
    fun `a linked phone lists each project once, inside its parent, with its chats`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        // An older computer that does not say where projects sit.
        cloud.waiting += onComputer.map { record(it.name, saysPlace = false) }
        cloud.waiting += record("Holiday", saysPlace = false)
        cloud.waiting += listOf(chat("shared", "Teyrin"), chat("from_cloud", "Teyrin"))
        val repo = phone(scope, linked = true)

        repo.start()
        scope.advanceUntilIdle()
        repo.syncCloudVaultNow(silent = true)
        scope.advanceUntilIdle()

        assertEquals(
            listOf(
                "Development",
                "Development > Teyrin",
                "Meadow",
                "Meadow > C012 Unit K, Riverside",
                "Holiday",
            ),
            repo.tree(),
        )
        val state = repo.uiState.value
        assertEquals("project_teyrin", state.activeProjectId)
        assertEquals(
            mapOf("shared" to "project_teyrin", "from_cloud" to "project_teyrin"),
            state.conversations.associate { it.id to it.projectId },
        )
        // The computer's own projects are changed on the computer, as before.
        assertTrue(onComputer.none { editableProjectFor(it, state.standaloneProjects) != null })
    }

    @Test
    fun `without the computer the cloud alone gives the same tree, and follows moves and new names`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        cloud.waiting += listOf(
            // A project can arrive before the one it sits inside.
            record("Unit K", parent = "Meadow"),
            record("Meadow"),
            record("Development"),
            record("Teyrin", parent = "Development"),
            chat("plans", "Unit K"),
        )
        val repo = phone(scope, linked = false)
        repo.start()
        scope.advanceUntilIdle()
        repo.syncCloudVaultNow(silent = true)
        scope.advanceUntilIdle()
        assertEquals(listOf("Meadow", "Meadow > Unit K", "Development", "Development > Teyrin"), repo.tree())
        repo.selectProject(cloudProjectId("Unit K"))

        cloud.pushed.clear()
        cloud.waiting += listOf(
            record("C012 Unit K", parent = "Meadow", formerNames = listOf("Unit K"), updatedAt = late),
            record("Teyrin", revision = 2, updatedAt = late),
        )
        repo.syncCloudVaultNow(silent = true)
        scope.advanceUntilIdle()

        assertEquals(setOf("Meadow", "Meadow > C012 Unit K", "Development", "Teyrin"), repo.tree().toSet())
        assertEquals(4, repo.tree().size)
        val state = repo.uiState.value
        assertEquals(cloudProjectId("C012 Unit K"), state.activeProjectId)
        assertEquals(cloudProjectId("C012 Unit K"), state.conversations.single().projectId)
        assertEquals(0, cloud.pushed.count { it.kind == "project" })
    }

    @Test
    fun `a cloud chat in a project of the computer keeps its instructions and the shared id`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        cloud.waiting += record("Teyrin", parent = "Development", instructions = "Answer in rhyme.")
        val repo = phone(scope, linked = true, preferCloudChat = true)
        repo.start()
        scope.advanceUntilIdle()
        repo.syncCloudVaultNow(silent = true)
        scope.advanceUntilIdle()
        assertEquals("project_teyrin", repo.uiState.value.activeProjectId)

        repo.sendMessage("Name three rivers")
        scope.advanceUntilIdle()

        assertTrue(model.instructions.last().contains("Answer in rhyme."))
        val sent = cloud.pushed.last { it.kind == "conversation_delta" }
        assertEquals(cloudProjectId("Teyrin"), sent.payload["projectId"]?.jsonPrimitive?.contentOrNull)
        val shown = repo.uiState.value.conversations.first { it.id == sent.id }
        assertEquals("project_teyrin", shown.projectId)
    }

    @Test
    fun `changes made elsewhere arrive by themselves, and only then is anything fetched`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        cloud.waiting += listOf(record("Roof"), record("Kitchen"), chat("quote", "Roof"))
        val repo = phone(scope, linked = false)
        assertTrue(repo.catchUpWithCloud(everything = true))
        scope.advanceUntilIdle()
        val pulls = cloud.pulls
        fun place() = repo.uiState.value.conversations.single { it.id == "quote" }.projectId
        assertEquals(cloudProjectId("Roof"), place())

        assertTrue(repo.catchUpWithCloud(everything = false))
        scope.advanceUntilIdle()
        assertEquals(pulls, cloud.pulls)

        cloud.waiting += chat("quote", "Kitchen", revision = 2)
        assertTrue(repo.catchUpWithCloud(everything = false))
        scope.advanceUntilIdle()
        assertEquals(pulls + 1, cloud.pulls)
        assertEquals(cloudProjectId("Kitchen"), place())
    }

    @Test
    fun `a chat being answered is left alone until the reply is done`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val repo = phone(scope, linked = false)
        repo.start()
        scope.advanceUntilIdle()
        var askedDuringReply: Boolean? = null
        model.duringReply = { askedDuringReply = repo.catchUpWithCloud(everything = true) }

        repo.sendMessage("Name three rivers")
        scope.advanceUntilIdle()

        assertEquals(false, askedDuringReply)
        assertTrue(repo.catchUpWithCloud(everything = true))
    }

    @Test
    fun `a project made on the phone stays one row, and only its instructions are changed here`() {
        val made = StandaloneProjectV1("proj_local_1", "House move", "Use lists.", updatedAt = early)
        val phoneCopy = project("proj_local_1", "House move")
        val cloudCopy = project(cloudProjectId("House move"), "house  move", parent = cloudProjectId("Home"))
        val home = project(cloudProjectId("Home"), "Home")

        // On its own, the phone has two copies to join.
        val alone = joinProjectCopies(emptyList(), listOf(phoneCopy, cloudCopy, home))
        assertEquals(listOf("proj_local_1", cloudProjectId("Home")), alone.projects.map { it.id })
        assertEquals(cloudProjectId("Home"), alone.projects.first().parentProjectId)
        assertEquals("proj_local_1", alone.shownId(cloudCopy.id))

        // Linked, the computer's row stands for both.
        val linked = joinProjectCopies(listOf(project("project_house", "House move")), listOf(phoneCopy, cloudCopy))
        val row = linked.projects.single()
        assertEquals("project_house", row.id)
        assertEquals("project_house", linked.shownId("proj_local_1"))
        assertEquals(made, editableProjectFor(row, listOf(made)))
        assertNull(linked.shownId(null))
    }

    @Test
    fun `no project goes missing when the places do not add up`() {
        val loop = listOf(project("a", "A", parent = "b"), project("b", "B", parent = "a"))
        assertEquals(2, organizeProjectsHierarchy(loop).size)
        val deep = listOf(project("a", "A"), project("b", "B", parent = "a"), project("c", "C", parent = "b"))
        assertEquals(setOf("a", "b", "c"), organizeProjectsHierarchy(deep).map { it.project.id }.toSet())
    }
}
