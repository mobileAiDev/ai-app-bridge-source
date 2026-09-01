# Design

AI App Bridge gives agents one observable operation loop across Android, iOS,
Flutter, WebView/H5/CDP, WKWebView, and desktop Web Bridge targets:

1. Observe structured app state.
2. Persist observations and action receipts as facts.
3. Let the agent decide the semantic meaning and next action.
4. Act, pause, resume, cancel, or switch executor without losing context.

## Canonical operation contract

- MCP exposes only `capabilities` and `run`. High-level command names are
  syntax within that contract, not separate entry points.
- Ordinary commands, Intent, and Script use the same target identity,
  feedback, evidence references, and FactStore timeline.
- Intent and Script always create observable operations. `managed` asks the
  agent at planned decision points; `autonomous` executes an agent-approved
  plan continuously. Both remain persistable, queryable, pausable,
  resumable, cancellable, and open to agent intervention.
- The runtime reports mechanical facts such as dispatch receipts, hit
  components, generations, changed/stable observations, and persistence
  health. Only the agent decides whether a business goal succeeded, whether a
  UI transition is expected, or whether an operation should continue.
- Every object result includes `_feedback`; callers may select `auto` or
  `full`, but cannot disable feedback.

## FactStore

Segmented mmap is the only authoritative fact-payload store on Host, Android,
iOS, and Flutter-iOS. Each partition has an independent quota so logs or
network traffic cannot consume the whole budget. Host SQLite is a separate,
rebuildable query projection with its own 1 GiB budget; it stores locations and
dedupe metadata, never authoritative payloads, and never shares mmap eviction.

Operations, UI generations, compact summaries, full-tree and screenshot
references, logs, network facts, state/events, decisions, checkpoints, and
execution receipts use the same target- and operation-scoped timeline. Agents
read it incrementally by opaque cursor and fetch full artifacts only when the
compact evidence is insufficient.

## Boundaries

- Android runtime SDK: local HTTP bridge, Android View tree, native WebView DOM, capture buffers, public record APIs, foreground Activity tracking.
- Android Gradle plugin: debug-only instrumentation such as OkHttp auto capture.
- Flutter plugin: WidgetInspector snapshots, runtime actions, Flutter log/network/state/event forwarding, Flutter H5 adapter registry.
- iOS runtime SDK: UIKit tree, WKWebView DOM/eval, screenshot, log/network/state/event buffers, and Flutter iOS evidence forwarding.
- Desktop Web SDK/provider: browser-page DOM/log/network/state/event evidence and whitelisted commands through Web Bridge sessions.
- Desktop MCP provider: operation control, FactStore query projection, ADB,
  UIAutomator, screenshots, device input, devicectl,
  WebDriverAgent/XCUITest, Web Bridge session hosting, and port forwarding.

The core runtime must not depend on a business network stack or business page code.

## Observation cadence

Targets write relevant state changes proactively. The agent can also long-poll
operation progress or query FactStore while an executor is running. A changed
generation is evidence, not an error verdict: the agent correlates it with the
recent action, timestamps, page summary, and other facts before deciding.
