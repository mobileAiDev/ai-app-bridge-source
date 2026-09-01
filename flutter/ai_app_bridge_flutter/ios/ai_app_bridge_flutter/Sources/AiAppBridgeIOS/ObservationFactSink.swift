import CryptoKit
import Foundation

enum MobileFactPartition: UInt32 {
    case network = 0
    case ui = 1
    case appLog = 2
    case deviceLog = 3
    case stateEvent = 4
    case action = 5
    case note = 6
    case index = 7

    var wireName: String {
        switch self {
        case .network: return "network"
        case .ui: return "ui"
        case .appLog: return "app-log"
        case .deviceLog: return "device-log"
        case .stateEvent: return "state-event"
        case .action: return "action"
        case .note: return "note"
        case .index: return "index"
        }
    }
}

struct MobileFactEnvelopeContext: Sendable {
    let platform: String
    let packageName: String?
    let bundleId: String?
    let model: String
    let deviceIdentity: String
    let runtimeEpoch: String
    let actionId: String?
    let occurredAtMs: Int64
    let observedAtMs: Int64
}

struct SanitizedFactPayload {
    let data: Data
    let partitionId: UInt32

    static func log(context: MobileFactEnvelopeContext, record: [String: Any]) throws -> Self {
        try capture(context: context, partition: .appLog, stream: "logs", record: record)
    }

    static func network(context: MobileFactEnvelopeContext, record: [String: Any]) throws -> Self {
        try capture(context: context, partition: .network, stream: "network", record: record)
    }

    static func state(context: MobileFactEnvelopeContext, record: [String: Any]) throws -> Self {
        try capture(context: context, partition: .stateEvent, stream: "state", record: record)
    }

    static func event(
        context: MobileFactEnvelopeContext,
        category: String,
        name: String,
        data: [String: Any]
    ) throws -> Self {
        try capture(
            context: context,
            partition: isUiEvent(category: category, name: name) ? .ui : .stateEvent,
            stream: "events",
            record: ["category": category, "name": name, "data": data]
        )
    }

    static func event(
        context: MobileFactEnvelopeContext,
        record: [String: Any]
    ) throws -> Self {
        let category = record["category"] as? String ?? "app"
        let name = record["name"] as? String ?? "event"
        return try capture(
            context: context,
            partition: isUiEvent(category: category, name: name) ? .ui : .stateEvent,
            stream: "events",
            record: record
        )
    }

    static func observation(
        context: MobileFactEnvelopeContext,
        category: String,
        name: String,
        data: [String: Any]
    ) throws -> Self {
        try capture(
            context: context,
            partition: .ui,
            stream: "events",
            record: ["category": category, "name": name, "data": data]
        )
    }

    static func stableDeviceIdentity(
        platform: String,
        appIdentifier: String,
        rawIdentity: String
    ) -> String {
        let input = Data("aiappbridge-device-v1\0\(platform)\0\(appIdentifier)\0\(rawIdentity)".utf8)
        let digest = SHA256.hash(data: input).map { String(format: "%02x", $0) }.joined()
        return "sha256:\(digest)"
    }

    private static func capture(
        context: MobileFactEnvelopeContext,
        partition: MobileFactPartition,
        stream: String,
        record: [String: Any]
    ) throws -> Self {
        let appIdentifier = context.packageName ?? context.bundleId ?? "unknown"
        var app: [String: Any] = [
            "platform": context.platform,
            "model": context.model,
            "deviceIdentity": context.deviceIdentity
        ]
        if let packageName = context.packageName { app["packageName"] = packageName }
        if let bundleId = context.bundleId { app["bundleId"] = bundleId }
        let envelope: [String: Any] = [
            "schema": "aiappbridge.fact.v1",
            "partition": partition.wireName,
            "platform": context.platform,
            "targetKey": "\(context.platform):\(context.deviceIdentity):\(appIdentifier)",
            "app": app,
            "runtimeEpoch": context.runtimeEpoch,
            "actionId": context.actionId ?? NSNull(),
            "dedupeKey": NSNull(),
            "timestamps": [
                "occurredAtMs": context.occurredAtMs,
                "observedAtMs": context.observedAtMs,
                "ingestedAtMs": context.observedAtMs
            ],
            "payload": [
                "kind": "evidence",
                "stream": stream,
                "record": sanitize(record, key: "record")
            ]
        ]
        return .init(
            data: try JSONSerialization.data(withJSONObject: envelope, options: [.sortedKeys]),
            partitionId: partition.rawValue
        )
    }

    private static func sanitize(_ value: Any, key: String) -> Any {
        let normalizedKey = key.lowercased().replacingOccurrences(
            of: "[^a-z0-9]",
            with: "",
            options: .regularExpression
        )
        if bodyKeys.contains(normalizedKey) {
            let bytes: Data
            if let value = value as? String {
                bytes = Data(value.utf8)
            } else if JSONSerialization.isValidJSONObject(value),
                      let encoded = try? JSONSerialization.data(withJSONObject: value) {
                bytes = encoded
            } else {
                bytes = Data(String(describing: value).utf8)
            }
            return [
                "bytes": bytes.count,
                "sha256": SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
                "omitted": true
            ]
        }
        if isSensitiveKey(normalizedKey) {
            return "[redacted]"
        }
        if (normalizedKey == "url" || normalizedKey.hasSuffix("url")), let value = value as? String {
            return redactUrlQuery(value)
        }
        if let dictionary = value as? [String: Any] {
            var output: [String: Any] = [:]
            for (childKey, child) in dictionary {
                output[childKey] = sanitize(child, key: childKey)
            }
            return output
        }
        if let dictionary = value as? [AnyHashable: Any] {
            var output: [String: Any] = [:]
            for (childKey, child) in dictionary {
                let key = String(describing: childKey)
                output[key] = sanitize(child, key: key)
            }
            return output
        }
        if let array = value as? [Any] {
            return array.map { sanitize($0, key: "item") }
        }
        if value is NSNull {
            return NSNull()
        }
        return value
    }

    private static func redactUrlQuery(_ value: String) -> String {
        let withoutFragment = value.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)[0]
        let parts = withoutFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let base = redactUrlPath(String(parts[0]))
        guard parts.count == 2 else { return base }
        let keys = parts[1]
            .split(separator: "&", omittingEmptySubsequences: true)
            .map { pair in pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)[0] }
        guard !keys.isEmpty else { return base }
        return "\(base)?\(keys.map { "\($0)=[redacted]" }.joined(separator: "&"))"
    }

    private static func redactUrlPath(_ value: String) -> String {
        var output = value.replacingOccurrences(
            of: #"(?i)(https?://)[^/@]+@"#,
            with: "$1[redacted]@",
            options: .regularExpression
        )
        output = output.replacingOccurrences(
            of: #"(?i)(/tokenpluginfile\.php/)[^/?#]+"#,
            with: "$1[redacted]",
            options: .regularExpression
        )
        output = output.replacingOccurrences(
            of: #"(?i)(/(?:token|access[-_]?token|refresh[-_]?token|id[-_]?token|session|auth|authorization|code|sig|signature)/)[^/?#]+"#,
            with: "$1[redacted]",
            options: .regularExpression
        )
        output = output.replacingOccurrences(
            of: #"(?i)(/(?:token|access[-_]?token|refresh[-_]?token|id[-_]?token|session|auth|authorization|code|sig|signature)=)[^/?#]+"#,
            with: "$1[redacted]",
            options: .regularExpression
        )
        return output.replacingOccurrences(
            of: #"/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?=/|$)"#,
            with: "/[redacted]",
            options: .regularExpression
        )
    }

    private static func isSensitiveKey(_ normalizedKey: String) -> Bool {
        sensitiveKeys.contains(normalizedKey)
            || normalizedKey.hasSuffix("password")
            || normalizedKey.hasSuffix("secret")
            || normalizedKey.hasSuffix("token")
            || normalizedKey.hasSuffix("apikey")
    }

    private static func isUiEvent(category: String, name: String) -> Bool {
        let category = category.lowercased()
        let name = name.lowercased()
        return category == "ui"
            || category.hasPrefix("ui.")
            || category == "interaction"
            || category == "lifecycle"
            || name.hasPrefix("ui.")
            || name.hasPrefix("lifecycle.")
    }

    private static let bodyKeys: Set<String> = ["body", "requestbody", "responsebody"]
    private static let sensitiveKeys: Set<String> = [
        "authorization",
        "proxyauthorization",
        "cookie",
        "setcookie",
        "token",
        "accesstoken",
        "refreshtoken",
        "idtoken",
        "sessiontoken",
        "password",
        "passwd",
        "passcode",
        "secret",
        "clientsecret",
        "apikey",
        "credential",
        "credentials"
    ]
}

enum IOSObservationFactStoreRegistry {
    private static let lock = NSLock()
    private static weak var store: SegmentedFactStore?

    static func attach(_ store: SegmentedFactStore) {
        lock.lock()
        self.store = store
        lock.unlock()
    }

    static func detach(_ store: SegmentedFactStore) {
        lock.lock()
        if self.store === store {
            self.store = nil
        }
        lock.unlock()
    }

    static func enqueue(_ payload: SanitizedFactPayload) {
        lock.lock()
        let target = store
        lock.unlock()
        target?.record(payload.data, partitionId: payload.partitionId)
    }
}
