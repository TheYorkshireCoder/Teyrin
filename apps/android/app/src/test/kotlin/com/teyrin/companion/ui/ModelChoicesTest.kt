package com.teyrin.companion.ui

import com.teyrin.companion.data.ModelOptionDto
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
    fun `a single service needs no opening`() {
        assertTrue(arrangeModels(models.take(3), "", emptyList(), emptyList()).groups.single().open)
    }
}
