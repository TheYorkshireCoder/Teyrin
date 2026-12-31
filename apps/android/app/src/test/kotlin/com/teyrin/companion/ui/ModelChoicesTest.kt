package com.teyrin.companion.ui

import com.teyrin.companion.data.ModelOptionDto
import com.teyrin.companion.data.OkHttpDirectAiClient
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelChoicesTest {
    private fun model(provider: String, id: String) =
        ModelOptionDto("$provider|$id", provider, id, id, provider)

    private val models = listOf(
        ModelOptionDto("auto", "auto", null, "Auto", "Auto"),
        model("Teyrin plan", "deepseek-v4.1-flash"),
        model("Teyrin plan", "glm-5.3"),
        model("OpenRouter", "mistralai/mistral-5-flash"),
        model("OpenRouter", "deepseek/deepseek-v4.1-flash"),
    )

    @Test
    fun `services start closed and open one at a time`() {
        val list = arrangeModels(models, "", emptyList(), listOf("OpenRouter"))
        assertEquals(listOf("auto"), list.auto.map { it.value })
        assertEquals(listOf("Teyrin plan", "OpenRouter"), list.groups.map { it.provider })
        assertEquals(listOf(false, true), list.groups.map { it.open })
    }

    @Test
    fun `favourites come first and stay listed under their service`() {
        val list = arrangeModels(models, "", listOf("Teyrin plan|glm-5.3", "gone|model"), emptyList())
        assertEquals(listOf("glm-5.3"), list.favourites.map { it.label })
        assertEquals(2, list.groups.first().models.size)
    }

    @Test
    fun `a search opens every service and shows each match once`() {
        val list = arrangeModels(models, " DeepSeek flash ", listOf("Teyrin plan|deepseek-v4.1-flash"), emptyList())
        assertTrue(list.auto.isEmpty())
        assertEquals(1, list.favourites.size)
        assertEquals(listOf("OpenRouter"), list.groups.map { it.provider })
        assertTrue(list.groups.all { it.open })
        assertTrue(arrangeModels(models, "zzz", emptyList(), emptyList()).isEmpty)
        assertFalse(list.isEmpty)
    }

    @Test
    fun `free models get a section of their own, before every service`() {
        val free = model("OpenRouter", "z-ai/glm-5.3:free").copy(free = true)
        val list = arrangeModels(models + free, "", emptyList(), emptyList())
        assertEquals(listOf(FREE_GROUP, "Teyrin plan", "OpenRouter"), list.groups.map { it.provider })
        assertEquals(listOf(free), list.groups.first().models)
        assertFalse(list.groups.first().open)
        assertTrue(arrangeModels(models + free, "", emptyList(), listOf(FREE_GROUP)).groups.first().open)
        // A search shows each one once, under its service.
        assertEquals(listOf("OpenRouter"), arrangeModels(models + free, "free", emptyList(), emptyList()).groups.map { it.provider })
        // The computer sends the same mark.
        val sent = Json.decodeFromString<ModelOptionDto>(
            """{"value":"openrouter|a:free","routeId":"openrouter","modelId":"a:free","label":"a","provider":"OpenRouter","local":false,"free":true}""",
        )
        assertTrue(sent.free)
    }

    @Test
    fun `the phone offers OpenRouter's free models, and never picks one itself`() {
        val found = OkHttpDirectAiClient.parseOpenRouterFreeModels(
            """{"data":[{"id":"z-ai/glm-5.3:free","name":"Z.ai: GLM 5.3 (free)"},{"id":"z-ai/glm-5.3","name":"GLM"},
                {"id":"scaledown/toolcall:free","name":"Toolcall"},{"id":"bad id:free"},{"name":"none"},7,
                {"id":"a/b:free"}]}""",
        )
        assertEquals(listOf("z-ai/glm-5.3:free", "a/b:free"), found.map { it.modelId })
        assertEquals("Z.ai: GLM 5.3 (free)", found.first().label)
        assertEquals("openrouter" to "z-ai/glm-5.3:free", OkHttpDirectAiClient.parseDirectModelValue(found.first().value))

        val listed = OkHttpDirectAiClient.buildAvailableDirectModels(null, false, false, setOf("openrouter"), found)
        assertFalse(listed.first().free)
        assertTrue(listed.any { it.modelId == "openrouter/auto" && !it.free })
        assertEquals(listOf("openrouter/free", "z-ai/glm-5.3:free", "a/b:free"), listed.filter { it.free }.map { it.modelId })
        // Photos are never offered to one.
        assertTrue(listed.filter { it.free }.none { OkHttpDirectAiClient.directRouteCapabilities("openrouter", it.modelId!!).supportsImages })
        assertTrue(OkHttpDirectAiClient.buildAvailableDirectModels(null, false, false, setOf("openai"), found).none { it.free })
    }

    @Test
    fun `a single service needs no opening`() {
        assertTrue(arrangeModels(models.take(3), "", emptyList(), emptyList()).groups.single().open)
    }
}
