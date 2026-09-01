package io.github.mobileaidev.aiappbridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NativePageSummaryTest {
    @Test
    fun compactSummaryKeepsHeadAndTailControlsWithoutMaterializingTheTree() {
        val accumulator = NativePageSummaryAccumulator(
            maxCoreElements = 4,
            maxContentBlocks = 2,
            maxTextCharacters = 80,
            maxTextBlockCharacters = 40,
        )
        repeat(200) { index ->
            accumulator.visitNode(structure(index))
            accumulator.offer(element(index, role = "button", actionable = true, text = "button-$index"))
        }

        val result = accumulator.finish("ArticleActivity", "org.wikipedia", 1, 1_000L)
        val elements = result.getJSONArray("elements")

        assertEquals(4, elements.length())
        assertEquals("button-0", elements.getJSONObject(0).getString("label"))
        assertEquals("button-199", elements.getJSONObject(3).getString("label"))
        assertEquals(200, result.getInt("nodeCount"))
        assertEquals(196, result.getInt("omittedElementCount"))
        assertTrue(result.getBoolean("truncated"))
        assertTrue(result.toString().toByteArray().size < 4 * 1024)
    }

    @Test
    fun secureInputNeverContributesItsValueToTheWireOrGeneration() {
        fun summary(secret: String): String {
            val accumulator = NativePageSummaryAccumulator(4, 2, 80, 40)
            accumulator.visitNode(structure(1))
            accumulator.offer(
                element(1, role = "textbox", actionable = true, text = secret).copy(
                    label = "id/password",
                    contentDescription = secret,
                    resourceId = "id/password",
                    secure = true,
                ),
            )
            return accumulator.finish("LoginActivity", "org.example", 1, 1_000L).toString()
        }

        val first = summary("first-secret")
        val second = summary("second-secret")
        assertFalse(first.contains("first-secret"))
        assertFalse(second.contains("second-secret"))
        assertEquals(first, second)
    }

    @Test
    fun semanticChangeChangesGenerationWhileTimestampDoesNot() {
        fun summary(text: String, timestampMs: Long): String {
            val accumulator = NativePageSummaryAccumulator(4, 2, 80, 40)
            accumulator.visitNode(structure(1))
            accumulator.offer(element(1, role = "text", actionable = false, text = text))
            return accumulator.finish("ArticleActivity", "org.wikipedia", 1, timestampMs)
                .getString("generation")
        }

        assertEquals(summary("stable", 1_000L), summary("stable", 9_000L))
        assertNotEquals(summary("before", 1_000L), summary("after", 1_000L))
    }

    @Test
    fun structuralViewChangeChangesGenerationWhenThereAreNoSemanticElements() {
        fun summary(selected: Boolean): String {
            val accumulator = NativePageSummaryAccumulator(4, 2, 80, 40)
            accumulator.visitNode(
                NativePageSummaryStructure(
                    key = "native:0:0",
                    className = "androidx.compose.ui.platform.AndroidComposeView",
                    resourceId = null,
                    visible = true,
                    enabled = true,
                    clickable = false,
                    focusable = false,
                    focused = false,
                    selected = selected,
                    bounds = NativePageSummaryBounds(0, 0, 1080, 1920),
                ),
            )
            return accumulator.finish("ArticleActivity", "org.wikipedia", 1, 1_000L).toString()
        }

        val unselected = summary(selected = false)
        val selected = summary(selected = true)

        assertNotEquals(unselected, selected)
        assertFalse(unselected.contains("sha256:e3b0c44298fc1c149afbf4c8"))
        assertTrue(unselected.contains("\"elements\":[]"))
    }

    @Test
    fun emptySemanticProjectionSignalsAccessibilityFallbackWithZeroCoverage() {
        val accumulator = NativePageSummaryAccumulator(4, 2, 80, 40)
        accumulator.visitNode(structure(0))

        val result = accumulator.finish("ArticleActivity", "org.wikipedia", 1, 1_000L)

        assertEquals(0, result.getInt("semanticNodeCount"))
        assertEquals(0.0, result.getDouble("semanticCoverage"), 0.0)
        assertTrue(result.getBoolean("requiresAccessibilityFallback"))
    }

    @Test
    fun accessibilitySemanticsContributeToCoverageAndClearFallback() {
        val accumulator = NativePageSummaryAccumulator(4, 2, 80, 40)
        accumulator.visitNode(structure(0))
        accumulator.recordAccessibilityProvider(traversalSupported = true)
        accumulator.visitAccessibilityNode(structure(1))
        accumulator.offer(
            element(1, role = "button", actionable = true, text = "Open article"),
            source = NativePageSummarySource.ACCESSIBILITY,
        )

        val result = accumulator.finish("ArticleActivity", "org.wikipedia", 1, 1_000L)

        assertEquals(1, result.getInt("accessibilityProviderCount"))
        assertEquals(1, result.getInt("accessibilityNodeCount"))
        assertEquals(1, result.getInt("accessibilitySemanticNodeCount"))
        assertEquals(0.5, result.getDouble("semanticCoverage"), 0.0)
        assertFalse(result.getBoolean("requiresAccessibilityFallback"))
    }

    @Test
    fun queryBudgetsAreBoundedAndRawTreeIsOptIn() {
        val defaults = NativePageSummaryQuery.from(emptyMap())
        assertEquals(24, defaults.maxCoreElements)
        assertFalse(defaults.includeRawTree)

        val bounded = NativePageSummaryQuery.from(
            mapOf(
                "maxCoreElements" to "9999",
                "maxContentBlocks" to "1",
                "maxTextCharacters" to "not-a-number",
                "includeRawTree" to "true",
            ),
        )
        assertEquals(64, bounded.maxCoreElements)
        assertEquals(2, bounded.maxContentBlocks)
        assertEquals(800, bounded.maxTextCharacters)
        assertTrue(bounded.includeRawTree)
    }

    @Test
    fun repeatedResourceIdsResolveOnlyOncePerSummaryIncludingMissingNames() {
        var calls = 0
        val missingId = 0x7f010001
        val knownId = 0x7f010002
        val cache = NativeResourceNameCache { id ->
            calls += 1
            if (id == knownId) "org.example:id/title" else null
        }

        repeat(20) {
            assertEquals(null, cache.nameFor(missingId))
            assertEquals("org.example:id/title", cache.nameFor(knownId))
        }
        assertEquals(null, cache.nameFor(-1))

        assertEquals(2, calls)
    }

    private fun element(
        index: Int,
        role: String,
        actionable: Boolean,
        text: String,
    ): NativePageSummaryElement {
        return NativePageSummaryElement(
            id = "native-0-$index",
            key = "native:0:$index",
            label = text,
            text = text,
            contentDescription = null,
            resourceId = "id/$index",
            className = if (role == "button") "android.widget.Button" else "android.widget.TextView",
            role = role,
            enabled = true,
            clickable = actionable,
            editable = role == "textbox",
            actionable = actionable,
            secure = false,
            bounds = NativePageSummaryBounds(0, index * 10, 100, index * 10 + 10),
        )
    }

    private fun structure(index: Int): NativePageSummaryStructure {
        return NativePageSummaryStructure(
            key = "native:0:$index",
            className = "android.view.View",
            resourceId = null,
            visible = true,
            enabled = true,
            clickable = false,
            focusable = false,
            focused = false,
            selected = false,
            bounds = NativePageSummaryBounds(0, index * 10, 100, index * 10 + 10),
        )
    }
}
