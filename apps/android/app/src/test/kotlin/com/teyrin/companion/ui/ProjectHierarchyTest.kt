package com.teyrin.companion.ui

import com.teyrin.companion.data.ProjectSummaryDto
import org.junit.Assert.assertEquals
import org.junit.Test

class ProjectHierarchyTest {
    @Test
    fun `organizeProjectsHierarchy nests sub-projects under parents and promotes orphans`() {
        val dev = ProjectSummaryDto(id = "p_dev", name = "Development", updatedAt = "2026-12-09T10:00:00Z")
        val meadow = ProjectSummaryDto(id = "p_meadow", name = "Meadow", updatedAt = "2026-12-09T10:00:00Z")
        val teyrin = ProjectSummaryDto(id = "p_teyrin", name = "Teyrin", parentProjectId = "p_dev", updatedAt = "2026-12-09T10:00:00Z")
        val ppcLab = ProjectSummaryDto(id = "p_ppc", name = "PPC Lab", parentProjectId = "p_dev", updatedAt = "2026-12-09T10:00:00Z")
        val orphan = ProjectSummaryDto(id = "p_orphan", name = "Standalone", parentProjectId = "missing_parent", updatedAt = "2026-12-09T10:00:00Z")

        val ordered = organizeProjectsHierarchy(listOf(teyrin, dev, meadow, ppcLab, orphan))

        assertEquals(listOf("p_dev", "p_teyrin", "p_ppc", "p_meadow", "p_orphan"), ordered.map { it.project.id })
        assertEquals(false, ordered[0].isChild)
        assertEquals(2, ordered[0].childCount)
        assertEquals(true, ordered[1].isChild)
        assertEquals("Development", ordered[1].parentName)
        assertEquals(true, ordered[2].isChild)
        assertEquals(false, ordered[4].isChild)

        assertEquals(listOf("p_dev", "p_meadow", "p_orphan"), visibleProjects(ordered, emptySet()).map { it.project.id })
        assertEquals(ordered, visibleProjects(ordered, setOf("p_dev")))
    }

    @Test
    fun projectsKeepTheColourTheyHaveOnTheComputer() {
        // Worked out with the same sum the computer's Projects page uses.
        assertEquals(3, projectTone("project_launch"))
        assertEquals(1, projectTone("p_dev"))
    }
}
