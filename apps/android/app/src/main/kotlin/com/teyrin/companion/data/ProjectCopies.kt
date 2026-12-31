package com.teyrin.companion.data

import java.util.Locale

/**
 * A computer and the cloud hold the same project under different ids. These
 * helpers show it once, in the place it has on the computer.
 */
internal class JoinedProjects(
    val projects: List<ProjectSummaryDto>,
    private val shownIds: Map<String, String>,
    private val cloudIds: Map<String, String>,
) {
    /** The id on the list for a project named by either of its ids. */
    fun shownId(projectId: String?): String? = projectId?.let { shownIds[it] ?: it }

    /** The id the owner's other devices know the project by. */
    fun cloudId(projectId: String?): String? = projectId?.let { cloudIds[it] ?: it }
}

private val SPACES = Regex("[\\s\\p{Z}]+")

private fun plainProjectName(name: String): String =
    name.trim().lowercase(Locale.ROOT).replace(SPACES, " ")

/** The id a computer gives a project in the cloud, which it makes from the name. */
internal fun cloudProjectId(name: String): String =
    "syncproj_${CloudSyncCrypto.sha256Hex(plainProjectName(name)).take(16)}"

internal fun joinProjectCopies(
    computer: List<ProjectSummaryDto>,
    cloud: List<ProjectSummaryDto>,
): JoinedProjects {
    val shown = computer.associateByTo(LinkedHashMap()) { it.id }
    val shownIds = HashMap<String, String>()
    val cloudIds = HashMap<String, String>()
    val idByName = HashMap<String, String>()
    for (project in computer) {
        idByName.putIfAbsent(plainProjectName(project.name), project.id)
        shownIds.putIfAbsent(cloudProjectId(project.name), project.id)
        cloudIds[project.id] = cloudProjectId(project.name)
    }
    val linked = HashSet<String>()
    for (copy in cloud) {
        val name = plainProjectName(copy.name)
        val same = copy.id.takeIf { it in shown } ?: idByName[name] ?: shownIds[copy.id]
        if (same == null) {
            shown[copy.id] = copy
            idByName[name] = copy.id
            shownIds.putIfAbsent(cloudProjectId(copy.name), copy.id)
            continue
        }
        if (same != copy.id) shownIds[copy.id] = same
        if (same in cloudIds) {
            // A project made on a phone can have two copies. Either leads back here.
            if (linked.add(same)) cloudIds[same] = copy.id
        } else {
            val kept = shown.getValue(same)
            if (kept.parentProjectId == null) shown[same] = kept.copy(parentProjectId = copy.parentProjectId)
        }
    }
    val projects = shown.values.map { project ->
        val parent = project.parentProjectId?.let { shownIds[it] ?: it }
        if (parent == project.parentProjectId) project else project.copy(parentProjectId = parent)
    }
    return JoinedProjects(projects, shownIds, cloudIds)
}

/**
 * The saved project behind a row of the list, when this phone may change it.
 * Projects that belong to the computer are changed there, except for the
 * instructions of one made on a phone.
 */
internal fun editableProjectFor(
    project: ProjectSummaryDto,
    saved: List<StandaloneProjectV1>,
): StandaloneProjectV1? =
    saved.firstOrNull { it.projectId == project.id }
        ?: saved.firstOrNull {
            it.projectId.startsWith("proj_local_") && plainProjectName(it.name) == plainProjectName(project.name)
        }
