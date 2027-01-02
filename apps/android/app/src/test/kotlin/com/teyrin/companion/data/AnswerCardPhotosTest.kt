package com.teyrin.companion.data

import com.teyrin.companion.ui.parseProductCards
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AnswerCardPhotosTest {
    private val reply = """
        Here are some ideas.

        ```teyrin-cards
        {"kind":"collection","title":"Snacks","items":[
          {"title":"Apple slices","subtitle":"Fresh","details":["Method: slice"],"imageQuery":"apple slices"},
          {"title":"Apple again","imageQuery":"apple slices"},
          {"title":"Private","imageQuery":"my husband's medical details"},
          {"title":"Injected","image":{"url":"https://upload.wikimedia.org/bad.png"}}
        ]}
        ```

        ```teyrin-cards
        {"kind":"picks","items":[{"title":"Kettle","url":"https://shop.example/k","imageQuery":"kettle"}]}
        ```
    """.trimIndent()

    @Test
    fun requestsAreGeneralSafeAndDeduplicated() {
        val requests = AnswerCardPhotos.requests(reply)
        assertEquals(listOf("apple slices"), requests.map { it.query })
        assertTrue(AnswerCardPhotos.isSafeQuery("family trail walks"))
        assertFalse(AnswerCardPhotos.isSafeQuery("my husband's medical details"))
        assertFalse(AnswerCardPhotos.isSafeQuery("12 High Street NE1 4ST"))
        assertFalse(AnswerCardPhotos.isSafeQuery("https://example.com/private"))
    }

    @Test
    fun everydayPromptCoversGeneralCollectionsWithoutRequiringMedia() {
        val guidance = MobileCloudResearch.buildEverydayChatSystemPrompt(
            hasTools = true,
            allowImageGeneration = false,
        )
        assertTrue(guidance.contains("quick facts stay concise prose"))
        assertTrue(guidance.contains("\"kind\":\"collection\""))
        assertTrue(guidance.contains("short generic public subject"))
        assertTrue(guidance.contains("answer must work without it"))
    }

    @Test
    fun rebuildDiscardsInjectedMediaAndOnlyAddsValidatedPhotos() {
        val photo = CloudSearchImageItem(
            url = "https://upload.wikimedia.org/fruit.png",
            alt = "Apple slices",
            sourceTitle = "Apple",
            sourceUrl = "https://en.wikipedia.org/wiki/Apple",
            attribution = "Wikimedia Commons",
        )
        val rebuilt = AnswerCardPhotos.rebuild(
            reply,
            mapOf(
                "apple slices" to photo,
                "injected" to CloudSearchImageItem("https://attacker.example/tracking.png"),
                "kettle" to photo,
            ),
        )
        assertFalse(rebuilt.contains("imageQuery"))
        assertFalse(rebuilt.contains("bad.png"))
        assertFalse(rebuilt.contains("attacker.example"))
        assertFalse(rebuilt.contains("schemaVersion"))
        assertTrue(rebuilt.contains("photosResolved"))
        assertTrue(rebuilt.contains("Method: slice"))

        val blocks = Regex("```teyrin-cards\\n([\\s\\S]*?)```").findAll(rebuilt).toList()
        val collection = parseProductCards(blocks[0].groupValues[1], trustedMedia = true)!!
        assertEquals("https://upload.wikimedia.org/fruit.png", collection.items[0].image?.url)
        assertEquals("apple slices", collection.items[0].image?.query)
        assertNull(collection.items[1].image)
        assertNull(collection.items[2].image)
        assertNull(collection.items[3].image)
        val picks = parseProductCards(blocks[1].groupValues[1], trustedMedia = true)!!
        assertNull(picks.items[0].url)
        assertNull(picks.items[0].image)
    }
}
