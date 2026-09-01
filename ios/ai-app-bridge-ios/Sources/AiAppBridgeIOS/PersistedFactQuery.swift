import CryptoKit
import Foundation

protocol PersistedFactStoreReader: AnyObject {
    func read(
        cursor: SegmentedFactStoreCursor,
        bufferCapacity: Int,
        completion: @escaping (SegmentedFactStoreReadResult) -> Void
    )
}

extension SegmentedFactStore: PersistedFactStoreReader {}

final class ClosurePersistedFactStoreReader: PersistedFactStoreReader {
    typealias Handler = (
        SegmentedFactStoreCursor,
        Int,
        @escaping (SegmentedFactStoreReadResult) -> Void
    ) -> Void

    private let handler: Handler

    init(_ handler: @escaping Handler) { self.handler = handler }

    func read(
        cursor: SegmentedFactStoreCursor,
        bufferCapacity: Int,
        completion: @escaping (SegmentedFactStoreReadResult) -> Void
    ) {
        handler(cursor, bufferCapacity, completion)
    }
}

final class PersistedFactQueryService {
    private let reader: PersistedFactStoreReader
    private let timeoutMs: Int
    private let maxPayloadBytes: Int
    private let cursorScope: String

    init(
        reader: PersistedFactStoreReader = SegmentedFactStore.shared,
        timeoutMs: Int = 500,
        maxPayloadBytes: Int = 4 * 1024 * 1024,
        cursorScope: String = "default"
    ) {
        precondition(timeoutMs > 0, "timeoutMs must be positive")
        precondition(
            maxPayloadBytes >= Self.initialBufferBytes,
            "maxPayloadBytes must be at least \(Self.initialBufferBytes)"
        )
        self.reader = reader
        self.timeoutMs = timeoutMs
        self.maxPayloadBytes = maxPayloadBytes
        self.cursorScope = cursorScope
    }

    func query(type: String, query: [String: String]) -> [String: Any] {
        guard let descriptor = Descriptor.forType(type) else {
            return error(type: type, code: "invalid_fact_query", message: "unsupported persisted fact stream")
        }
        let filter: Filter
        do {
            filter = try Filter(query: query)
        } catch let failure as QueryFailure {
            return error(type: type, code: failure.code, message: failure.message)
        } catch {
            return self.error(type: type, code: "invalid_fact_filter", message: String(describing: error))
        }
        let binding = filter.binding(type: type, cursorScope: cursorScope)
        var positions: [UInt32: SegmentedFactStoreCursor]
        do {
            positions = try decodeCursor(
                query["factCursor"],
                descriptor: descriptor,
                binding: binding
            )
        } catch {
            return self.error(
                type: type,
                code: "invalid_fact_cursor",
                message: "factCursor is invalid for this query"
            )
        }

        let timeoutNanos = UInt64(timeoutMs) * 1_000_000
        let start = DispatchTime.now().uptimeNanoseconds
        let deadline = start > UInt64.max - timeoutNanos ? UInt64.max : start + timeoutNanos
        var ended = Set<UInt32>()
        var items: [[String: Any]] = []
        var gaps: [String: [String: Any]] = [:]
        var timedOut = false

        do {
            queryLoop: while items.count < filter.limit && ended.count < descriptor.partitions.count {
                var candidates: [Candidate] = []
                for partitionId in descriptor.partitions where !ended.contains(partitionId) {
                    let next = try findNext(
                        descriptor: descriptor,
                        filter: filter,
                        partitionId: partitionId,
                        cursor: positions[partitionId]!,
                        deadlineNanos: deadline
                    )
                    switch next {
                    case let .end(cursor, foundGaps):
                        positions[partitionId] = cursor
                        foundGaps.forEach { rememberGap(&gaps, $0) }
                        ended.insert(partitionId)
                    case let .match(candidate):
                        candidates.append(candidate)
                    case let .budget(cursor, foundGaps):
                        for candidate in candidates {
                            positions[candidate.partitionId] = candidate.before
                            candidate.gaps.forEach { rememberGap(&gaps, $0) }
                        }
                        positions[partitionId] = cursor
                        foundGaps.forEach { rememberGap(&gaps, $0) }
                        timedOut = true
                        break queryLoop
                    }
                }
                guard let chosenIndex = candidates.indices.min(by: {
                    candidates[$0].record.sequence < candidates[$1].record.sequence
                }) else {
                    continue
                }
                for (index, candidate) in candidates.enumerated() {
                    candidate.gaps.forEach { rememberGap(&gaps, $0) }
                    positions[candidate.partitionId] = index == chosenIndex
                        ? candidate.after
                        : candidate.before
                }
                items.append(candidates[chosenIndex].item)
            }
        } catch let failure as QueryFailure {
            return error(type: type, code: failure.code, message: failure.message)
        } catch {
            return self.error(type: type, code: "fact_store_read_failed", message: String(describing: error))
        }

        return [
            "ok": true,
            "type": type,
            "items": items,
            "count": items.count,
            "source": "device-fact-store",
            "factCursor": encodeCursor(descriptor: descriptor, binding: binding, positions: positions),
            "hasMore": timedOut || (items.count >= filter.limit && ended.count < descriptor.partitions.count),
            "partial": timedOut,
            "timedOut": timedOut,
            "gap": Array(gaps.values),
            "cursorExpired": !gaps.isEmpty,
            "updatedAtMs": Int64(Date().timeIntervalSince1970 * 1_000)
        ]
    }

    private func findNext(
        descriptor: Descriptor,
        filter: Filter,
        partitionId: UInt32,
        cursor: SegmentedFactStoreCursor,
        deadlineNanos: UInt64
    ) throws -> Next {
        var current = cursor
        var gaps: [Gap] = []
        while true {
            let before = current
            let result: SegmentedFactStoreReadResult
            do {
                result = try readAdaptive(cursor: current, deadlineNanos: deadlineNanos)
            } catch let failure as QueryFailure where failure.code == "fact_store_timeout" {
                return .budget(current, gaps)
            }
            switch result.operation.code {
            case SegmentedFactStoreResultCode.end:
                return .end(result.cursor, gaps)
            case SegmentedFactStoreResultCode.ok:
                break
            case SegmentedFactStoreResultCode.closed:
                throw QueryFailure(code: "fact_store_unavailable", message: "device fact store is closed")
            default:
                throw QueryFailure(
                    code: "fact_store_read_failed",
                    message: result.operation.message.isEmpty
                        ? "fact store read failed (\(result.operation.code))"
                        : result.operation.message
                )
            }
            guard let record = result.record else {
                throw QueryFailure(code: "fact_store_read_failed", message: "fact store returned no record")
            }
            if let gap = Gap(record: record) { gaps.append(gap) }
            guard let decoded = decodeFact(record.payload) else {
                current = result.cursor
                continue
            }
            guard decoded.stream == descriptor.stream, filter.matches(decoded.envelope) else {
                current = result.cursor
                continue
            }
            return .match(.init(
                partitionId: partitionId,
                before: before,
                after: result.cursor,
                record: record,
                item: decoded.item(physicalRecord: record),
                gaps: gaps
            ))
        }
    }

    private func readAdaptive(
        cursor: SegmentedFactStoreCursor,
        deadlineNanos: UInt64
    ) throws -> SegmentedFactStoreReadResult {
        var capacity = Self.initialBufferBytes
        while true {
            let result = try awaitRead(
                cursor: cursor,
                capacity: capacity,
                deadlineNanos: deadlineNanos
            )
            guard result.operation.code == SegmentedFactStoreResultCode.bufferTooSmall else {
                return result
            }
            let required = result.requiredCapacity
            guard required > capacity, required <= maxPayloadBytes else {
                throw QueryFailure(
                    code: "fact_payload_too_large",
                    message: "persisted fact payload requires \(required) bytes"
                )
            }
            capacity = required
        }
    }

    private func awaitRead(
        cursor: SegmentedFactStoreCursor,
        capacity: Int,
        deadlineNanos: UInt64
    ) throws -> SegmentedFactStoreReadResult {
        let now = DispatchTime.now().uptimeNanoseconds
        guard now < deadlineNanos else {
            throw QueryFailure(code: "fact_store_timeout", message: "fact store query timed out")
        }
        let semaphore = DispatchSemaphore(value: 0)
        let box = ReadResultBox()
        reader.read(cursor: cursor, bufferCapacity: capacity) { result in
            box.setIfEmpty(result)
            semaphore.signal()
        }
        let remaining = deadlineNanos - now
        guard semaphore.wait(timeout: .now() + .nanoseconds(Int(min(remaining, UInt64(Int.max))))) == .success else {
            throw QueryFailure(code: "fact_store_timeout", message: "fact store query timed out")
        }
        guard let value = box.value else {
            throw QueryFailure(code: "fact_store_read_failed", message: "fact store returned no result")
        }
        return value
    }

    private func decodeFact(_ data: Data) -> DecodedFact? {
        guard let envelope = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let payload = envelope["payload"] as? [String: Any],
              let stream = payload["stream"] as? String,
              let record = payload["record"] as? [String: Any] else {
            return nil
        }
        return .init(envelope: envelope, stream: stream, record: record)
    }

    private func decodeCursor(
        _ encoded: String?,
        descriptor: Descriptor,
        binding: String
    ) throws -> [UInt32: SegmentedFactStoreCursor] {
        guard let encoded, !encoded.isEmpty else {
            return Dictionary(uniqueKeysWithValues: descriptor.partitions.map {
                ($0, SegmentedFactStoreCursor(partitionId: $0))
            })
        }
        guard encoded.count <= Self.maxCursorCharacters,
              let data = Self.base64URLDecode(encoded),
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              (json["v"] as? NSNumber)?.intValue == Self.cursorVersion,
              json["type"] as? String == descriptor.type,
              json["binding"] as? String == binding,
              let values = json["positions"] as? [[String: Any]],
              values.count == descriptor.partitions.count else {
            throw QueryFailure(code: "invalid_fact_cursor", message: "invalid cursor")
        }
        var positions: [UInt32: SegmentedFactStoreCursor] = [:]
        for value in values {
            guard let partitionNumber = value["partitionId"] as? NSNumber,
                  let flagsNumber = value["flags"] as? NSNumber,
                  let afterNumber = value["afterSequence"] as? NSNumber,
                  let segmentNumber = value["segmentId"] as? NSNumber,
                  let offsetNumber = value["offset"] as? NSNumber else {
                throw QueryFailure(code: "invalid_fact_cursor", message: "invalid cursor position")
            }
            let partitionId = partitionNumber.uint32Value
            guard descriptor.partitions.contains(partitionId), positions[partitionId] == nil,
                  flagsNumber.int64Value >= 0,
                  afterNumber.int64Value >= 0,
                  segmentNumber.int64Value >= 0,
                  offsetNumber.int64Value >= 0 else {
                throw QueryFailure(code: "invalid_fact_cursor", message: "invalid cursor position")
            }
            positions[partitionId] = .init(
                partitionId: partitionId,
                flags: flagsNumber.uint32Value,
                afterSequence: afterNumber.uint64Value,
                segmentId: segmentNumber.uint64Value,
                offset: offsetNumber.uint64Value
            )
        }
        guard Set(positions.keys) == Set(descriptor.partitions) else {
            throw QueryFailure(code: "invalid_fact_cursor", message: "invalid cursor partitions")
        }
        return positions
    }

    private func encodeCursor(
        descriptor: Descriptor,
        binding: String,
        positions: [UInt32: SegmentedFactStoreCursor]
    ) -> String {
        let values: [[String: Any]] = descriptor.partitions.map { partitionId in
            let cursor = positions[partitionId]!
            return [
                "partitionId": partitionId,
                "flags": cursor.flags,
                "afterSequence": cursor.afterSequence,
                "segmentId": cursor.segmentId,
                "offset": cursor.offset
            ]
        }
        let value: [String: Any] = [
            "v": Self.cursorVersion,
            "type": descriptor.type,
            "binding": binding,
            "positions": values
        ]
        let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        return Self.base64URLEncode(data)
    }

    private func rememberGap(_ target: inout [String: [String: Any]], _ gap: Gap) {
        target["\(gap.partitionId):\(gap.first):\(gap.last)"] = [
            "partitionId": gap.partitionId,
            "firstSequence": gap.first,
            "lastSequence": gap.last
        ]
    }

    private func error(type: String, code: String, message: String) -> [String: Any] {
        [
            "ok": false,
            "type": type,
            "items": [[String: Any]](),
            "count": 0,
            "source": "device-fact-store",
            "error": code,
            "message": message,
            "factCursor": NSNull(),
            "hasMore": false,
            "partial": false,
            "timedOut": false,
            "gap": [[String: Any]](),
            "cursorExpired": false,
            "updatedAtMs": Int64(Date().timeIntervalSince1970 * 1_000)
        ]
    }

    private static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func base64URLDecode(_ value: String) -> Data? {
        guard value.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }),
              value.count % 4 != 1 else { return nil }
        var encoded = value
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        encoded += String(repeating: "=", count: (4 - encoded.count % 4) % 4)
        return Data(base64Encoded: encoded)
    }

    private struct Descriptor {
        let type: String
        let partitions: [UInt32]
        let stream: String

        static func forType(_ type: String) -> Descriptor? {
            switch type {
            case "logs": return .init(type: type, partitions: [MobileFactPartition.appLog.rawValue], stream: "logs")
            case "network": return .init(type: type, partitions: [MobileFactPartition.network.rawValue], stream: "network")
            case "state": return .init(type: type, partitions: [MobileFactPartition.stateEvent.rawValue], stream: "state")
            case "events": return .init(
                type: type,
                partitions: [MobileFactPartition.ui.rawValue, MobileFactPartition.stateEvent.rawValue],
                stream: "events"
            )
            default: return nil
            }
        }
    }

    private struct Filter {
        let limit: Int
        let fromObservedAtMs: Int64?
        let toObservedAtMs: Int64?
        let actionId: String?
        let runtimeEpoch: String?

        init(query: [String: String]) throws {
            let parsedLimit = query["limit"].flatMap(Int.init) ?? Self.defaultLimit
            limit = min(max(parsedLimit, 1), Self.maxLimit)
            fromObservedAtMs = try Self.optionalInt64(query, key: "fromObservedAtMs")
            toObservedAtMs = try Self.optionalInt64(query, key: "toObservedAtMs")
            if let fromObservedAtMs, let toObservedAtMs, fromObservedAtMs > toObservedAtMs {
                throw QueryFailure(
                    code: "invalid_fact_filter",
                    message: "fromObservedAtMs must not exceed toObservedAtMs"
                )
            }
            actionId = query["actionId"].flatMap { $0.isEmpty ? nil : $0 }
            runtimeEpoch = query["runtimeEpoch"].flatMap { $0.isEmpty ? nil : $0 }
        }

        func matches(_ envelope: [String: Any]) -> Bool {
            if let runtimeEpoch, envelope["runtimeEpoch"] as? String != runtimeEpoch { return false }
            if let actionId {
                guard let stored = envelope["actionId"], !(stored is NSNull), String(describing: stored) == actionId else {
                    return false
                }
            }
            let timestamps = envelope["timestamps"] as? [String: Any]
            let observed = (timestamps?["observedAtMs"] as? NSNumber)?.int64Value ?? Int64.min
            if let fromObservedAtMs, observed < fromObservedAtMs { return false }
            if let toObservedAtMs, observed > toObservedAtMs { return false }
            return true
        }

        func binding(type: String, cursorScope: String) -> String {
            let raw = [
                "mobile-fact-cursor-v1",
                cursorScope,
                type,
                fromObservedAtMs.map(String.init) ?? "",
                toObservedAtMs.map(String.init) ?? "",
                actionId ?? "",
                runtimeEpoch ?? ""
            ].joined(separator: "\0")
            return SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined()
        }

        private static func optionalInt64(_ query: [String: String], key: String) throws -> Int64? {
            guard let raw = query[key] else { return nil }
            guard let value = Int64(raw), value >= 0 else {
                throw QueryFailure(code: "invalid_fact_filter", message: "\(key) must be a non-negative integer")
            }
            return value
        }

        private static let defaultLimit = 200
        private static let maxLimit = 500
    }

    private enum Next {
        case end(SegmentedFactStoreCursor, [Gap])
        case match(Candidate)
        case budget(SegmentedFactStoreCursor, [Gap])
    }

    private struct Candidate {
        let partitionId: UInt32
        let before: SegmentedFactStoreCursor
        let after: SegmentedFactStoreCursor
        let record: SegmentedFactStoreRecord
        let item: [String: Any]
        let gaps: [Gap]
    }

    private struct DecodedFact {
        let envelope: [String: Any]
        let stream: String
        let record: [String: Any]

        func item(physicalRecord: SegmentedFactStoreRecord) -> [String: Any] {
            var item = record
            item["_fact"] = [
                "partitionId": physicalRecord.partitionId,
                "sequence": physicalRecord.sequence,
                "segmentId": physicalRecord.segmentId,
                "frameOffset": physicalRecord.frameOffset,
                "targetKey": envelope["targetKey"] ?? NSNull(),
                "platform": envelope["platform"] ?? NSNull(),
                "app": envelope["app"] ?? [String: Any](),
                "runtimeEpoch": envelope["runtimeEpoch"] ?? NSNull(),
                "actionId": envelope["actionId"] ?? NSNull(),
                "timestamps": envelope["timestamps"] ?? [String: Any]()
            ]
            return item
        }
    }

    private struct Gap {
        let partitionId: UInt32
        let first: UInt64
        let last: UInt64

        init?(record: SegmentedFactStoreRecord) {
            guard record.gapFirstSequence > 0,
                  record.gapLastSequence >= record.gapFirstSequence else { return nil }
            partitionId = record.partitionId
            first = record.gapFirstSequence
            last = record.gapLastSequence
        }
    }

    private final class QueryFailure: Error {
        let code: String
        let message: String

        init(code: String, message: String) {
            self.code = code
            self.message = message
        }
    }

    private final class ReadResultBox {
        private let lock = NSLock()
        private var stored: SegmentedFactStoreReadResult?

        var value: SegmentedFactStoreReadResult? {
            lock.lock()
            defer { lock.unlock() }
            return stored
        }

        func setIfEmpty(_ value: SegmentedFactStoreReadResult) {
            lock.lock()
            if stored == nil { stored = value }
            lock.unlock()
        }
    }

    private static let cursorVersion = 1
    private static let initialBufferBytes = 64 * 1024
    private static let maxCursorCharacters = 8 * 1024
}
