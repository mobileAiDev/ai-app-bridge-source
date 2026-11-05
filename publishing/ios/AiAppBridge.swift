import Foundation
import AiAppBridgeIOSRuntime

public typealias AiAppBridgeFlutterActionHandler = AiAppBridgeIOSRuntime.AiAppBridgeFlutterActionHandler
public typealias CaptureInput = AiAppBridgeIOSRuntime.CaptureInput
public typealias AppendReceipt = AiAppBridgeIOSRuntime.AppendReceipt
public typealias CaptureQuery = AiAppBridgeIOSRuntime.CaptureQuery
public typealias CaptureCoverage = AiAppBridgeIOSRuntime.CaptureCoverage
public typealias CaptureFactRef = AiAppBridgeIOSRuntime.CaptureFactRef
public typealias CapturePage = AiAppBridgeIOSRuntime.CapturePage
public typealias CaptureWatermark = AiAppBridgeIOSRuntime.CaptureWatermark
public typealias ClearReceipt = AiAppBridgeIOSRuntime.ClearReceipt
public typealias StreamStatus = AiAppBridgeIOSRuntime.StreamStatus
public typealias CaptureStoreStatus = AiAppBridgeIOSRuntime.CaptureStoreStatus
public typealias ByteBudgets = AiAppBridgeIOSRuntime.ByteBudgets
public typealias CountCaps = AiAppBridgeIOSRuntime.CountCaps
public typealias MobileCaptureStore = AiAppBridgeIOSRuntime.MobileCaptureStore

public final class AiAppBridge {
    public static let shared = AiAppBridge()
    private let runtime = AiAppBridgeIOSRuntime.AiAppBridge.shared

    private init() {}

    public func start(appName: String = "") {
        // The consumer's build configuration controls activation of the binary core.
        #if DEBUG
        runtime.start(appName: appName)
        #endif
    }

    @discardableResult
    public func setFlutterActionHandler(_ handler: @escaping AiAppBridgeFlutterActionHandler) -> String {
        runtime.setFlutterActionHandler(handler)
    }

    public func clearFlutterActionHandler(token: String) {
        runtime.clearFlutterActionHandler(token: token)
    }

    public func checkFlutterAction(_ body: String) -> String {
        runtime.checkFlutterAction(body)
    }

    public func updateFlutterSnapshot(_ snapshotJson: String) {
        runtime.updateFlutterSnapshot(snapshotJson)
    }

    public func recordFlutterCapture(method: String, payloadJson: String,
                                     completion: @escaping ([String: Any]) -> Void) {
        runtime.recordFlutterCapture(method: method, payloadJson: payloadJson, completion: completion)
    }

    public func recordLog(level: String = "info", tag: String, message: String, data: Any? = nil) {
        runtime.recordLog(level: level, tag: tag, message: message, data: data)
    }

    public func recordNetwork(source: String = "sdk", method: String, url: String,
                              statusCode: Int = -1, durationMs: Int64 = -1,
                              requestHeaders: Any? = nil, responseHeaders: Any? = nil,
                              requestBody: String? = nil, responseBody: String? = nil,
                              error: String? = nil) {
        runtime.recordNetwork(source: source, method: method, url: url, statusCode: statusCode,
                              durationMs: durationMs, requestHeaders: requestHeaders,
                              responseHeaders: responseHeaders, requestBody: requestBody,
                              responseBody: responseBody, error: error)
    }

    public func recordState(namespace: String = "app", key: String, value: Any?) {
        runtime.recordState(namespace: namespace, key: key, value: value)
    }

    public func recordEvent(category: String = "app", name: String, data: Any? = nil) {
        runtime.recordEvent(category: category, name: name, data: data)
    }
}
