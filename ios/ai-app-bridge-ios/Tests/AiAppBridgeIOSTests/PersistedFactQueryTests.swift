import Foundation
import XCTest
@testable import AiAppBridgeIOS

final class PersistedFactQueryTests: XCTestCase {
    func testCapsLimitAndReturnsOpaqueCursor() throws {
        let reader = FakeReader(facts: try (1...501).map { sequence in
            fact(
                UInt64(sequence),
                try SanitizedFactPayload.log(context: context(), record: ["index": sequence])
            )
        })
        let response = PersistedFactQueryService(reader: reader).query(
            type: "logs",
            query: ["limit": "9999"]
        )

        XCTAssertEqual(response["ok"] as? Bool, true)
        XCTAssertEqual(response["count"] as? Int, 500)
        XCTAssertEqual(response["hasMore"] as? Bool, true)
        XCTAssertFalse((response["factCursor"] as? String ?? "").isEmpty)
        XCTAssertEqual(response["source"] as? String, "device-fact-store")
    }

    func testEventsMergePartitionsAndCursorBindsFilters() throws {
        let reader = FakeReader(facts: [
            fact(1, try .state(context: context(), record: ["key": "ignored-state"])),
            fact(2, try .event(
                context: context(),
                category: "ui",
                name: "ui.changed",
                data: ["order": 2]
            )),
            fact(3, try .event(
                context: context(),
                category: "app",
                name: "cart.updated",
                data: ["order": 3]
            ))
        ])
        let service = PersistedFactQueryService(reader: reader)
        let filters = [
            "limit": "1",
            "runtimeEpoch": "runtime-1",
            "actionId": "action-7"
        ]
        let first = service.query(type: "events", query: filters)
        let firstItems = try XCTUnwrap(first["items"] as? [[String: Any]])
        XCTAssertEqual(firstItems.first?["name"] as? String, "ui.changed")
        let identity = try XCTUnwrap(firstItems.first?["_fact"] as? [String: Any])
        XCTAssertEqual((identity["partitionId"] as? NSNumber)?.uint32Value, 1)
        XCTAssertEqual((identity["sequence"] as? NSNumber)?.uint64Value, 2)
        XCTAssertEqual(identity["targetKey"] as? String, "ios:sha256:test:com.example.app")
        XCTAssertEqual(identity["runtimeEpoch"] as? String, "runtime-1")
        XCTAssertEqual(identity["actionId"] as? String, "action-7")
        XCTAssertNotNil(identity["app"] as? [String: Any])
        XCTAssertNotNil(identity["timestamps"] as? [String: Any])
        XCTAssertEqual(first["hasMore"] as? Bool, true)

        var secondQuery = filters
        secondQuery["factCursor"] = try XCTUnwrap(first["factCursor"] as? String)
        let second = service.query(type: "events", query: secondQuery)
        let secondItems = try XCTUnwrap(second["items"] as? [[String: Any]])
        XCTAssertEqual(secondItems.first?["name"] as? String, "cart.updated")

        let rebound = service.query(type: "events", query: [
            "factCursor": try XCTUnwrap(first["factCursor"] as? String),
            "runtimeEpoch": "other-runtime"
        ])
        XCTAssertEqual(rebound["ok"] as? Bool, false)
        XCTAssertEqual(rebound["error"] as? String, "invalid_fact_cursor")
    }

    func testInvalidCursorIsRejectedBeforeReading() {
        let reader = FakeReader(facts: [])
        let response = PersistedFactQueryService(reader: reader).query(
            type: "network",
            query: ["factCursor": "not-base64"]
        )

        XCTAssertEqual(response["ok"] as? Bool, false)
        XCTAssertEqual(response["error"] as? String, "invalid_fact_cursor")
        XCTAssertEqual(reader.readCount, 0)
    }

    func testCursorIsBoundToRuntimeStoreScope() throws {
        let reader = FakeReader(facts: [
            fact(1, try .log(context: context(), record: ["message": "ready"]))
        ])
        let first = PersistedFactQueryService(reader: reader, cursorScope: "ios:runtime-a")
            .query(type: "logs", query: ["limit": "1"])
        let cursor = try XCTUnwrap(first["factCursor"] as? String)

        let rebound = PersistedFactQueryService(reader: reader, cursorScope: "ios:runtime-b")
            .query(type: "logs", query: ["limit": "1", "factCursor": cursor])

        XCTAssertEqual(rebound["ok"] as? Bool, false)
        XCTAssertEqual(rebound["error"] as? String, "invalid_fact_cursor")
    }

    func testOversizedPayloadIsNotAllocatedOrRetried() {
        let reader = OversizedReader(required: 2 * 1024 * 1024)
        let response = PersistedFactQueryService(
            reader: reader,
            maxPayloadBytes: 1024 * 1024
        ).query(type: "network", query: [:])

        XCTAssertEqual(response["ok"] as? Bool, false)
        XCTAssertEqual(response["error"] as? String, "fact_payload_too_large")
        XCTAssertEqual(reader.capacities, [64 * 1024])
    }

    func testDefaultQueryCanReadAnExistingPayloadLargerThanOneMiB() throws {
        let payload = try SanitizedFactPayload.log(
            context: context(),
            record: ["message": String(repeating: "x", count: 1_200_000)]
        )
        XCTAssertGreaterThan(payload.data.count, 1024 * 1024)
        let response = PersistedFactQueryService(
            reader: FakeReader(facts: [fact(1, payload)])
        ).query(type: "logs", query: [:])

        XCTAssertEqual(response["ok"] as? Bool, true)
        XCTAssertEqual(response["count"] as? Int, 1)
    }

    func testStalledReadReturnsAResumablePartialPageWithinBound() {
        let started = Date()
        let response = PersistedFactQueryService(
            reader: ClosurePersistedFactStoreReader { _, _, _ in },
            timeoutMs: 20
        ).query(type: "state", query: [:])

        XCTAssertEqual(response["ok"] as? Bool, true)
        XCTAssertEqual(response["partial"] as? Bool, true)
        XCTAssertEqual(response["timedOut"] as? Bool, true)
        XCTAssertEqual(response["hasMore"] as? Bool, true)
        XCTAssertFalse((response["factCursor"] as? String ?? "").isEmpty)
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.5)
    }

    func testSparseFilterTimeoutAdvancesCursorPastAlreadyScannedFacts() throws {
        let payload = try SanitizedFactPayload.log(
            context: context(),
            record: ["message": "filtered-out"]
        )
        var seenAfterSequences: [UInt64] = []
        let reader = ClosurePersistedFactStoreReader { cursor, _, completion in
            seenAfterSequences.append(cursor.afterSequence)
            guard cursor.afterSequence == 0 else { return }
            completion(.init(
                operation: .init(code: SegmentedFactStoreResultCode.ok),
                cursor: .init(
                    partitionId: cursor.partitionId,
                    flags: cursor.flags,
                    afterSequence: 1,
                    segmentId: 1,
                    offset: 128
                ),
                record: .init(
                    payload: payload.data,
                    partitionId: payload.partitionId,
                    flags: 0,
                    sequence: 1,
                    segmentId: 1,
                    frameOffset: 64,
                    gapFirstSequence: 0,
                    gapLastSequence: 0
                ),
                requiredCapacity: 0
            ))
        }
        let service = PersistedFactQueryService(reader: reader, timeoutMs: 20)
        let filter = ["runtimeEpoch": "not-runtime-1"]
        let first = service.query(type: "logs", query: filter)
        var secondFilter = filter
        secondFilter["factCursor"] = try XCTUnwrap(first["factCursor"] as? String)

        let second = service.query(type: "logs", query: secondFilter)

        XCTAssertEqual(first["partial"] as? Bool, true)
        XCTAssertEqual(second["partial"] as? Bool, true)
        XCTAssertEqual(seenAfterSequences, [0, 1, 1])
    }

    func testEvictionGapMarksCursorExpired() throws {
        let payload = try SanitizedFactPayload.log(context: context(), record: ["message": "after-gap"])
        let reader = FakeReader(facts: [
            .init(
                sequence: 10,
                partitionId: payload.partitionId,
                payload: payload.data,
                gapFirstSequence: 1,
                gapLastSequence: 9
            )
        ])

        let response = PersistedFactQueryService(reader: reader).query(type: "logs", query: [:])

        XCTAssertEqual(response["cursorExpired"] as? Bool, true)
        let gaps = try XCTUnwrap(response["gap"] as? [[String: Any]])
        XCTAssertEqual(gaps.count, 1)
        XCTAssertEqual((gaps[0]["firstSequence"] as? NSNumber)?.uint64Value, 1)
        XCTAssertEqual((gaps[0]["lastSequence"] as? NSNumber)?.uint64Value, 9)
    }

    private func context() -> MobileFactEnvelopeContext {
        .init(
            platform: "ios",
            packageName: nil,
            bundleId: "com.example.app",
            model: "test",
            deviceIdentity: "sha256:test",
            runtimeEpoch: "runtime-1",
            actionId: "action-7",
            occurredAtMs: 100,
            observedAtMs: 110
        )
    }

    private func fact(_ sequence: UInt64, _ payload: SanitizedFactPayload) -> FakeFact {
        .init(sequence: sequence, partitionId: payload.partitionId, payload: payload.data)
    }

    private struct FakeFact {
        let sequence: UInt64
        let partitionId: UInt32
        let payload: Data
        var gapFirstSequence: UInt64 = 0
        var gapLastSequence: UInt64 = 0
    }

    private final class FakeReader: PersistedFactStoreReader {
        private let facts: [FakeFact]
        var readCount = 0

        init(facts: [FakeFact]) {
            self.facts = facts.sorted { $0.sequence < $1.sequence }
        }

        func read(
            cursor: SegmentedFactStoreCursor,
            bufferCapacity: Int,
            completion: @escaping (SegmentedFactStoreReadResult) -> Void
        ) {
            readCount += 1
            guard let value = facts.first(where: {
                $0.partitionId == cursor.partitionId && $0.sequence > cursor.afterSequence
            }) else {
                completion(.init(
                    operation: .init(code: SegmentedFactStoreResultCode.end),
                    cursor: cursor,
                    record: nil,
                    requiredCapacity: 0
                ))
                return
            }
            guard value.payload.count <= bufferCapacity else {
                completion(.init(
                    operation: .init(code: SegmentedFactStoreResultCode.bufferTooSmall),
                    cursor: cursor,
                    record: nil,
                    requiredCapacity: value.payload.count
                ))
                return
            }
            completion(.init(
                operation: .init(code: SegmentedFactStoreResultCode.ok),
                cursor: .init(
                    partitionId: cursor.partitionId,
                    flags: cursor.flags,
                    afterSequence: value.sequence,
                    segmentId: 1,
                    offset: value.sequence * 8
                ),
                record: .init(
                    payload: value.payload,
                    partitionId: value.partitionId,
                    flags: 0,
                    sequence: value.sequence,
                    segmentId: 1,
                    frameOffset: value.sequence * 8,
                    gapFirstSequence: value.gapFirstSequence,
                    gapLastSequence: value.gapLastSequence
                ),
                requiredCapacity: 0
            ))
        }
    }

    private final class OversizedReader: PersistedFactStoreReader {
        let required: Int
        var capacities: [Int] = []

        init(required: Int) { self.required = required }

        func read(
            cursor: SegmentedFactStoreCursor,
            bufferCapacity: Int,
            completion: @escaping (SegmentedFactStoreReadResult) -> Void
        ) {
            capacities.append(bufferCapacity)
            completion(.init(
                operation: .init(code: SegmentedFactStoreResultCode.bufferTooSmall),
                cursor: cursor,
                record: nil,
                requiredCapacity: required
            ))
        }
    }
}
