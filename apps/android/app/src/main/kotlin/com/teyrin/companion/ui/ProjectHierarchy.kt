package com.teyrin.companion.ui

import com.teyrin.companion.data.ProjectSummaryDto

/** Flattened display item pairing a project with its parent/child nesting metadata. */
data class ProjectHierarchyItem(
    val project: ProjectSummaryDto,
    val isChild: Boolean,
    val parentName: String?,
    val childCount: Int,
)

/** Orders sub-projects directly beneath their parent projects while treating orphans as top-level. */
fun organizeProjectsHierarchy(projects: List<ProjectSummaryDto>): List<ProjectHierarchyItem> {
    if (projects.isEmpty()) return emptyList()
    val byId = projects.associateBy { it.id }
    val childrenByParent = mutableMapOf<String, MutableList<ProjectSummaryDto>>()
    val topLevel = mutableListOf<ProjectSummaryDto>()

    fun parentOf(project: ProjectSummaryDto): ProjectSummaryDto? =
        project.parentProjectId?.takeIf { it.isNotBlank() && it != project.id }?.let { byId[it] }

    for (project in projects) {
        // The list has one level. Anything deeper stands on its own rather than going missing.
        val parent = parentOf(project)?.takeIf { parentOf(it) == null }
        if (parent != null) {
            childrenByParent.getOrPut(parent.id) { mutableListOf() }.add(project)
        } else {
            topLevel.add(project)
        }
    }

    val result = ArrayList<ProjectHierarchyItem>(projects.size)
    for (root in topLevel) {
        val children = childrenByParent[root.id].orEmpty()
        result.add(
            ProjectHierarchyItem(
                project = root,
                isChild = false,
                parentName = null,
                childCount = children.size,
            ),
        )
        for (child in children) {
            result.add(
                ProjectHierarchyItem(
                    project = child,
                    isChild = true,
                    parentName = root.name,
                    childCount = 0,
                ),
            )
        }
    }
    return result
}

/** Leaves out the projects inside a parent that has not been opened. */
internal fun visibleProjects(
    hierarchy: List<ProjectHierarchyItem>,
    openParents: Set<String>,
): List<ProjectHierarchyItem> = hierarchy.filter { !it.isChild || it.project.parentProjectId in openParents }
