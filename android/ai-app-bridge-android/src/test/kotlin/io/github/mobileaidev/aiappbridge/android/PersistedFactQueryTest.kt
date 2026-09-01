package io.github.mobileaidev.aiappbridge.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PersistedFactQueryTest {
    @Test
    fun capsLimitAndReturnsOpaqueCursor() {
        val reader = FakeReader(
            (1L..501L).map { sequence ->
                fact(sequence, SanitizedFactPayload.log(context(), JSONObject().put("index", sequence)))
            },
        )
        val response = PersistedFactQueryService(reader).query("logs", mapOf("limit" to "9999"))

        assertTrue(response.getBoolean("ok"))
        assertEquals(500, response.getInt("count"))
        assertTrue(response.getBoolean("hasMore"))
        assertTrue(response.getString("factCursor").isNotBlank())
        assertEquals("device-fact-store", response.getString("source"))
    }

    @Test
    fun returnedRecordKeepsPayloadAndAddsCanonicalFactMetadata() {
        val reader = FakeReader(
            listOf(
                fact(
                    17,
                    SanitizedFactPayload.log(
                        context(),
                        JSONObject().put("message", "ready").put("custom", 3),
                    ),
                ),
            ),
        )

        val response = PersistedFactQueryService(reader, cursorScope = "com.example.app:runtime-1")
            .query("logs", emptyMap())
        val item = response.getJSONArray("items").getJSONObject(0)
        val metadata = item.getJSONObject("_fact")

        assertEquals("ready", item.getString("message"))
        assertEquals(3, item.getInt("custom"))
        assertEquals(MobileFactPartition.APP_LOG.id, metadata.getInt("partitionId"))
        assertEquals(17L, metadata.getLong("sequence"))
        assertEquals("android:sha256:test:com.example.app", metadata.getString("targetKey"))
        assertEquals("android", metadata.getString("platform"))
        assertEquals("com.example.app", metadata.getJSONObject("app").getString("packageName"))
        assertEquals("runtime-1", metadata.getString("runtimeEpoch"))
        assertEquals("action-7", metadata.getString("actionId"))
        assertEquals(100L, metadata.getJSONObject("timestamps").getLong("occurredAtMs"))
        assertEquals(110L, metadata.getJSONObject("timestamps").getLong("observedAtMs"))
    }

    @Test
    fun cursorCannotBeReusedAcrossRuntimeScopes() {
        val reader = FakeReader(
            listOf(fact(1, SanitizedFactPayload.log(context(), JSONObject().put("message", "ready")))),
        )
        val first = PersistedFactQueryService(reader, cursorScope = "com.example.app:runtime-1")
            .query("logs", mapOf("limit" to "1"))

        val rebound = PersistedFactQueryService(reader, cursorScope = "com.example.app:runtime-2")
            .query("logs", mapOf("factCursor" to first.getString("factCursor")))

        assertFalse(rebound.getBoolean("ok"))
        assertEquals("invalid_fact_cursor", rebound.getString("error"))
    }

    @Test
    fun eventsMergeUiAndStateEventPartitionsAndCursorBindsFilters() {
        val reader = FakeReader(
            listOf(
                fact(1, SanitizedFactPayload.state(context(), JSONObject().put("key", "ignored-state"))),
                fact(
                    2,
                    SanitizedFactPayload.event(
                        context(),
                        "ui",
                        "ui.changed",
                        JSONObject().put("order", 2),
                    ),
                ),
                fact(
                    3,
                    SanitizedFactPayload.event(
                        context(),
                        "app",
                        "cart.updated",
                        JSONObject().put("order", 3),
                    ),
                ),
            ),
        )
        val service = PersistedFactQueryService(reader)
        val first = service.query(
            "events",
            mapOf("limit" to "1", "runtimeEpoch" to "runtime-1", "actionId" to "action-7"),
        )
        assertEquals("ui.changed", first.getJSONArray("items").getJSONObject(0).getString("name"))
        assertTrue(first.getBoolean("hasMore"))

        val second = service.query(
            "events",
            mapOf(
                "limit" to "1",
                "runtimeEpoch" to "runtime-1",
                "actionId" to "action-7",
                "factCursor" to first.getString("factCursor"),
            ),
        )
        assertEquals("cart.updated", second.getJSONArray("items").getJSONObject(0).getString("name"))

        val rebound = service.query(
            "events",
            mapOf("factCursor" to first.getString("factCursor"), "runtimeEpoch" to "other-runtime"),
        )
        assertFalse(rebound.getBoolean("ok"))
        assertEquals("invalid_fact_cursor", rebound.getString("error"))
    }

    @Test
    fun invalidCursorIsRejectedBeforeReading() {
        val reader = FakeReader(emptyList())
        val response = PersistedFactQueryService(reader).query(
            "network",
            mapOf("factCursor" to "not-base64"),
        )

        assertFalse(response.getBoolean("ok"))
        assertEquals("invalid_fact_cursor", response.getString("error"))
        assertEquals(0, reader.readCount)
    }

    @Test
    fun oversizedPayloadIsNotAllocatedOrRetried() {
        val reader = OversizedReader(2 * 1024 * 1024)
        val response = PersistedFactQueryService(reader, maxPayloadBytes = 1024 * 1024)
            .query("network", emptyMap())

        assertFalse(response.getBoolean("ok"))
        assertEquals("fact_payload_too_large", response.getString("error"))
        assertEquals(listOf(64 * 1024), reader.capacities)
    }

    @Test
    fun defaultQueryCanReadAnExistingPayloadLargerThanOneMiB() {
        val payload = SanitizedFactPayload.log(
            context(),
            JSONObject().put("message", "x".repeat(1_200_000)),
        )
        assertTrue(payload.bytes.size > 1024 * 1024)

        val response = PersistedFactQueryService(FakeReader(listOf(fact(1, payload))))
            .query("logs", emptyMap())

        assertTrue(response.getBoolean("ok"))
        assertEquals(1, response.getInt("count"))
    }

    @Test
    fun stalledReadReturnsResumablePartialPageWithinBound() {
        val started = System.nanoTime()
        val response = PersistedFactQueryService(
            reader = PersistedFactStoreReader { _, _, _ -> },
            timeoutMs = 20,
        ).query("state", emptyMap())
        val elapsedMs = (System.nanoTime() - started) / 1_000_000

        assertTrue(response.getBoolean("ok"))
        assertTrue(response.getBoolean("partial"))
        assertTrue(response.getBoolean("timedOut"))
        assertTrue(response.getBoolean("hasMore"))
        assertTrue(response.getString("factCursor").isNotBlank())
        assertTrue("timeout took $elapsedMs ms", elapsedMs < 500)
    }

    @Test
    fun sparseFilterTimeoutAdvancesCursorPastAlreadyScannedFacts() {
        val payload = SanitizedFactPayload.log(
            context(),
            JSONObject().put("message", "filtered-out"),
        )
        val seenAfterSequences = mutableListOf<Long>()
        val reader = PersistedFactStoreReader { cursor, _, completion ->
            seenAfterSequences += cursor.afterSequence
            if (cursor.afterSequence == 0L) {
                completion(
                    SegmentedFactStoreReadResult(
                        operation = SegmentedFactStoreOperationResult(SegmentedFactStoreResultCode.OK),
                        cursor = cursor.copy(afterSequence = 1, segmentId = 1, offset = 128),
                        record = SegmentedFactStoreRecord(
                            payload = payload.bytes,
                            payloadLength = payload.bytes.size,
                            partitionId = payload.partitionId,
                            flags = 0,
                            sequence = 1,
                            segmentId = 1,
                            frameOffset = 64,
                            gapFirstSequence = 0,
                            gapLastSequence = 0,
                        ),
                    ),
                )
            }
        }
        val service = PersistedFactQueryService(reader = reader, timeoutMs = 20)
        val filter = mapOf("runtimeEpoch" to "not-runtime-1")
        val first = service.query("logs", filter)
        val second = service.query(
            "logs",
            filter + ("factCursor" to first.getString("factCursor")),
        )

        assertTrue(first.getBoolean("partial"))
        assertTrue(second.getBoolean("partial"))
        assertEquals(listOf(0L, 1L, 1L), seenAfterSequences)
    }

    @Test
    fun evictionGapMarksCursorExpired() {
        val payload = SanitizedFactPayload.log(context(), JSONObject().put("message", "after-gap"))
        val reader = FakeReader(
            listOf(
                fact(10, payload).copy(gapFirstSequence = 1, gapLastSequence = 9),
            ),
        )

        val response = PersistedFactQueryService(reader).query("logs", emptyMap())

        assertTrue(response.getBoolean("cursorExpired"))
        assertEquals(1, response.getJSONArray("gap").length())
        assertEquals(1L, response.getJSONArray("gap").getJSONObject(0).getLong("firstSequence"))
        assertEquals(9L, response.getJSONArray("gap").getJSONObject(0).getLong("lastSequence"))
    }

    private fun context() = MobileFactEnvelopeContext(
        platform = "android",
        packageName = "com.example.app",
        bundleId = null,
        model = "test",
        deviceIdentity = "sha256:test",
        runtimeEpoch = "runtime-1",
        actionId = "action-7",
        occurredAtMs = 100,
        observedAtMs = 110,
    )

    private fun fact(sequence: Long, payload: SanitizedFactPayload) = FakeFact(
        sequence = sequence,
        partitionId = payload.partitionId,
        payload = payload.bytes,
    )

    private data class FakeFact(
        val sequence: Long,
        val partitionId: Int,
        val payload: ByteArray,
        val gapFirstSequence: Long = 0,
        val gapLastSequence: Long = 0,
    )

    private class FakeReader(facts: List<FakeFact>) : PersistedFactStoreReader {
        private val facts = facts.sortedBy { it.sequence }
        var readCount = 0

        override fun read(
            cursor: SegmentedFactStoreCursor,
            bufferCapacity: Int,
            completion: (SegmentedFactStoreReadResult) -> Unit,
        ) {
            readCount += 1
            val value = facts.firstOrNull {
                it.partitionId == cursor.partitionId && it.sequence > cursor.afterSequence
            }
            if (value == null) {
                completion(
                    SegmentedFactStoreReadResult(
                        operation = SegmentedFactStoreOperationResult(SegmentedFactStoreResultCode.END),
                        cursor = cursor,
                    ),
                )
                return
            }
            if (value.payload.size > bufferCapacity) {
                completion(
                    SegmentedFactStoreReadResult(
                        operation = SegmentedFactStoreOperationResult(
                            SegmentedFactStoreResultCode.BUFFER_TOO_SMALL,
                        ),
                        cursor = cursor,
                        requiredCapacity = value.payload.size,
                    ),
                )
                return
            }
            completion(
                SegmentedFactStoreReadResult(
                    operation = SegmentedFactStoreOperationResult(SegmentedFactStoreResultCode.OK),
                    cursor = cursor.copy(
                        afterSequence = value.sequence,
                        segmentId = 1,
                        offset = value.sequence * 8,
                    ),
                    record = SegmentedFactStoreRecord(
                        payload = value.payload,
                        payloadLength = value.payload.size,
                        partitionId = value.partitionId,
                        flags = 0,
                        sequence = value.sequence,
                        segmentId = 1,
                        frameOffset = value.sequence * 8,
                        gapFirstSequence = value.gapFirstSequence,
                        gapLastSequence = value.gapLastSequence,
                    ),
                ),
            )
        }
    }

    private class OversizedReader(private val required: Int) : PersistedFactStoreReader {
        val capacities = mutableListOf<Int>()

        override fun read(
            cursor: SegmentedFactStoreCursor,
            bufferCapacity: Int,
            completion: (SegmentedFactStoreReadResult) -> Unit,
        ) {
            capacities += bufferCapacity
            completion(
                SegmentedFactStoreReadResult(
                    operation = SegmentedFactStoreOperationResult(
                        SegmentedFactStoreResultCode.BUFFER_TOO_SMALL,
                    ),
                    cursor = cursor,
                    requiredCapacity = required,
                ),
            )
        }
    }
}
