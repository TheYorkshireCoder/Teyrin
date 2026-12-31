package com.teyrin.companion.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.StarBorder
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import com.teyrin.companion.data.ModelOptionDto

/** Hundreds of models from one service are drawn a page at a time. */
internal const val FIRST_FROM_PROVIDER = 40

/** Every model that costs nothing, wherever it comes from. */
internal const val FREE_GROUP = "Free"

internal data class ModelGroup(
    val provider: String,
    val models: List<ModelOptionDto>,
    /** Its models are showing. */
    val open: Boolean,
)

internal data class ModelChoiceList(
    val auto: List<ModelOptionDto>,
    val favourites: List<ModelOptionDto>,
    val groups: List<ModelGroup>,
) {
    val isEmpty get() = auto.isEmpty() && favourites.isEmpty() && groups.isEmpty()
}

private fun ModelOptionDto.isAuto() = value == "auto" || value.startsWith("auto:")

/** Auto, then favourites, then each service: closed until opened or searched. */
internal fun arrangeModels(
    models: List<ModelOptionDto>,
    query: String,
    favourites: Collection<String>,
    openProviders: Collection<String>,
): ModelChoiceList {
    val terms = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    val matching = models.filter { model ->
        val text = "${model.label} ${model.modelId.orEmpty()} ${model.provider}".lowercase()
        terms.all { it in text }
    }
    val (auto, named) = matching.partition { it.isAuto() }
    // Favourites are shortcuts: a service still lists everything it offers. A
    // search shows each match once.
    val starred = named.filter { it.value in favourites }
    val groups = (if (terms.isEmpty()) named else named - starred.toSet()).groupBy { it.provider }
    // Free models are a shortcut too, so a search leaves them to their service.
    val free = if (terms.isEmpty() && groups.size > 1) named.filter { it.free } else emptyList()
    val freeGroup = ModelGroup(FREE_GROUP, free, open = FREE_GROUP in openProviders)
    return ModelChoiceList(
        auto = auto,
        favourites = starred,
        groups = listOf(freeGroup).filter { free.isNotEmpty() } + groups.map { (provider, options) ->
            ModelGroup(
                provider = provider,
                models = options,
                open = terms.isNotEmpty() || groups.size == 1 || provider in openProviders,
            )
        },
    )
}

@Composable
internal fun ModelChoices(
    models: List<ModelOptionDto>,
    selectedValue: String,
    favourites: List<String>,
    openProviders: List<String>,
    onSelect: (String) -> Unit,
    onToggleFavourite: (String) -> Unit,
    onToggleProvider: (String) -> Unit,
) {
    if (models.isEmpty()) {
        SheetNote("Models appear here once your computer is connected.")
        return
    }
    var query by rememberSaveable { mutableStateOf("") }
    var shownInFull by remember { mutableStateOf(emptySet<String>()) }
    val list = remember(models, query, favourites, openProviders) {
        arrangeModels(models, query, favourites, openProviders)
    }

    OutlinedTextField(
        value = query,
        onValueChange = { query = it },
        placeholder = { Text("Search models") },
        singleLine = true,
        shape = RoundedCornerShape(18.dp),
        leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
        trailingIcon = if (query.isEmpty()) {
            null
        } else {
            {
                IconButton(onClick = { query = "" }) {
                    Icon(Icons.Rounded.Close, contentDescription = "Clear search")
                }
            }
        },
        modifier = Modifier.fillMaxWidth(),
    )
    if (list.isEmpty) SheetNote("No models match “${query.trim()}”.")

    @Composable
    fun ModelRow(option: ModelOptionDto, subtitle: String? = null) {
        val favourite = option.value in favourites
        GroupRow(
            title = option.label,
            subtitle = subtitle,
            selected = option.value == selectedValue,
            onClick = { onSelect(option.value) },
            trailing = if (option.isAuto()) {
                null
            } else {
                {
                    IconButton(onClick = { onToggleFavourite(option.value) }) {
                        Icon(
                            imageVector = if (favourite) Icons.Rounded.Star else Icons.Rounded.StarBorder,
                            contentDescription = if (favourite) {
                                "Remove ${option.label} from favourites"
                            } else {
                                "Add ${option.label} to favourites"
                            },
                            tint = if (favourite) {
                                MaterialTheme.colorScheme.primary
                            } else {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            },
                        )
                    }
                }
            },
        )
    }

    if (list.auto.isNotEmpty()) {
        GroupPanel { for (option in list.auto) ModelRow(option) }
    }
    if (list.favourites.isNotEmpty()) {
        SectionLabel("Favourites", modifier = Modifier.padding(start = 6.dp, end = 6.dp, top = 6.dp))
        GroupPanel { for (option in list.favourites) ModelRow(option, subtitle = option.provider) }
    }
    for (group in list.groups) {
        GroupPanel {
            val fixed = query.isNotBlank() || list.groups.size == 1
            GroupRow(
                title = group.provider,
                value = if (group.models.size == 1) "1 model" else "${group.models.size} models",
                trailing = if (fixed) {
                    null
                } else {
                    {
                        Icon(
                            imageVector = if (group.open) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                modifier = Modifier.semantics {
                    if (!fixed) stateDescription = if (group.open) "Open" else "Closed"
                },
                onClick = if (fixed) null else ({ onToggleProvider(group.provider) }),
            )
            if (group.open && group.provider == FREE_GROUP) {
                SheetNote(
                    "No charge, but there are daily limits. The companies behind OpenRouter’s free " +
                        "models may keep or train on what you type, so avoid anything private.",
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                )
            }
            if (group.open) {
                val shown = if (group.provider in shownInFull) {
                    group.models
                } else {
                    group.models.take(FIRST_FROM_PROVIDER)
                }
                for (option in shown) {
                    ModelRow(option, subtitle = if (group.provider == FREE_GROUP) option.provider else null)
                }
                if (shown.size < group.models.size) {
                    GroupRow(
                        title = "Show ${group.models.size - shown.size} more",
                        titleColor = MaterialTheme.colorScheme.primary,
                        onClick = { shownInFull = shownInFull + group.provider },
                    )
                }
            }
        }
    }
}
