package com.teyrin.companion.ui

import com.teyrin.companion.data.ConnectionItemDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionsUiAndLogosTest {
    private val directorySamples = listOf(
        Triple("google", "Google Workspace", "google"),
        Triple("microsoft", "Microsoft 365", "microsoft"),
        Triple("github", "GitHub", "github"),
        Triple("notion", "Notion", "notion"),
        Triple("sentry", "Sentry", "sentry"),
        Triple("slack", "Slack", "slack"),
        Triple("linear", "Linear", "linear"),
        Triple("jira", "Jira", "jira"),
        Triple("confluence", "Confluence", "confluence"),
        Triple("asana", "Asana", "asana"),
        Triple("figma", "Figma", "figma"),
        Triple("stripe", "Stripe", "stripe"),
        Triple("hubspot", "HubSpot", "hubspot"),
        Triple("salesforce", "Salesforce", "salesforce"),
        Triple("airtable", "Airtable", "airtable"),
        Triple("pipedrive", "Pipedrive", "pipedrive"),
        Triple("gitlab", "GitLab", "gitlab"),
        Triple("todoist", "Todoist", "todoist"),
        Triple("intercom", "Intercom", "intercom"),
        Triple("discord", "Discord", "discord"),
        Triple("cloudflare", "Cloudflare", "cloudflare"),
        Triple("supabase", "Supabase", "supabase"),
        Triple("vercel", "Vercel", "vercel"),
        Triple("netlify", "Netlify", "netlify"),
        Triple("postgres", "PostgreSQL", "postgres"),
        Triple("context7", "Context7", "context7"),
        Triple("paypal", "PayPal", "paypal"),
        Triple("zapier", "Zapier", "zapier"),
        Triple("ahrefs", "Ahrefs", "ahrefs"),
        Triple("canva", "Canva", "canva"),
        Triple("miro", "Miro", "miro"),
        Triple("monday", "Monday.com", "monday"),
        Triple("clickup", "ClickUp", "clickup"),
        Triple("dropbox", "Dropbox", "dropbox"),
        Triple("granola", "Granola", "granola"),
        Triple("fireflies", "Fireflies.ai", "fireflies"),
        Triple("gamma", "Gamma", "gamma"),
        Triple("webflow", "Webflow", "webflow"),
        Triple("wix", "Wix", "wix"),
        Triple("posthog", "PostHog", "posthog"),
        Triple("mixpanel", "Mixpanel", "mixpanel"),
        Triple("amplitude", "Amplitude", "amplitude"),
        Triple("huggingface", "Hugging Face", "huggingface"),
        Triple("neon", "Neon", "neon"),
        Triple("prisma", "Prisma Postgres", "prisma"),
        Triple("apify", "Apify", "apify"),
        Triple("attio", "Attio", "attio"),
        Triple("close", "Close", "close"),
    )

    @Test
    fun all48DirectoryConnectorsResolveToOfficialVectorDrawables() {
        for ((id, name, expectedKey) in directorySamples) {
            val keyById = resolveConnectorLogoKey(logoKey = null, id = id, name = name)
            assertEquals("Expected key by id for $name", expectedKey, keyById)
            assertNotNull("Expected drawable for $expectedKey", connectorBrandIcon(keyById))

            // Even when desktop sends a connected MCP server with a UUID id and no logoKey,
            // display name resolution must still match the real brand logo.
            val keyByName = resolveConnectorLogoKey(
                logoKey = null,
                id = "mcp-uuid-12345",
                name = name,
                kind = "mcp_remote_oauth",
            )
            assertEquals("Expected key by name for $name", expectedKey, keyByName)
            assertNotNull("Expected drawable by name for $name", connectorBrandIcon(keyByName))
        }
    }

    @Test
    fun monochromeBrandMarksAreFlaggedForThemeTinting() {
        for (monoKey in listOf("github", "notion", "vercel", "prisma", "wix", "attio", "granola", "mcp")) {
            val icon = connectorBrandIcon(monoKey)
            assertNotNull(icon)
            assertTrue("Expected $monoKey to be monochrome for light/dark tinting", icon!!.isMonochrome)
        }
        for (colorKey in listOf("google", "microsoft", "figma", "stripe", "cloudflare", "supabase", "pipedrive")) {
            val icon = connectorBrandIcon(colorKey)
            assertNotNull(icon)
            assertFalse("Expected $colorKey to retain brand colors", icon!!.isMonochrome)
        }
    }

    @Test
    fun customMcpAndUnknownAppsFallbackCleanly() {
        assertEquals(
            "mcp",
            resolveConnectorLogoKey(logoKey = null, id = "custom-1", name = "Internal CRM", kind = "mcp_custom"),
        )
        assertEquals(
            "",
            resolveConnectorLogoKey(logoKey = null, id = "mystery", name = "Acme Widget", kind = "builtin"),
        )
        assertNull(connectorBrandIcon(""))
    }

    @Test
    fun categoryFiltersMatchAllDesktopDirectoryCategories() {
        val sample = listOf(
            ConnectionItemDto("google", "Google Workspace", "Gmail, Calendar & Drive", "mail_calendar", "builtin", connected = true),
            ConnectionItemDto("github", "GitHub", "Repos & PRs", "developer", "builtin", connected = true),
            ConnectionItemDto("linear", "Linear", "Issues & sprints", "productivity", "mcp_remote_oauth", connected = false),
            ConnectionItemDto("notion", "Notion", "Docs & wikis", "knowledge", "builtin", connected = false),
            ConnectionItemDto("figma", "Figma", "Design files", "design_data", "mcp_remote_oauth", connected = false),
            ConnectionItemDto("stripe", "Stripe", "Billing & payments", "finance_crm", "mcp_remote_oauth", connected = false),
            ConnectionItemDto("custom-1", "My MCP", "Custom tools", "custom", "mcp_custom", connected = true, enabled = true, canToggle = true),
        )

        assertEquals(7, filterConnections(sample, "", "all").size)
        assertEquals(listOf("google", "github", "custom-1"), filterConnections(sample, "", "connected").map { it.id })
        assertEquals(listOf("google"), filterConnections(sample, "", "mail_calendar").map { it.id })
        assertEquals(listOf("github"), filterConnections(sample, "", "developer").map { it.id })
        assertEquals(listOf("linear"), filterConnections(sample, "", "productivity").map { it.id })
        assertEquals(listOf("notion"), filterConnections(sample, "", "knowledge").map { it.id })
        assertEquals(listOf("figma"), filterConnections(sample, "", "design_data").map { it.id })
        assertEquals(listOf("stripe"), filterConnections(sample, "", "finance_crm").map { it.id })
        assertEquals(listOf("custom-1"), filterConnections(sample, "", "custom").map { it.id })
        assertEquals(listOf("stripe"), filterConnections(sample, "payments", "all").map { it.id })
        assertEquals(listOf("figma"), filterConnections(sample, "figma", "all").map { it.id })
    }

    @Test
    fun formatConnectionStatusLabelShowsCloudChatActiveWhenUnpaired() {
        assertEquals(
            "Cloud chat active",
            formatConnectionStatusLabel(
                state = com.teyrin.companion.data.ConnectionState.UNPAIRED,
                hostName = "",
                isDemoMode = false,
                cloudChatActive = true,
            ),
        )
        assertEquals(
            "Not paired",
            formatConnectionStatusLabel(
                state = com.teyrin.companion.data.ConnectionState.UNPAIRED,
                hostName = "",
                isDemoMode = false,
                cloudChatActive = false,
            ),
        )
    }
}
