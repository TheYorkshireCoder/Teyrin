package com.teyrin.companion.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.teyrin.companion.R
import com.teyrin.companion.data.ConnectionItemDto

internal data class ConnectorBrandIcon(
    @param:DrawableRes val resId: Int,
    val isMonochrome: Boolean = false,
)

private val MONOCHROME_BRAND_KEYS = setOf(
    "attio",
    "github",
    "granola",
    "mcp",
    "notion",
    "prisma",
    "vercel",
    "wix",
)

private val KNOWN_BRAND_KEYS = setOf(
    "ahrefs",
    "airtable",
    "amplitude",
    "apify",
    "asana",
    "attio",
    "canva",
    "clickup",
    "close",
    "cloudflare",
    "confluence",
    "context7",
    "discord",
    "dropbox",
    "figma",
    "fireflies",
    "gamma",
    "github",
    "gitlab",
    "gmail",
    "google",
    "google_calendar",
    "google_drive",
    "granola",
    "hubspot",
    "huggingface",
    "icloud",
    "intercom",
    "jira",
    "linear",
    "mcp",
    "microsoft",
    "miro",
    "mixpanel",
    "monday",
    "neon",
    "netlify",
    "notion",
    "outlook",
    "paypal",
    "pipedrive",
    "postgres",
    "posthog",
    "prisma",
    "salesforce",
    "sentry",
    "slack",
    "stripe",
    "supabase",
    "todoist",
    "vercel",
    "webflow",
    "wix",
    "zapier",
)

private val NAME_ALIASES: List<Pair<String, String>> = listOf(
    "google calendar" to "google_calendar",
    "google drive" to "google_drive",
    "google workspace" to "google",
    "gmail" to "gmail",
    "google" to "google",
    "microsoft 365" to "microsoft",
    "microsoft" to "microsoft",
    "outlook" to "outlook",
    "icloud" to "icloud",
    "github" to "github",
    "gitlab" to "gitlab",
    "notion" to "notion",
    "sentry" to "sentry",
    "slack" to "slack",
    "linear" to "linear",
    "jira" to "jira",
    "confluence" to "confluence",
    "asana" to "asana",
    "figma" to "figma",
    "stripe" to "stripe",
    "hubspot" to "hubspot",
    "salesforce" to "salesforce",
    "airtable" to "airtable",
    "pipedrive" to "pipedrive",
    "todoist" to "todoist",
    "intercom" to "intercom",
    "discord" to "discord",
    "cloudflare" to "cloudflare",
    "supabase" to "supabase",
    "vercel" to "vercel",
    "netlify" to "netlify",
    "postgresql" to "postgres",
    "postgres" to "postgres",
    "context7" to "context7",
    "paypal" to "paypal",
    "zapier" to "zapier",
    "ahrefs" to "ahrefs",
    "canva" to "canva",
    "miro" to "miro",
    "monday" to "monday",
    "clickup" to "clickup",
    "dropbox" to "dropbox",
    "granola" to "granola",
    "fireflies" to "fireflies",
    "gamma" to "gamma",
    "webflow" to "webflow",
    "wix" to "wix",
    "posthog" to "posthog",
    "mixpanel" to "mixpanel",
    "amplitude" to "amplitude",
    "hugging face" to "huggingface",
    "huggingface" to "huggingface",
    "neon" to "neon",
    "prisma" to "prisma",
    "apify" to "apify",
    "attio" to "attio",
    "close" to "close",
)

/**
 * Resolves a stable brand logo key from explicit [logoKey], connector [id], or
 * human display [name] (covering connected MCP servers whose id is a UUID and
 * older desktop builds that do not yet send logoKey).
 */
internal fun resolveConnectorLogoKey(
    logoKey: String?,
    id: String,
    name: String,
    kind: String = "",
): String {
    val candidates = listOfNotNull(
        logoKey?.trim()?.lowercase()?.takeIf { it.isNotEmpty() },
        id.trim().lowercase().takeIf { it.isNotEmpty() },
    )
    for (raw in candidates) {
        if (raw in KNOWN_BRAND_KEYS) return raw
        if (raw == "postgresql") return "postgres"
        if (raw == "google_workspace" || raw == "google-workspace") return "google"
        if (raw == "microsoft_365" || raw == "microsoft-365" || raw == "m365") return "microsoft"
        if (raw == "hugging_face" || raw == "hugging-face") return "huggingface"
        if (raw == "outlook_personal") return "outlook"
        if (raw == "icloud_mail" || raw == "icloud_calendar") return "icloud"
    }

    val normalizedName = name.trim().lowercase()
    for ((needle, resolved) in NAME_ALIASES) {
        if (normalizedName == needle || normalizedName.startsWith("$needle ") || normalizedName.startsWith("$needle.")) {
            return resolved
        }
    }
    for ((needle, resolved) in NAME_ALIASES) {
        if (needle.length >= 4 && normalizedName.contains(needle)) {
            return resolved
        }
    }

    if (kind == "mcp_custom" || normalizedName.contains("mcp")) {
        return "mcp"
    }
    return ""
}

internal fun connectorBrandIcon(key: String): ConnectorBrandIcon? {
    val resId = when (key) {
        "ahrefs" -> R.drawable.ic_brand_ahrefs
        "airtable" -> R.drawable.ic_brand_airtable
        "amplitude" -> R.drawable.ic_brand_amplitude
        "apify" -> R.drawable.ic_brand_apify
        "asana" -> R.drawable.ic_brand_asana
        "attio" -> R.drawable.ic_brand_attio
        "canva" -> R.drawable.ic_brand_canva
        "clickup" -> R.drawable.ic_brand_clickup
        "close" -> R.drawable.ic_brand_close
        "cloudflare" -> R.drawable.ic_brand_cloudflare
        "confluence" -> R.drawable.ic_brand_confluence
        "context7" -> R.drawable.ic_brand_context7
        "discord" -> R.drawable.ic_brand_discord
        "dropbox" -> R.drawable.ic_brand_dropbox
        "figma" -> R.drawable.ic_brand_figma
        "fireflies" -> R.drawable.ic_brand_fireflies
        "gamma" -> R.drawable.ic_brand_gamma
        "github" -> R.drawable.ic_brand_github
        "gitlab" -> R.drawable.ic_brand_gitlab
        "gmail" -> R.drawable.ic_brand_gmail
        "google" -> R.drawable.ic_brand_google
        "google_calendar" -> R.drawable.ic_brand_google_calendar
        "google_drive" -> R.drawable.ic_brand_google_drive
        "granola" -> R.drawable.ic_brand_granola
        "hubspot" -> R.drawable.ic_brand_hubspot
        "huggingface" -> R.drawable.ic_brand_huggingface
        "icloud" -> R.drawable.ic_brand_icloud
        "intercom" -> R.drawable.ic_brand_intercom
        "jira" -> R.drawable.ic_brand_jira
        "linear" -> R.drawable.ic_brand_linear
        "mcp" -> R.drawable.ic_brand_mcp
        "microsoft" -> R.drawable.ic_brand_microsoft
        "miro" -> R.drawable.ic_brand_miro
        "mixpanel" -> R.drawable.ic_brand_mixpanel
        "monday" -> R.drawable.ic_brand_monday
        "neon" -> R.drawable.ic_brand_neon
        "netlify" -> R.drawable.ic_brand_netlify
        "notion" -> R.drawable.ic_brand_notion
        "outlook" -> R.drawable.ic_brand_outlook
        "paypal" -> R.drawable.ic_brand_paypal
        "pipedrive" -> R.drawable.ic_brand_pipedrive
        "postgres" -> R.drawable.ic_brand_postgres
        "posthog" -> R.drawable.ic_brand_posthog
        "prisma" -> R.drawable.ic_brand_prisma
        "salesforce" -> R.drawable.ic_brand_salesforce
        "sentry" -> R.drawable.ic_brand_sentry
        "slack" -> R.drawable.ic_brand_slack
        "stripe" -> R.drawable.ic_brand_stripe
        "supabase" -> R.drawable.ic_brand_supabase
        "todoist" -> R.drawable.ic_brand_todoist
        "vercel" -> R.drawable.ic_brand_vercel
        "webflow" -> R.drawable.ic_brand_webflow
        "wix" -> R.drawable.ic_brand_wix
        "zapier" -> R.drawable.ic_brand_zapier
        else -> return null
    }
    return ConnectorBrandIcon(
        resId = resId,
        isMonochrome = key in MONOCHROME_BRAND_KEYS,
    )
}

@Composable
fun ConnectorBrandLogo(
    item: ConnectionItemDto,
    size: Dp = 42.dp,
    modifier: Modifier = Modifier,
) {
    val resolvedKey = resolveConnectorLogoKey(
        logoKey = item.logoKey,
        id = item.id,
        name = item.name,
        kind = item.kind,
    )
    val icon = connectorBrandIcon(resolvedKey)
    val cornerRadius = (size.value * 0.28f).dp
    val innerPadding = (size.value * 0.20f).dp

    Surface(
        shape = RoundedCornerShape(cornerRadius),
        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f)),
        modifier = modifier.size(size),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.fillMaxSize().padding(innerPadding),
        ) {
            if (icon != null) {
                Image(
                    painter = painterResource(id = icon.resId),
                    contentDescription = null,
                    contentScale = ContentScale.Fit,
                    colorFilter = if (icon.isMonochrome) {
                        ColorFilter.tint(MaterialTheme.colorScheme.onSurface)
                    } else {
                        null
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                val initial = item.name.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "?"
                Text(
                    text = initial,
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontWeight = FontWeight.SemiBold,
                        fontSize = (size.value * 0.42f).sp,
                    ),
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
        }
    }
}
