package io.github.mobileaidev.aiappbridge.android

import org.json.JSONArray
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.ArrayDeque

internal val nativePageSummaryWhitespace = Regex("\\s+")

internal data class NativePageSummaryQuery(
    val maxCoreElements: Int,
    val maxContentBlocks: Int,
    val maxTextCharacters: Int,
    val maxTextBlockCharacters: Int,
    val includeRawTree: Boolean,
) {
    companion object {
        fun from(query: Map<String, String>): NativePageSummaryQuery {
            return NativePageSummaryQuery(
                maxCoreElements = bounded(query["maxCoreElements"], fallback = 24, min = 2, max = 64),
                maxContentBlocks = bounded(query["maxContentBlocks"], fallback = 8, min = 2, max = 32),
                maxTextCharacters = bounded(query["maxTextCharacters"], fallback = 800, min = 64, max = 4_000),
                maxTextBlockCharacters = bounded(query["maxTextBlockCharacters"], fallback = 240, min = 32, max = 500),
                includeRawTree = query["includeRawTree"]?.equals("true", ignoreCase = true) == true,
            )
        }

        private fun bounded(value: String?, fallback: Int, min: Int, max: Int): Int {
            return value?.toIntOrNull()?.coerceIn(min, max) ?: fallback
        }
    }
}

internal data class NativePageSummaryBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
)

/** Structural state only. Text is intentionally absent so secure values cannot enter generation. */
internal data class NativePageSummaryStructure(
    val key: String,
    val className: String,
    val resourceId: String?,
    val visible: Boolean,
    val enabled: Boolean,
    val clickable: Boolean,
    val focusable: Boolean,
    val focused: Boolean,
    val selected: Boolean,
    val bounds: NativePageSummaryBounds,
)

internal data class NativePageSummaryElement(
    val id: String,
    val key: String,
    val label: String,
    val text: String?,
    val contentDescription: String?,
    val resourceId: String?,
    val className: String,
    val role: String,
    val enabled: Boolean,
    val clickable: Boolean,
    val editable: Boolean,
    val actionable: Boolean,
    val secure: Boolean,
    val bounds: NativePageSummaryBounds,
) {
    val core: Boolean
        get() = actionable || role in coreRoles

    companion object {
        private val coreRoles = setOf(
            "button", "link", "textbox", "switch", "checkbox", "radio", "tab", "menuitem", "slider",
        )
    }
}

internal enum class NativePageSummarySource {
    VIEW,
    ACCESSIBILITY,
}

internal class NativeResourceNameCache(
    private val resolve: (Int) -> String?,
) {
    private val names = HashMap<Int, String?>()

    fun nameFor(id: Int): String? {
        if (!isPackagedResourceId(id)) return null
        if (names.containsKey(id)) return names[id]
        return resolve(id).also { names[id] = it }
    }
}

/**
 * Bounded, device-side semantic projection for the decision page-summary path.
 *
 * The accumulator hashes every visited node's bounded structural state and all
 * semantic state, but retains only a head/tail sample of controls and text. It
 * therefore never materializes or serializes the complete View tree just to
 * create a compact Agent observation.
 */
internal class NativePageSummaryAccumulator(
    maxCoreElements: Int,
    maxContentBlocks: Int,
    maxTextCharacters: Int,
    maxTextBlockCharacters: Int,
) {
    private val controls = HeadTailSample<NativePageSummaryElement>(maxCoreElements)
    private val content = HeadTailSample<NativePageSummaryElement>(maxContentBlocks)
    private val perBlockTextLimit = minOf(
        maxTextBlockCharacters,
        maxOf(1, maxTextCharacters / maxOf(1, maxContentBlocks)),
    )
    private val digest = MessageDigest.getInstance("SHA-256")
    private var semanticNodeCount = 0
    private var accessibilitySemanticNodeCount = 0
    private var totalNodeCount = 0
    private var accessibilityNodeCount = 0
    private var accessibilityProviderCount = 0
    private var accessibilityTraversalIncomplete = false

    init {
        require(maxCoreElements >= 2) { "maxCoreElements must be at least 2" }
        require(maxContentBlocks >= 2) { "maxContentBlocks must be at least 2" }
        require(maxTextCharacters >= 1) { "maxTextCharacters must be positive" }
        require(maxTextBlockCharacters >= 1) { "maxTextBlockCharacters must be positive" }
    }

    fun visitNode(structure: NativePageSummaryStructure) {
        totalNodeCount += 1
        updateStructureDigest("view-structure", structure)
    }

    fun recordAccessibilityProvider(traversalSupported: Boolean) {
        accessibilityProviderCount += 1
        if (!traversalSupported) accessibilityTraversalIncomplete = true
    }

    fun markAccessibilityTraversalIncomplete() {
        accessibilityTraversalIncomplete = true
    }

    fun visitAccessibilityNode(structure: NativePageSummaryStructure) {
        accessibilityNodeCount += 1
        updateStructureDigest("accessibility-structure", structure)
    }

    private fun updateStructureDigest(kind: String, structure: NativePageSummaryStructure) {
        updateDigest(
            listOf(
                kind,
                structure.key,
                structure.className,
                structure.resourceId.orEmpty(),
                structure.visible.toString(),
                structure.enabled.toString(),
                structure.clickable.toString(),
                structure.focusable.toString(),
                structure.focused.toString(),
                structure.selected.toString(),
                structure.bounds.left.toString(),
                structure.bounds.top.toString(),
                structure.bounds.right.toString(),
                structure.bounds.bottom.toString(),
            ),
        )
    }

    fun offer(
        element: NativePageSummaryElement,
        source: NativePageSummarySource = NativePageSummarySource.VIEW,
    ) {
        semanticNodeCount += 1
        if (source == NativePageSummarySource.ACCESSIBILITY) accessibilitySemanticNodeCount += 1
        updateDigest(element)
        val bounded = element.copy(
            label = (if (element.secure) element.resourceId ?: element.role else element.label)
                .take(if (element.core) 160 else perBlockTextLimit),
            text = if (element.secure) null else element.text?.take(perBlockTextLimit),
            contentDescription = if (element.secure) null else {
                element.contentDescription?.take(perBlockTextLimit)
            },
            resourceId = element.resourceId?.take(200),
            className = element.className.take(200),
        )
        if (bounded.core) controls.add(bounded) else content.add(bounded)
    }

    fun finish(
        activityClassName: String,
        packageName: String,
        windowCount: Int,
        observedAtMs: Long,
    ): JSONObject {
        val selected = controls.values() + content.values()
        val elements = JSONArray()
        selected.forEach { elements.put(it.toJson()) }
        val generation = digest.digest().joinToString("") { byte -> "%02x".format(byte) }.take(24)
        val observedNodeCount = totalNodeCount + accessibilityNodeCount
        val semanticCoverage = if (observedNodeCount == 0) {
            0.0
        } else {
            semanticNodeCount.toDouble() / observedNodeCount
        }
        return JSONObject()
            .put("ok", true)
            .put("source", "native-compact-runtime")
            .put("schemaVersion", 1)
            .put("generation", "sha256:$generation")
            .put("activity", activityClassName)
            .put("app", JSONObject().put("packageName", packageName))
            .put("elements", elements)
            .put("nodeCount", totalNodeCount)
            .put("semanticNodeCount", semanticNodeCount)
            .put("accessibilityProviderCount", accessibilityProviderCount)
            .put("accessibilityNodeCount", accessibilityNodeCount)
            .put("accessibilitySemanticNodeCount", accessibilitySemanticNodeCount)
            .put("accessibilityTraversalIncomplete", accessibilityTraversalIncomplete)
            .put("semanticCoverage", semanticCoverage)
            .put(
                "requiresAccessibilityFallback",
                (observedNodeCount > 0 && semanticNodeCount == 0) || accessibilityTraversalIncomplete,
            )
            .put("omittedElementCount", (semanticNodeCount - selected.size).coerceAtLeast(0))
            .put("truncated", semanticNodeCount > selected.size)
            .put("windowCount", windowCount)
            .put("updatedAtMs", observedAtMs)
    }

    private fun updateDigest(element: NativePageSummaryElement) {
        updateDigest(
            listOf(
                "element",
                element.key,
                element.role,
                element.resourceId.orEmpty(),
                if (element.secure) "[secure]" else element.text.orEmpty(),
                if (element.secure) "[secure]" else element.contentDescription.orEmpty(),
                element.enabled.toString(),
                element.clickable.toString(),
                element.editable.toString(),
                element.actionable.toString(),
                element.bounds.left.toString(),
                element.bounds.top.toString(),
                element.bounds.right.toString(),
                element.bounds.bottom.toString(),
            ),
        )
    }

    private fun updateDigest(values: List<String>) {
        values.forEach { value ->
            val bytes = value.toByteArray(StandardCharsets.UTF_8)
            digest.update((bytes.size ushr 24).toByte())
            digest.update((bytes.size ushr 16).toByte())
            digest.update((bytes.size ushr 8).toByte())
            digest.update(bytes.size.toByte())
            digest.update(bytes)
        }
    }
}

private class HeadTailSample<T>(private val limit: Int) {
    private val headLimit = maxOf(1, (limit * 2 + 2) / 3)
    private val tailLimit = maxOf(1, limit - headLimit)
    private val head = mutableListOf<T>()
    private val tail = ArrayDeque<T>()

    init {
        require(limit >= 2) { "limit must be at least 2" }
    }

    fun add(value: T) {
        if (head.size < headLimit) {
            head.add(value)
            return
        }
        tail.addLast(value)
        while (tail.size > tailLimit) tail.removeFirst()
    }

    fun values(): List<T> = head + tail.toList()
}

private fun NativePageSummaryElement.toJson(): JSONObject {
    return JSONObject()
        .put("id", id)
        .put("key", key)
        .put("label", label)
        .put("text", text ?: JSONObject.NULL)
        .put("contentDescription", contentDescription ?: JSONObject.NULL)
        .put("resourceId", resourceId ?: JSONObject.NULL)
        .put("className", className)
        .put("role", role)
        .put("enabled", enabled)
        .put("clickable", clickable)
        .put("editable", editable)
        .put("actionable", actionable)
        .put("secure", secure)
        .put("viewportVisibility", "visible")
        .put(
            "bounds",
            JSONObject()
                .put("left", bounds.left)
                .put("top", bounds.top)
                .put("right", bounds.right)
                .put("bottom", bounds.bottom),
        )
}
