package com.teyrin.companion.data

import java.io.File
import java.io.IOException
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class CompanionUnauthorizedException(
    message: String,
    val isExpired: Boolean = false,
) : IOException(message)

class CompanionHttpException(val statusCode: Int, message: String) : IOException(message)

private const val MAX_ARTIFACT_DOWNLOAD_BYTES = 50L * 1024 * 1024
private const val MAX_BUILD_ARTIFACT_BYTES = 8L * 1024 * 1024 * 1024

internal fun copyVerifiedArtifact(
    input: java.io.InputStream,
    output: java.io.OutputStream,
    expectedSha256: String,
    maxBytes: Long,
    onProgress: (Long) -> Unit = {},
) {
    require(maxBytes > 0)
    if (!expectedSha256.matches(Regex("[a-fA-F0-9]{64}"))) {
        throw IOException("Your computer could not prove the file is intact. Update Teyrin there and try again.")
    }
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(8192)
    var total = 0L
    while (true) {
        val read = input.read(buffer)
        if (read == -1) break
        if (read == 0) throw IOException("Artifact download did not make progress.")
        total += read
        if (total > maxBytes) throw IOException("Artifact exceeds the download size limit.")
        digest.update(buffer, 0, read)
        output.write(buffer, 0, read)
        onProgress(total)
    }
    val actual = digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
    if (!MessageDigest.isEqual(actual.toByteArray(Charsets.US_ASCII), expectedSha256.lowercase().toByteArray(Charsets.US_ASCII))) {
        throw IOException("Artifact checksum mismatch.")
    }
}

interface CompanionApi {
    suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto): PairResponseDto
    suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto
    suspend fun listModels(creds: CompanionCredentials): List<ModelOptionDto>
    suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto
    suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String): ConversationDetailDto
    suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean): ConversationDetailDto
    suspend fun archiveConversation(
        creds: CompanionCredentials,
        conversationId: String,
        archived: Boolean,
    ): ConversationDetailDto = throw UnsupportedOperationException("Archive is unavailable.")
    suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String)
    suspend fun listConnections(creds: CompanionCredentials): ConnectionsResponseDto = ConnectionsResponseDto()
    suspend fun toggleConnection(
        creds: CompanionCredentials,
        connectionId: String,
        enabled: Boolean,
    ): ConnectionsResponseDto = throw UnsupportedOperationException("Connections are unavailable.")
    /** Lets this phone use everything, or one connection, while the computer is off. */
    suspend fun shareConnections(
        creds: CompanionCredentials,
        enabled: Boolean,
        connectionId: String? = null,
    ): ConnectionsResponseDto = throw UnsupportedOperationException("Update Teyrin on your computer first.")
    suspend fun testConnection(
        creds: CompanionCredentials,
        connectionId: String,
    ): ConnectionsResponseDto = throw UnsupportedOperationException("Connections are unavailable.")
    suspend fun removeConnection(
        creds: CompanionCredentials,
        connectionId: String,
    ): ConnectionsResponseDto = throw UnsupportedOperationException("Connections are unavailable.")
    suspend fun openConnection(
        creds: CompanionCredentials,
        connectionId: String,
    ): ConnectionOpenResponseDto = throw UnsupportedOperationException("Opening connection setup is unavailable.")
    /** `automatic` when nobody pressed anything, so the computer must not ask. */
    suspend fun requestCloudSyncHandoff(
        creds: CompanionCredentials,
        automatic: Boolean = false,
    ): CloudSyncHandoffResponseDto = throw UnsupportedOperationException("Cloud Sync handoff is unavailable.")
    suspend fun startChat(creds: CompanionCredentials, request: ChatStartRequestDto): ChatStartResponseDto
    suspend fun cancelChat(creds: CompanionCredentials, runId: String)
    suspend fun steerChat(creds: CompanionCredentials, conversationId: String, runId: String, note: String) {
        throw UnsupportedOperationException("Chat steering is unavailable.")
    }
    suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String)
    suspend fun uploadAttachment(creds: CompanionCredentials, request: AttachmentUploadRequestDto): AttachmentUploadResponseDto
    suspend fun uploadEphemeralIncognitoAttachment(
        creds: CompanionCredentials,
        request: EphemeralIncognitoAttachmentRequestDto,
    ): EphemeralIncognitoAttachmentResponseDto
    suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File): File
    suspend fun selectProject(creds: CompanionCredentials, projectId: String): ProjectsResponseDto
    suspend fun listCodeWorkspaces(creds: CompanionCredentials): CodeWorkspacesResponseDto
    suspend fun selectCodeWorkspace(
        creds: CompanionCredentials,
        codeWorkspaceId: String?,
    ): SelectCodeWorkspaceResponseDto
    suspend fun getMissionControl(creds: CompanionCredentials): MissionControlResponseDto
    suspend fun performMissionControlStepAction(
        creds: CompanionCredentials,
        goalRunId: String,
        stepId: String,
        action: String,
    ): MissionControlStepActionResponseDto
    suspend fun getMissionControlDiff(
        creds: CompanionCredentials,
        goalRunId: String,
    ): MissionControlDiffResponseDto
    suspend fun mergeMissionControlGoal(
        creds: CompanionCredentials,
        goalRunId: String,
        expectedCommitSha: String,
    ): MissionControlMergeResponseDto
    suspend fun dismissMissionControlGoal(
        creds: CompanionCredentials,
        goalRunId: String,
    ): MissionControlDismissResponseDto =
        throw UnsupportedOperationException("Discard is unavailable.")
    suspend fun getChiefOfStaff(creds: CompanionCredentials): ChiefOfStaffResponseDto =
        ChiefOfStaffResponseDto()
    suspend fun runChiefOfStaffBrief(creds: CompanionCredentials): ChiefOfStaffResponseDto =
        throw UnsupportedOperationException("Daily brief is unavailable.")
    suspend fun approveChiefOfStaffProposal(
        creds: CompanionCredentials,
        proposalId: String,
    ): ChiefOfStaffApproveResponseDto =
        throw UnsupportedOperationException("Daily brief is unavailable.")
    suspend fun dismissChiefOfStaffProposal(
        creds: CompanionCredentials,
        proposalId: String,
    ): ChiefOfStaffResponseDto =
        throw UnsupportedOperationException("Daily brief is unavailable.")
    suspend fun getBuildRelease(creds: CompanionCredentials): BuildReleaseResponseDto
    suspend fun planBuild(creds: CompanionCredentials, request: BuildPlanRequestDto): BuildPlanResponseDto
    suspend fun startBuild(creds: CompanionCredentials, request: BuildStartRequestDto): BuildStartResponseDto
    suspend fun getBuildOperation(creds: CompanionCredentials, operationId: String): BuildOperationDto
    suspend fun cancelBuildOperation(creds: CompanionCredentials, operationId: String): BuildOperationDto
    suspend fun getReleaseApproval(
        creds: CompanionCredentials,
        runId: String,
        purpose: String,
    ): ReleaseApprovalDto
    suspend fun performReleaseAction(
        creds: CompanionCredentials,
        runId: String,
        request: ReleaseActionRequestDto,
    ): ReleaseRunDto
    suspend fun downloadBuildArtifact(
        creds: CompanionCredentials,
        artifactId: String,
        fileName: String,
        destFile: File,
        onProgress: (Long) -> Unit = {},
    ): File
    suspend fun renewToken(creds: CompanionCredentials): TokenRenewResponseDto? = null
    suspend fun decideApproval(creds: CompanionCredentials, approvalId: String, decision: String, payloadDigest: String?)
    suspend fun setBypassPermissions(creds: CompanionCredentials, enabled: Boolean): BypassPermissionsResponseDto
    suspend fun runBriefingNow(creds: CompanionCredentials, scheduleId: String)

    suspend fun setAutomationEnabled(
        creds: CompanionCredentials,
        scheduleId: String,
        enabled: Boolean,
    ): AutomationsResponseDto = throw UnsupportedOperationException("Automations are unavailable.")
    suspend fun getProactiveInbox(creds: CompanionCredentials): ProactiveInboxResponseDto
    suspend fun approveProactiveItem(creds: CompanionCredentials, itemId: String): ProactiveApproveResponseDto
    suspend fun dismissProactiveItem(creds: CompanionCredentials, itemId: String)
    suspend fun dismissAllProactiveItems(creds: CompanionCredentials): ProactiveInboxResponseDto =
        ProactiveInboxResponseDto()
    suspend fun snoozeProactiveItem(creds: CompanionCredentials, itemId: String, minutes: Int = 60)
    suspend fun pullSyncedMemories(
        creds: CompanionCredentials,
        since: String? = null,
    ): CompanionMemorySyncResponseDto = CompanionMemorySyncResponseDto(serverTime = "")
    suspend fun pushSyncedMemories(
        creds: CompanionCredentials,
        request: CompanionMemorySyncRequestDto,
    ): CompanionMemorySyncApplyResponseDto = CompanionMemorySyncApplyResponseDto(serverTime = "")
    suspend fun undoSyncedMemory(
        creds: CompanionCredentials,
        request: CompanionMemoryUndoRequestDto,
    ): CompanionMemoryUndoResponseDto = CompanionMemoryUndoResponseDto(ok = false, deletedId = request.recordId)
    suspend fun respondPendingMemory(
        creds: CompanionCredentials,
        request: CompanionMemoryPendingRespondRequestDto,
    ): CompanionMemoryPendingRespondResponseDto = CompanionMemoryPendingRespondResponseDto(ok = false)
}

@Serializable
private data class ErrorBodyDto(
    val error: String? = null,
    val code: String? = null,
)

/** Omission means inherit on the host. Keep unrelated optional fields absent. */
internal fun Json.encodeChatStart(request: ChatStartRequestDto): String {
    val fields = encodeToJsonElement(ChatStartRequestDto.serializer(), request).jsonObject
    if (request.inheritComputerFolder) return fields.toString()
    if (request.codeWorkspaceId != null || request.privacyMode == "incognito") return fields.toString()
    return JsonObject(fields + ("codeWorkspaceId" to JsonNull)).toString()
}

class OkHttpCompanionApi(
    private val http: Call.Factory,
) : CompanionApi {

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    private val explicitNullJson = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = true
    }

    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    override suspend fun pair(
        serverUrl: String,
        fingerprint: String,
        request: PairRequestDto,
    ): PairResponseDto =
        executeJson(
            Request.Builder()
                .url("$serverUrl/api/v1/pair")
                .via(serverUrl, fingerprint)
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto =
        executeJson(authGet(creds, "/api/v1/bootstrap"))

    override suspend fun listModels(creds: CompanionCredentials): List<ModelOptionDto> =
        executeJson<ModelsResponseDto>(authGet(creds, "/api/v1/models")).models

    override suspend fun getConversation(
        creds: CompanionCredentials,
        conversationId: String,
    ): ConversationDetailDto =
        executeJson(authGet(creds, "/api/v1/conversations/$conversationId"))

    override suspend fun renameConversation(
        creds: CompanionCredentials,
        conversationId: String,
        title: String,
    ): ConversationDetailDto =
        executeJson(
            authBuilder(creds, "/api/v1/conversations/$conversationId")
                .patch(json.encodeToString(ConversationPatchRequestDto(title = title)).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun pinConversation(
        creds: CompanionCredentials,
        conversationId: String,
        pinned: Boolean,
    ): ConversationDetailDto =
        executeJson(
            authBuilder(creds, "/api/v1/conversations/$conversationId")
                .patch(json.encodeToString(ConversationPatchRequestDto(pinned = pinned)).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun archiveConversation(
        creds: CompanionCredentials,
        conversationId: String,
        archived: Boolean,
    ): ConversationDetailDto =
        executeJson(
            authBuilder(creds, "/api/v1/conversations/$conversationId")
                .patch(json.encodeToString(ConversationPatchRequestDto(archived = archived)).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {
        executeVoid(authBuilder(creds, "/api/v1/conversations/$conversationId").delete().build())
    }

    override suspend fun listConnections(creds: CompanionCredentials): ConnectionsResponseDto =
        executeJson(authGet(creds, "/api/v1/connections"))

    override suspend fun toggleConnection(
        creds: CompanionCredentials,
        connectionId: String,
        enabled: Boolean,
    ): ConnectionsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/connections/${java.net.URLEncoder.encode(connectionId, "UTF-8")}/toggle")
                .post(json.encodeToString(ConnectionToggleRequestDto(enabled = enabled)).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun shareConnections(
        creds: CompanionCredentials,
        enabled: Boolean,
        connectionId: String?,
    ): ConnectionsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/connections/sharing")
                .post(
                    json.encodeToString(ConnectionSharingRequestDto(enabled = enabled, connectionId = connectionId))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
            // Someone may have to walk over to the computer and say yes.
            client = (http as? OkHttpClient)?.newBuilder()?.readTimeout(3, TimeUnit.MINUTES)?.build() ?: http,
        )

    override suspend fun testConnection(
        creds: CompanionCredentials,
        connectionId: String,
    ): ConnectionsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/connections/${java.net.URLEncoder.encode(connectionId, "UTF-8")}/test")
                .post("{}".toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun removeConnection(
        creds: CompanionCredentials,
        connectionId: String,
    ): ConnectionsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/connections/${java.net.URLEncoder.encode(connectionId, "UTF-8")}")
                .delete()
                .build(),
        )

    override suspend fun openConnection(
        creds: CompanionCredentials,
        connectionId: String,
    ): ConnectionOpenResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/connections/${java.net.URLEncoder.encode(connectionId, "UTF-8")}/open")
                .post("{}".toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun requestCloudSyncHandoff(
        creds: CompanionCredentials,
        automatic: Boolean,
    ): CloudSyncHandoffResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/cloud-sync/handoff")
                .post((if (automatic) """{"automatic":true}""" else "{}").toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun startChat(
        creds: CompanionCredentials,
        request: ChatStartRequestDto,
    ): ChatStartResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/chat/start")
                .post(json.encodeChatStart(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {
        executeVoid(
            authBuilder(creds, "/api/v1/chat/cancel")
                .post(json.encodeToString(ChatCancelRequestDto(runId = runId)).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun steerChat(creds: CompanionCredentials, conversationId: String, runId: String, note: String) {
        val request = buildJsonObject {
            put("conversationId", conversationId)
            put("runId", runId)
            put("note", note)
        }
        executeVoid(authBuilder(creds, "/api/v1/chat/steer").post(request.toString().toRequestBody(jsonMediaType)).build())
    }

    override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {
        executeVoid(
            authBuilder(creds, "/api/v1/incognito/clear")
                .post(
                    json.encodeToString(IncognitoClearRequestDto(conversationId = conversationId))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
        )
    }

    override suspend fun uploadAttachment(
        creds: CompanionCredentials,
        request: AttachmentUploadRequestDto,
    ): AttachmentUploadResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/attachments")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun uploadEphemeralIncognitoAttachment(
        creds: CompanionCredentials,
        request: EphemeralIncognitoAttachmentRequestDto,
    ): EphemeralIncognitoAttachmentResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/incognito/attachments")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun downloadArtifact(
        creds: CompanionCredentials,
        artifactId: String,
        versionId: String,
        destFile: File,
    ): File = withContext(Dispatchers.IO) {
        val req = authGet(creds, "/api/v1/artifacts/$artifactId/$versionId/download")
        http.newCall(req).execute().use { response ->
            if (response.code == 401) {
                val raw = runCatching { response.body?.string().orEmpty() }.getOrDefault("")
                throw unauthorizedException(raw)
            }
            if (!response.isSuccessful) {
                throw CompanionHttpException(response.code, "Could not download file (${response.code}).")
            }
            val body = response.body ?: throw IOException("Empty artifact download.")
            val declaredLength = body.contentLength()
            if (declaredLength > MAX_ARTIFACT_DOWNLOAD_BYTES) throw IOException("Artifact exceeds the download size limit.")
            val expectedSha256 = response.header("X-Teyrin-Content-SHA256").orEmpty()
            try {
                destFile.parentFile?.mkdirs()
                destFile.outputStream().use { out ->
                    copyVerifiedArtifact(body.byteStream(), out, expectedSha256, MAX_ARTIFACT_DOWNLOAD_BYTES)
                }
            } catch (error: Exception) {
                destFile.delete()
                throw error
            }
            destFile
        }
    }

    override suspend fun selectProject(
        creds: CompanionCredentials,
        projectId: String,
    ): ProjectsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/projects/$projectId/select")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun listCodeWorkspaces(creds: CompanionCredentials): CodeWorkspacesResponseDto =
        executeJson(authGet(creds, "/api/v1/code-workspaces"))

    override suspend fun selectCodeWorkspace(
        creds: CompanionCredentials,
        codeWorkspaceId: String?,
    ): SelectCodeWorkspaceResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/code-workspaces/select")
                .post(
                    explicitNullJson
                        .encodeToString(SelectCodeWorkspaceRequestDto(codeWorkspaceId = codeWorkspaceId))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
        )

    override suspend fun getMissionControl(creds: CompanionCredentials): MissionControlResponseDto =
        executeJson(authGet(creds, "/api/v1/mission-control"))

    override suspend fun performMissionControlStepAction(
        creds: CompanionCredentials,
        goalRunId: String,
        stepId: String,
        action: String,
    ): MissionControlStepActionResponseDto {
        require(action in VALID_STEP_ACTIONS) { "Unsupported step action: $action" }
        val encodedGoal = encodePathSegment(goalRunId)
        val encodedStep = encodePathSegment(stepId)
        return executeJson(
            authBuilder(creds, "/api/v1/mission-control/$encodedGoal/steps/$encodedStep/$action")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun getMissionControlDiff(
        creds: CompanionCredentials,
        goalRunId: String,
    ): MissionControlDiffResponseDto {
        val encodedGoal = encodePathSegment(goalRunId)
        return executeJson(authGet(creds, "/api/v1/mission-control/$encodedGoal/diff"))
    }

    override suspend fun mergeMissionControlGoal(
        creds: CompanionCredentials,
        goalRunId: String,
        expectedCommitSha: String,
    ): MissionControlMergeResponseDto {
        require(expectedCommitSha.isNotBlank()) { "expectedCommitSha is required." }
        val encodedGoal = encodePathSegment(goalRunId)
        return executeJson(
            authBuilder(creds, "/api/v1/mission-control/$encodedGoal/merge")
                .post(
                    json.encodeToString(MissionControlMergeRequestDto(expectedCommitSha = expectedCommitSha))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
        )
    }

    override suspend fun dismissMissionControlGoal(
        creds: CompanionCredentials,
        goalRunId: String,
    ): MissionControlDismissResponseDto {
        val encodedGoal = encodePathSegment(goalRunId)
        return executeJson(
            authBuilder(creds, "/api/v1/mission-control/$encodedGoal/dismiss")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun getChiefOfStaff(creds: CompanionCredentials): ChiefOfStaffResponseDto =
        executeJson(authGet(creds, "/api/v1/chief-of-staff"))

    override suspend fun runChiefOfStaffBrief(creds: CompanionCredentials): ChiefOfStaffResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/chief-of-staff/brief")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun approveChiefOfStaffProposal(
        creds: CompanionCredentials,
        proposalId: String,
    ): ChiefOfStaffApproveResponseDto {
        val encodedId = encodePathSegment(proposalId)
        return executeJson(
            authBuilder(creds, "/api/v1/chief-of-staff/proposals/$encodedId/approve")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun dismissChiefOfStaffProposal(
        creds: CompanionCredentials,
        proposalId: String,
    ): ChiefOfStaffResponseDto {
        val encodedId = encodePathSegment(proposalId)
        return executeJson(
            authBuilder(creds, "/api/v1/chief-of-staff/proposals/$encodedId/dismiss")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun getBuildRelease(creds: CompanionCredentials): BuildReleaseResponseDto =
        executeJson(authGet(creds, "/api/v1/build-release"))

    override suspend fun planBuild(
        creds: CompanionCredentials,
        request: BuildPlanRequestDto,
    ): BuildPlanResponseDto {
        val query = buildList {
            add("kind=${encodePathSegment(request.kind)}")
            add("platform=${encodePathSegment(request.platform)}")
            add("profileId=${encodePathSegment(request.profileId)}")
            add("workspaceId=${encodePathSegment(request.workspaceId)}")
            request.version?.takeIf { it.isNotBlank() }?.let { add("version=${encodePathSegment(it)}") }
        }.joinToString("&")
        return executeJson(authGet(creds, "/api/v1/build-release/plan?$query"))
    }

    override suspend fun startBuild(
        creds: CompanionCredentials,
        request: BuildStartRequestDto,
    ): BuildStartResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/build-release/builds")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun getBuildOperation(
        creds: CompanionCredentials,
        operationId: String,
    ): BuildOperationDto {
        val encoded = encodePathSegment(operationId)
        return executeJson(authGet(creds, "/api/v1/build-release/operations/$encoded"))
    }

    override suspend fun cancelBuildOperation(
        creds: CompanionCredentials,
        operationId: String,
    ): BuildOperationDto {
        val encoded = encodePathSegment(operationId)
        return executeJson(
            authBuilder(creds, "/api/v1/build-release/operations/$encoded/cancel")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun getReleaseApproval(
        creds: CompanionCredentials,
        runId: String,
        purpose: String,
    ): ReleaseApprovalDto {
        val encodedRun = encodePathSegment(runId)
        val encodedPurpose = encodePathSegment(purpose)
        return executeJson(
            authGet(creds, "/api/v1/build-release/releases/$encodedRun/approval?purpose=$encodedPurpose"),
        )
    }

    override suspend fun performReleaseAction(
        creds: CompanionCredentials,
        runId: String,
        request: ReleaseActionRequestDto,
    ): ReleaseRunDto {
        val encodedRun = encodePathSegment(runId)
        return executeJson(
            authBuilder(creds, "/api/v1/build-release/releases/$encodedRun/action")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun downloadBuildArtifact(
        creds: CompanionCredentials,
        artifactId: String,
        fileName: String,
        destFile: File,
        onProgress: (Long) -> Unit,
    ): File = withContext(Dispatchers.IO) {
        val encodedArtifact = encodePathSegment(artifactId)
        val req = authGet(creds, "/api/v1/build-release/artifacts/$encodedArtifact/download")
        http.newCall(req).execute().use { response ->
            if (response.code == 401) {
                val raw = runCatching { response.body?.string().orEmpty() }.getOrDefault("")
                throw unauthorizedException(raw)
            }
            if (!response.isSuccessful) {
                throw CompanionHttpException(response.code, "Could not download the build (${response.code}).")
            }
            val body = response.body ?: throw IOException("Empty build download.")
            val declaredLength = body.contentLength()
            if (declaredLength > MAX_BUILD_ARTIFACT_BYTES) {
                throw IOException("Build artifact exceeds the 8 GB download limit.")
            }
            val expectedSha256 = response.header("X-Teyrin-Content-SHA256").orEmpty()
            try {
                destFile.parentFile?.mkdirs()
                destFile.outputStream().use { out ->
                    copyVerifiedArtifact(
                        body.byteStream(),
                        out,
                        expectedSha256,
                        MAX_BUILD_ARTIFACT_BYTES,
                        onProgress,
                    )
                }
            } catch (error: Exception) {
                destFile.delete()
                throw error
            }
            destFile
        }
    }

    override suspend fun renewToken(creds: CompanionCredentials): TokenRenewResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/token/renew")
                .post("{}".toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun decideApproval(
        creds: CompanionCredentials,
        approvalId: String,
        decision: String,
        payloadDigest: String?,
    ) {
        executeVoid(
            authBuilder(creds, "/api/v1/approvals/$approvalId/decide")
                .post(
                    json.encodeToString(ApprovalDecideRequestDto(decision = decision, payloadDigest = payloadDigest))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
        )
    }

    override suspend fun setBypassPermissions(
        creds: CompanionCredentials,
        enabled: Boolean,
    ): BypassPermissionsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/safety/bypass-permissions")
                .post(
                    json.encodeToString(BypassPermissionsRequestDto(enabled = enabled))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
        )

    override suspend fun runBriefingNow(creds: CompanionCredentials, scheduleId: String) {
        executeVoid(
            authBuilder(creds, "/api/v1/briefings/$scheduleId/run")
                .post(ByteArray(0).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun setAutomationEnabled(
        creds: CompanionCredentials,
        scheduleId: String,
        enabled: Boolean,
    ): AutomationsResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/automations/${encodePathSegment(scheduleId)}/enabled")
                .post(json.encodeToString(AutomationEnabledRequestDto(enabled)).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun getProactiveInbox(creds: CompanionCredentials): ProactiveInboxResponseDto =
        executeJson(authGet(creds, "/api/v1/proactive/inbox"))

    override suspend fun approveProactiveItem(
        creds: CompanionCredentials,
        itemId: String,
    ): ProactiveApproveResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/proactive/approve")
                .post(json.encodeToString(ProactiveActionIdRequestDto(id = itemId)).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun dismissProactiveItem(creds: CompanionCredentials, itemId: String) {
        executeVoid(
            authBuilder(creds, "/api/v1/proactive/dismiss")
                .post(json.encodeToString(ProactiveActionIdRequestDto(id = itemId)).toRequestBody(jsonMediaType))
                .build(),
        )
    }

    override suspend fun dismissAllProactiveItems(creds: CompanionCredentials): ProactiveInboxResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/proactive/inbox/dismiss-all")
                .post("{}".toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun snoozeProactiveItem(
        creds: CompanionCredentials,
        itemId: String,
        minutes: Int,
    ) {
        executeVoid(
            authBuilder(creds, "/api/v1/proactive/snooze")
                .post(
                    json.encodeToString(ProactiveSnoozeRequestDto(id = itemId, minutes = minutes))
                        .toRequestBody(jsonMediaType),
                )
                .build(),
        )
    }

    override suspend fun pullSyncedMemories(
        creds: CompanionCredentials,
        since: String?,
    ): CompanionMemorySyncResponseDto {
        val query = since?.takeIf { it.isNotBlank() }?.let { "?since=${encodePathSegment(it)}" }.orEmpty()
        return executeJson(authGet(creds, "/api/v1/memories/sync$query"))
    }

    override suspend fun pushSyncedMemories(
        creds: CompanionCredentials,
        request: CompanionMemorySyncRequestDto,
    ): CompanionMemorySyncApplyResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/memories/sync")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun undoSyncedMemory(
        creds: CompanionCredentials,
        request: CompanionMemoryUndoRequestDto,
    ): CompanionMemoryUndoResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/memories/undo")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    override suspend fun respondPendingMemory(
        creds: CompanionCredentials,
        request: CompanionMemoryPendingRespondRequestDto,
    ): CompanionMemoryPendingRespondResponseDto =
        executeJson(
            authBuilder(creds, "/api/v1/memories/pending/respond")
                .post(json.encodeToString(request).toRequestBody(jsonMediaType))
                .build(),
        )

    private fun encodePathSegment(raw: String): String =
        URLEncoder.encode(raw, "UTF-8").replace("+", "%20")

    private fun authBuilder(creds: CompanionCredentials, path: String): Request.Builder =
        Request.Builder()
            .url("${creds.serverUrl}$path")
            .via(creds.serverUrl, creds.fingerprint)
            .header("Authorization", "Bearer ${creds.accessToken}")

    private fun authGet(creds: CompanionCredentials, path: String): Request =
        authBuilder(creds, path).get().build()

    private suspend inline fun <reified T> executeJson(request: Request, client: Call.Factory = http): T =
        withContext(Dispatchers.IO) {
            client.newCall(request).execute().use { response ->
                val raw = response.body?.string().orEmpty()
                if (response.code == 401) {
                    throw unauthorizedException(raw)
                }
                if (!response.isSuccessful) {
                    val serverMsg = runCatching { json.decodeFromString<ErrorBodyDto>(raw).error }.getOrNull()
                    throw CompanionHttpException(response.code, serverMsg ?: "Request failed (${response.code}).")
                }
                json.decodeFromString<T>(raw)
            }
        }

    private suspend fun executeVoid(request: Request) {
        withContext(Dispatchers.IO) {
            http.newCall(request).execute().use { response ->
                val raw = response.body?.string().orEmpty()
                if (response.code == 401) {
                    throw unauthorizedException(raw)
                }
                if (!response.isSuccessful) {
                    val serverMsg = runCatching { json.decodeFromString<ErrorBodyDto>(raw).error }.getOrNull()
                    throw CompanionHttpException(response.code, serverMsg ?: "Request failed (${response.code}).")
                }
            }
        }
    }

    private fun unauthorizedException(raw: String): CompanionUnauthorizedException {
        val code = runCatching { json.decodeFromString<ErrorBodyDto>(raw).code }.getOrNull()
        return if (code == "token_expired") {
            CompanionUnauthorizedException(
                "This phone's pairing session expired. Pair again to reconnect.",
                isExpired = true,
            )
        } else {
            CompanionUnauthorizedException("This phone's pairing was revoked.")
        }
    }

    companion object {
        private val VALID_STEP_ACTIONS = setOf("pause", "resume", "cancel", "retry")

        fun defaultOkHttpClient(): OkHttpClient =
            OkHttpClient.Builder()
                .connectTimeout(12, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .writeTimeout(90, TimeUnit.SECONDS)
                .retryOnConnectionFailure(true)
                .build()
    }
}

/**
 * A document's title as a file name, in whatever language it was written.
 * Short enough that letters taking several bytes still fit Android's limit.
 */
internal fun phoneFileName(title: String): String =
    title.replace(Regex("[^\\p{L}\\p{M}\\p{N}._-]+"), "_").trim('_', '.').take(60).ifBlank { "teyrin_file" }
