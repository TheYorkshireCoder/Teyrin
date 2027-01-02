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
          {"title":"Banana and oat muffins","subtitle":"Fresh","details":["Method: bake 18 minutes"],"imageQuery":"banana oat muffins"},
          {"title":"Muffins again","imageQuery":"banana oat muffins"},
          {"title":"Sweet potato wedges","subtitle":"Air-fried","imageQuery":"sweet potato wedges"},
          {"title":"Private","imageQuery":"my husband's medical details"},
          {"title":"Personal name","imageQuery":"maeve snacks"},
          {"title":"Possessive","imageQuery":"Maeve's yoghurt bites"},
          {"title":"Injected","image":{"url":"https://upload.wikimedia.org/bad.png"}}
        ]}
        ```

        ```teyrin-cards
        {"kind":"picks","items":[{"title":"Kettle","url":"https://shop.example/k","imageQuery":"kettle"}]}
        ```
    """.trimIndent()

    @Test
    fun requestsAllowAnyGenericPublicSubjectAndBlockPersonalOrPrivateQueries() {
        val blocked = AnswerCardPhotos.extractPersonalBlockedTokens(
            memoryTexts = listOf(
                "Your daughters are called Maeve and Etta.",
                "Your wife is called Jo.",
                "You live in Hexham.",
            ),
            projectNames = listOf("Garden Room Build", "Teyrin"),
        )
        assertTrue("maeve" in blocked)
        assertTrue("etta" in blocked)
        assertTrue("jo" in blocked)

        val requests = AnswerCardPhotos.requests(reply, blocked)
        assertEquals(listOf("banana oat muffins", "sweet potato wedges"), requests.map { it.query })

        for (safe in listOf(
            "banana oat muffins",
            "greek yoghurt berries",
            "mini pitta pizzas",
            "sourdough bread",
            "french press coffee",
            "tomato greenhouse",
            "cast iron skillet",
            "family trail walks",
        )) {
            assertTrue("Expected safe: $safe", AnswerCardPhotos.isSafeQuery(safe, blocked))
        }
        for (unsafe in listOf(
            "Maeve's yoghurt bites",
            "maeve snacks",
            "etta pasta",
            "jo birthday cake",
            "my husband's medical details",
            "12 High Street NE1 4ST",
            "https://example.com/private",
            "user@example.com",
            "Garden Room Build",
            "Teyrin",
        )) {
            assertFalse("Expected blocked: $unsafe", AnswerCardPhotos.isSafeQuery(unsafe, blocked))
        }
    }

    @Test
    fun everydayPromptCoversGeneralCollectionsForAnyTopicWithoutRequiringMedia() {
        val guidance = MobileCloudResearch.buildEverydayChatSystemPrompt(
            hasTools = true,
            allowImageGeneration = false,
        )
        assertTrue(guidance.contains("quick facts stay concise prose"))
        assertTrue(guidance.contains("\"kind\":\"collection\""))
        assertTrue(guidance.contains("generic public subject"))
        assertTrue(guidance.contains("answer stays complete without it"))
    }

    @Test
    fun rebuildDiscardsInjectedMediaAddsValidatedPhotosAndConvertsToReadableTextForSync() {
        val photo = CloudSearchImageItem(
            url = "https://upload.wikimedia.org/muffins.png",
            alt = "Banana oat muffins",
            sourceTitle = "Banana muffins",
            sourceUrl = "https://commons.wikimedia.org/wiki/File:Muffins.png",
            attribution = "Wikimedia Commons",
        )
        val blocked = AnswerCardPhotos.extractPersonalBlockedTokens(
            listOf("Your daughters are called Maeve and Etta."),
        )
        val rebuilt = AnswerCardPhotos.rebuild(
            reply = reply,
            photos = mapOf(
                "banana oat muffins" to photo,
                "injected" to CloudSearchImageItem("https://attacker.example/tracking.png"),
                "kettle" to photo,
            ),
            blockedPersonalTokens = blocked,
        )
        assertFalse(rebuilt.contains("imageQuery"))
        assertFalse(rebuilt.contains("bad.png"))
        assertFalse(rebuilt.contains("attacker.example"))
        assertFalse(rebuilt.contains("schemaVersion"))
        assertTrue(rebuilt.contains("photosResolved"))
        assertTrue(rebuilt.contains("Method: bake 18 minutes"))

        val blocks = Regex("```teyrin-cards\\n([\\s\\S]*?)```").findAll(rebuilt).toList()
        val collection = parseProductCards(blocks[0].groupValues[1], trustedMedia = true)!!
        assertEquals("https://upload.wikimedia.org/muffins.png", collection.items[0].image?.url)
        assertEquals("banana oat muffins", collection.items[0].image?.query)
        assertNull(collection.items[1].image)
        assertNull(collection.items[3].image)
        assertNull(collection.items[4].image)
        assertNull(collection.items[5].image)
        val picks = parseProductCards(blocks[1].groupValues[1], trustedMedia = true)!!
        assertNull(picks.items[0].url)
        assertNull(picks.items[0].image)

        val readable = AnswerCardPhotos.asReadableText(rebuilt)
        assertFalse(readable.contains("```teyrin-cards"))
        assertTrue(readable.contains("**Snacks**"))
        assertTrue(readable.contains("**Banana and oat muffins**"))
        assertTrue(readable.contains("- Method: bake 18 minutes"))
    }

    @Test
    fun `blocks sentence-start names and multi-word project phrases and matches desktop readable sync text`() {
        val blocked = AnswerCardPhotos.extractPersonalBlockedTokens(
            memoryTexts = listOf("Rosalind likes gardening."),
            projectNames = listOf("Juniper Vale"),
        )
        assertFalse(AnswerCardPhotos.isSafeQuery("juniper vale garden", blocked))
        assertFalse(AnswerCardPhotos.isSafeQuery("rosalind garden", blocked))
        assertFalse(AnswerCardPhotos.isSafeQuery("Juniper Vale", blocked))
        assertTrue(AnswerCardPhotos.isSafeQuery("banana bread", blocked))

        val rich = """
            ```teyrin-cards
            {"kind":"collection","title":"Ideas","items":[{"title":"Toast","subtitle":"With jam"},{"title":"Muffins","subtitle":"With berries"}],"photosResolved":true}
            ```
        """.trimIndent()
        assertEquals(
            "**Ideas**\n\n**Toast**\n\nWith jam\n\n**Muffins**\n\nWith berries",
            AnswerCardPhotos.asReadableText(rich),
        )
    }
}
