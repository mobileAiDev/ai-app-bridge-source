package io.github.mobileaidev.aiappbridge.android

import org.json.JSONArray
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal fun interface PersistedFactStoreReader {
    fun read(
        cursor: SegmentedFactStoreCursor,
        bufferCapacity: Int,
        completion: (SegmentedFactStoreReadResult) -> Unit,
    )
}

internal class PersistedFactQueryService(
    private val reader: PersistedFactStoreReader,
    private val timeoutMs: Long = 500L,
    private val maxPayloadBytes: Int = 4 * 1024 * 1024,
    private val cursorScope: String = defaultCursorScope,
) {
    constructor(
        store: SegmentedFactStore,
        timeoutMs: Long = 500L,
        maxPayloadBytes: Int = 4 * 1024 * 1024,
        cursorScope: String = defaultCursorScope,
    ) : this(
        reader = PersistedFactStoreReader { cursor, capacity, completion ->
            store.read(cursor, capacity, completion)
        },
        timeoutMs = timeoutMs,
        maxPayloadBytes = maxPayloadBytes,
        cursorScope = cursorScope,
    )

    init {
        require(timeoutMs > 0) { "timeoutMs must be positive" }
        require(maxPayloadBytes >= initialBufferBytes) {
            "maxPayloadBytes must be at least $initialBufferBytes"
        }
        require(cursorScope.isNotBlank()) { "cursorScope must not be blank" }
    }

    fun query(type: String, query: Map<String, String>): JSONObject {
        val descriptor = Descriptor.forType(type)
            ?: return error(type, "invalid_fact_query", "unsupported persisted fact stream")
        val filter = try {
            Filter.from(query)
        } catch (failure: QueryFailure) {
            return error(type, failure.code, failure.message ?: failure.code)
        }
        val binding = filter.binding(type, cursorScope)
        val positions = try {
            decodeCursor(query["factCursor"], descriptor, binding)
        } catch (failure: Throwable) {
            return error(type, "invalid_fact_cursor", "factCursor is invalid for this query")
        }
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        val ended = mutableSetOf<Int>()
        val items = JSONArray()
        val gaps = linkedMapOf<String, JSONObject>()
        var timedOut = false

        try {
            queryLoop@ while (items.length() < filter.limit && ended.size < descriptor.partitions.size) {
                val candidates = mutableListOf<Candidate>()
                for (partitionId in descriptor.partitions) {
                    if (partitionId in ended) continue
                    when (
                        val next = findNext(
                            descriptor = descriptor,
                            filter = filter,
                            partitionId = partitionId,
                            cursor = requireNotNull(positions[partitionId]),
                            deadlineNanos = deadlineNanos,
                        )
                    ) {
                        is Next.End -> {
                            positions[partitionId] = next.cursor
                            next.gaps.forEach { rememberGap(gaps, it) }
                            ended += partitionId
                        }
                        is Next.Match -> candidates += next.candidate
                        is Next.Budget -> {
                            candidates.forEach { candidate ->
                                positions[candidate.partitionId] = candidate.before
                                candidate.gaps.forEach { rememberGap(gaps, it) }
                            }
                            positions[partitionId] = next.cursor
                            next.gaps.forEach { rememberGap(gaps, it) }
                            timedOut = true
                            break@queryLoop
                        }
                    }
                }
                if (candidates.isEmpty()) continue
                val chosen = candidates.minByOrNull { it.record.sequence } ?: break
                for (candidate in candidates) {
                    candidate.gaps.forEach { rememberGap(gaps, it) }
                    positions[candidate.partitionId] = if (candidate === chosen) {
                        candidate.after
                    } else {
                        candidate.before
                    }
                }
                items.put(chosen.item)
            }
        } catch (failure: QueryFailure) {
            return error(type, failure.code, failure.message ?: failure.code)
        }

        val gapArray = JSONArray()
        gaps.values.forEach(gapArray::put)
        return JSONObject()
            .put("ok", true)
            .put("type", type)
            .put("items", items)
            .put("count", items.length())
            .put("source", "device-fact-store")
            .put("factCursor", encodeCursor(descriptor, binding, positions))
            .put("hasMore", timedOut || (items.length() >= filter.limit && ended.size < descriptor.partitions.size))
            .put("partial", timedOut)
            .put("timedOut", timedOut)
            .put("gap", gapArray)
            .put("cursorExpired", gaps.isNotEmpty())
            .put("updatedAtMs", System.currentTimeMillis())
    }

    private fun findNext(
        descriptor: Descriptor,
        filter: Filter,
        partitionId: Int,
        cursor: SegmentedFactStoreCursor,
        deadlineNanos: Long,
    ): Next {
        var current = cursor
        val gaps = mutableListOf<Gap>()
        while (true) {
            val before = current
            val result = try {
                readAdaptive(current, deadlineNanos)
            } catch (failure: QueryFailure) {
                if (failure.code == "fact_store_timeout") return Next.Budget(current, gaps)
                throw failure
            }
            when (result.operation.code) {
                SegmentedFactStoreResultCode.END -> return Next.End(result.cursor, gaps)
                SegmentedFactStoreResultCode.OK -> Unit
                SegmentedFactStoreResultCode.CLOSED -> throw QueryFailure(
                    "fact_store_unavailable",
                    "device fact store is closed",
                )
                else -> throw QueryFailure(
                    "fact_store_read_failed",
                    result.operation.message.ifBlank { "fact store read failed (${result.operation.code})" },
                )
            }
            val record = result.record ?: throw QueryFailure(
                "fact_store_read_failed",
                "fact store returned no record",
            )
            val gap = Gap.from(record)
            if (gap != null) gaps += gap
            val decoded = decodeFact(record.payload)
            if (decoded == null) {
                current = result.cursor
                continue
            }
            if (decoded.stream != descriptor.stream || !filter.matches(decoded.envelope)) {
                current = result.cursor
                continue
            }
            return Next.Match(
                Candidate(
                    partitionId = partitionId,
                    before = before,
                    after = result.cursor,
                    record = record,
                    item = decoded.withFactMetadata(record),
                    gaps = gaps,
                ),
            )
        }
    }

    private fun readAdaptive(
        cursor: SegmentedFactStoreCursor,
        deadlineNanos: Long,
    ): SegmentedFactStoreReadResult {
        var capacity = initialBufferBytes
        while (true) {
            val result = awaitRead(cursor, capacity, deadlineNanos)
            if (result.operation.code != SegmentedFactStoreResultCode.BUFFER_TOO_SMALL) {
                return result
            }
            val required = result.requiredCapacity
            if (required <= capacity || required > maxPayloadBytes) {
                throw QueryFailure(
                    "fact_payload_too_large",
                    "persisted fact payload requires $required bytes",
                )
            }
            capacity = required
        }
    }

    private fun awaitRead(
        cursor: SegmentedFactStoreCursor,
        capacity: Int,
        deadlineNanos: Long,
    ): SegmentedFactStoreReadResult {
        val remaining = deadlineNanos - System.nanoTime()
        if (remaining <= 0) throw QueryFailure("fact_store_timeout", "fact store query timed out")
        val latch = CountDownLatch(1)
        val value = AtomicReference<SegmentedFactStoreReadResult>()
        reader.read(cursor, capacity) {
            value.compareAndSet(null, it)
            latch.countDown()
        }
        val completed = try {
            latch.await(remaining, TimeUnit.NANOSECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        if (!completed) throw QueryFailure("fact_store_timeout", "fact store query timed out")
        return value.get() ?: throw QueryFailure("fact_store_read_failed", "fact store returned no result")
    }

    private fun decodeFact(bytes: ByteArray): DecodedFact? {
        return try {
            val envelope = JSONObject(String(bytes, StandardCharsets.UTF_8))
            val payload = envelope.optJSONObject("payload") ?: return null
            val stream = payload.optString("stream", "")
            val record = payload.optJSONObject("record") ?: return null
            DecodedFact(envelope, stream, record)
        } catch (_: Throwable) {
            null
        }
    }

    private fun DecodedFact.withFactMetadata(stored: SegmentedFactStoreRecord): JSONObject {
        val metadata = JSONObject()
            .put("partitionId", stored.partitionId)
            .put("sequence", stored.sequence)
            .put("segmentId", stored.segmentId)
            .put("frameOffset", stored.frameOffset)
            .put("targetKey", envelope.opt("targetKey") ?: JSONObject.NULL)
            .put("platform", envelope.opt("platform") ?: JSONObject.NULL)
            .put("app", envelope.optJSONObject("app") ?: JSONObject.NULL)
            .put("runtimeEpoch", envelope.opt("runtimeEpoch") ?: JSONObject.NULL)
            .put("actionId", envelope.opt("actionId") ?: JSONObject.NULL)
            .put("timestamps", envelope.optJSONObject("timestamps") ?: JSONObject.NULL)
        return JSONObject(record.toString()).put("_fact", metadata)
    }

    private fun decodeCursor(
        encoded: String?,
        descriptor: Descriptor,
        binding: String,
    ): MutableMap<Int, SegmentedFactStoreCursor> {
        if (encoded.isNullOrBlank()) {
            return descriptor.partitions.associateWithTo(linkedMapOf()) { partitionId ->
                SegmentedFactStoreCursor(partitionId = partitionId)
            }
        }
        require(encoded.length <= maxCursorChars)
        val json = JSONObject(String(Base64Url.decode(encoded), StandardCharsets.UTF_8))
        require(json.getInt("v") == cursorVersion)
        require(json.getString("type") == descriptor.type)
        require(json.getString("binding") == binding)
        val values = json.getJSONArray("positions")
        require(values.length() == descriptor.partitions.size)
        val positions = linkedMapOf<Int, SegmentedFactStoreCursor>()
        for (index in 0 until values.length()) {
            val value = values.getJSONObject(index)
            val partitionId = value.getInt("partitionId")
            require(partitionId in descriptor.partitions && partitionId !in positions)
            val cursor = SegmentedFactStoreCursor(
                partitionId = partitionId,
                flags = value.getInt("flags"),
                afterSequence = value.getLong("afterSequence"),
                segmentId = value.getLong("segmentId"),
                offset = value.getLong("offset"),
            )
            require(
                cursor.flags >= 0 && cursor.afterSequence >= 0 &&
                    cursor.segmentId >= 0 && cursor.offset >= 0,
            )
            positions[partitionId] = cursor
        }
        require(positions.keys == descriptor.partitions.toSet())
        return positions
    }

    private fun encodeCursor(
        descriptor: Descriptor,
        binding: String,
        positions: Map<Int, SegmentedFactStoreCursor>,
    ): String {
        val values = JSONArray()
        descriptor.partitions.forEach { partitionId ->
            val cursor = requireNotNull(positions[partitionId])
            values.put(
                JSONObject()
                    .put("partitionId", partitionId)
                    .put("flags", cursor.flags)
                    .put("afterSequence", cursor.afterSequence)
                    .put("segmentId", cursor.segmentId)
                    .put("offset", cursor.offset),
            )
        }
        val json = JSONObject()
            .put("v", cursorVersion)
            .put("type", descriptor.type)
            .put("binding", binding)
            .put("positions", values)
        return Base64Url.encode(json.toString().toByteArray(StandardCharsets.UTF_8))
    }

    private fun rememberGap(target: MutableMap<String, JSONObject>, gap: Gap) {
        val key = "${gap.partitionId}:${gap.first}:${gap.last}"
        target[key] = JSONObject()
            .put("partitionId", gap.partitionId)
            .put("firstSequence", gap.first)
            .put("lastSequence", gap.last)
    }

    private fun error(type: String, code: String, message: String): JSONObject = JSONObject()
        .put("ok", false)
        .put("type", type)
        .put("items", JSONArray())
        .put("count", 0)
        .put("source", "device-fact-store")
        .put("error", code)
        .put("message", message)
        .put("factCursor", JSONObject.NULL)
        .put("hasMore", false)
        .put("partial", false)
        .put("timedOut", false)
        .put("gap", JSONArray())
        .put("cursorExpired", false)
        .put("updatedAtMs", System.currentTimeMillis())

    private data class Descriptor(
        val type: String,
        val partitions: List<Int>,
        val stream: String,
    ) {
        companion object {
            fun forType(type: String): Descriptor? = when (type) {
                "logs" -> Descriptor(type, listOf(MobileFactPartition.APP_LOG.id), "logs")
                "network" -> Descriptor(type, listOf(MobileFactPartition.NETWORK.id), "network")
                "state" -> Descriptor(type, listOf(MobileFactPartition.STATE_EVENT.id), "state")
                "events" -> Descriptor(
                    type,
                    listOf(MobileFactPartition.UI.id, MobileFactPartition.STATE_EVENT.id),
                    "events",
                )
                else -> null
            }
        }
    }

    private data class Filter(
        val limit: Int,
        val fromObservedAtMs: Long?,
        val toObservedAtMs: Long?,
        val actionId: String?,
        val runtimeEpoch: String?,
    ) {
        fun matches(envelope: JSONObject): Boolean {
            if (runtimeEpoch != null && envelope.optString("runtimeEpoch") != runtimeEpoch) return false
            val storedAction = envelope.opt("actionId")
            if (actionId != null && (storedAction == null || storedAction === JSONObject.NULL || storedAction.toString() != actionId)) {
                return false
            }
            val observedAtMs = envelope.optJSONObject("timestamps")?.optLong("observedAtMs", Long.MIN_VALUE)
                ?: Long.MIN_VALUE
            if (fromObservedAtMs != null && observedAtMs < fromObservedAtMs) return false
            if (toObservedAtMs != null && observedAtMs > toObservedAtMs) return false
            return true
        }

        fun binding(type: String, cursorScope: String): String {
            val raw = listOf(
                "mobile-fact-cursor-v1",
                cursorScope,
                type,
                fromObservedAtMs?.toString().orEmpty(),
                toObservedAtMs?.toString().orEmpty(),
                actionId.orEmpty(),
                runtimeEpoch.orEmpty(),
            ).joinToString("\u0000")
            return MessageDigest.getInstance("SHA-256")
                .digest(raw.toByteArray(StandardCharsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
        }

        companion object {
            fun from(query: Map<String, String>): Filter {
                val rawLimit = query["limit"]?.toIntOrNull() ?: defaultLimit
                val from = optionalLong(query, "fromObservedAtMs")
                val to = optionalLong(query, "toObservedAtMs")
                if (from != null && to != null && from > to) {
                    throw QueryFailure("invalid_fact_filter", "fromObservedAtMs must not exceed toObservedAtMs")
                }
                return Filter(
                    limit = rawLimit.coerceIn(1, maxLimit),
                    fromObservedAtMs = from,
                    toObservedAtMs = to,
                    actionId = query["actionId"]?.takeIf { it.isNotEmpty() },
                    runtimeEpoch = query["runtimeEpoch"]?.takeIf { it.isNotEmpty() },
                )
            }

            private fun optionalLong(query: Map<String, String>, key: String): Long? {
                val raw = query[key] ?: return null
                return raw.toLongOrNull()?.takeIf { it >= 0 }
                    ?: throw QueryFailure("invalid_fact_filter", "$key must be a non-negative integer")
            }
        }
    }

    private sealed class Next {
        data class End(val cursor: SegmentedFactStoreCursor, val gaps: List<Gap>) : Next()
        data class Match(val candidate: Candidate) : Next()
        data class Budget(val cursor: SegmentedFactStoreCursor, val gaps: List<Gap>) : Next()
    }

    private data class Candidate(
        val partitionId: Int,
        val before: SegmentedFactStoreCursor,
        val after: SegmentedFactStoreCursor,
        val record: SegmentedFactStoreRecord,
        val item: JSONObject,
        val gaps: List<Gap>,
    )

    private data class DecodedFact(
        val envelope: JSONObject,
        val stream: String,
        val record: JSONObject,
    )

    private data class Gap(val partitionId: Int, val first: Long, val last: Long) {
        companion object {
            fun from(record: SegmentedFactStoreRecord): Gap? {
                if (record.gapFirstSequence <= 0 || record.gapLastSequence < record.gapFirstSequence) return null
                return Gap(record.partitionId, record.gapFirstSequence, record.gapLastSequence)
            }
        }
    }

    private class QueryFailure(val code: String, message: String) : RuntimeException(message)

    private object Base64Url {
        private const val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

        fun encode(bytes: ByteArray): String {
            val output = StringBuilder((bytes.size * 4 + 2) / 3)
            var index = 0
            while (index < bytes.size) {
                val first = bytes[index++].toInt() and 0xff
                val second = if (index < bytes.size) bytes[index++].toInt() and 0xff else -1
                val third = if (index < bytes.size) bytes[index++].toInt() and 0xff else -1
                output.append(alphabet[first ushr 2])
                output.append(alphabet[((first and 3) shl 4) or if (second >= 0) second ushr 4 else 0])
                if (second >= 0) {
                    output.append(alphabet[((second and 15) shl 2) or if (third >= 0) third ushr 6 else 0])
                }
                if (third >= 0) output.append(alphabet[third and 63])
            }
            return output.toString()
        }

        fun decode(value: String): ByteArray {
            require(value.isNotEmpty() && value.length % 4 != 1)
            val output = ByteArray(value.length * 3 / 4)
            var outputIndex = 0
            var accumulator = 0
            var bits = 0
            value.forEach { character ->
                val decoded = alphabet.indexOf(character)
                require(decoded >= 0)
                accumulator = (accumulator shl 6) or decoded
                bits += 6
                if (bits >= 8) {
                    bits -= 8
                    output[outputIndex++] = (accumulator ushr bits).toByte()
                    accumulator = accumulator and ((1 shl bits) - 1)
                }
            }
            require(bits == 0 || accumulator == 0)
            return output.copyOf(outputIndex)
        }
    }

    private companion object {
        const val cursorVersion = 1
        const val defaultCursorScope = "device-fact-store"
        const val initialBufferBytes = 64 * 1024
        const val maxCursorChars = 8 * 1024
        const val defaultLimit = 200
        const val maxLimit = 500
    }
}
