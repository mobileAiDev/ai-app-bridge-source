# Canonical Cross-Platform Bridge Design

## Purpose

AI App Bridge is a cross-platform runtime evidence and operation system. The
same product loop applies to every target:

```text
observe -> act -> collect evidence -> verify -> iterate
```

Platform-specific pieces are providers behind one shared agent contract.

## Canonical Contract

- MCP has one product entry: `capabilities` lists command domains and `run`
  executes commands. High-level command names are syntax within this contract.
- Every mutation is represented by the same operation model and produces
  mandatory structured feedback and FactStore references.
- `intent`, `batch`, and high-level proxies such as `install-apk` create
  observable operations. There is no opaque synchronous execution branch.
- `managed` and `autonomous` change who chooses ordinary next steps, not
  whether evidence is persisted or whether the agent can observe, pause,
  resume, decide, or cancel.
- Android app-specific commands continue to use `packageName` or explicit
  `port`; non-Android targets use their own explicit identity.
- New targets use `sessionId`, `targetId`, or provider-specific IDs instead of
  overloading Android `packageName`.
- Mechanical facts never decide semantic success. The agent correlates the
  current generation with action receipts, history, logs, network, screenshots,
  trees, and checkpoints before deciding.

Current MCP domains are discovered through `capabilities`:

```text
core: status/tree/uia-tree/screenshot/logs/network/state/events
app: install/clear-data/launch/freeze/thaw/permissions/appops
action: tap/input/swipe/keyevent/wait/keyboard
flutter: widget tree/nodes/action/tap/input/scroll
webview: Android H5, Flutter H5, WebView CDP pages/network/console
ios: devices/setup/runtime evidence/WDA actions/WKWebView/Flutter iOS
web: session/dom/logs/network/state/events/command/click/input/wait/scroll
diagnostics: logcat
advanced: intent/batch/execution/port-forward
```

## Layers

```text
Agent / MCP client
  |
Desktop MCP operation controller
  |
Provider router
  |-- android provider      existing ADB + in-app HTTP bridge
  |-- flutter provider      existing Android bridge + Flutter action/snapshot
  |-- web provider          browser SDK session + optional CDP/Playwright
  |-- miniprogram provider  JS SDK session + DevTools/ADB reverse helpers
  |-- ios provider          Swift SDK + XCUITest/WebDriverAgent/Safari tools
  `-- desktop provider      app SDK + OS accessibility/CDP where available
```

The provider router is the seam for new platforms. It should not force platform
details into the shared command model.

Providers that require live sessions, such as web and mini program SDK
connections, run inside the MCP/desktop process or a managed session server.
All providers still report into the same operation and FactStore contracts.

## Shared Target Model

Every target exposes a compact status object and a capability map:

```json
{
  "targetType": "android|flutter|web|miniprogram|ios|desktop",
  "targetId": "provider-owned-id",
  "sessionId": "optional-live-session-id",
  "capabilities": {
    "tree": true,
    "dom": true,
    "screenshot": false,
    "logs": true,
    "network": true,
    "state": true,
    "events": true,
    "command": true,
    "assert": true
  }
}
```

Provider commands may expose different capabilities, but common evidence uses
the same target identity, generation, timestamp, operation id, and opaque cursor
behavior.

Target validation should be provider-aware:

- Android app commands require `packageName` or explicit `port`.
- Web commands require `sessionId` or an unambiguous `targetId`.
- Mini program commands require `sessionId` or a provider-owned project/runtime
  target.
- Commands with multiple live candidates must return an ambiguity error and the
  candidate list instead of guessing.

## Fact and evidence model

Every provider contributes to the same FactStore timeline:

- `logs`
- `network`
- `state`
- `events`
- `tree` / `dom` / `a11y`
- `screenshot`
- `status`
- `commandResult`
- operation progress, decisions, checkpoints, and receipts
- compact UI summaries plus references to full trees and screenshots

Segmented mmap is the only authoritative fact-payload store. Android, iOS, and
Host budgets are local to their own device or host. Partition quotas keep
network, App logs, device logs, UI, actions, notes, and index facts from
crowding one another out. Host SQLite is an independent 1 GiB rebuildable query
projection; it never stores payloads and never participates in mmap eviction.

Capture streams keep incremental cursors:

- `sinceId`
- `sinceMs`
- `limit`

Sensitive payload redaction remains mandatory for network and state records.
Every normal result carries `_feedback`; `auto` reports immediate mechanical
feedback, while `full` may wait for correlated UI evidence. Feedback cannot be
disabled and neither mode assigns business success.

## Implementation workstreams

### Operation controller

- Validate target identity before dispatch.
- Route ordinary actions, Intent, and Script through shared feedback,
  persistence, action serialization, and idempotency seams.
- Keep `execution` control outside the target mutation queue so an agent can
  observe or stop a running operation promptly.

### Platform observation

- Android, Flutter, and iOS runtimes emit coalesced UI generations and write
  facts locally before Host collection.
- Web and WebView providers emit DOM/surface changes, console, network, and
  registered command receipts into the same Host timeline.
- System UI providers add external window/dialog evidence without assigning a
  semantic verdict.

### Provider expansion

- Web uses its SDK session and optional CDP/Playwright outer control.
- Mini programs use a JS SDK session plus DevTools/ADB reverse helpers.
- iOS uses Swift runtime evidence plus XCUITest/WebDriverAgent for system UI.
- Desktop uses Web/CDP for Electron/CEF and OS accessibility for native apps.

### Real-app validation

- Validate complex open-source native, Flutter, H5/WebView, dynamic-page, and
  system-popup flows; fixtures only protect local regressions.
- Run managed discovery before autonomous replay, inject drift and blockers,
  and prove the agent can query FactStore and intervene at safe points.

## Regression gate

Any provider-router refactor must pass at least:

```bash
cd desktop/ai-app-bridge-cli && npm run check
./gradlew :ai-app-bridge-android:build :ai-app-bridge-gradle-plugin:build :ai-app-bridge-gradle-plugin:test
cd flutter/ai_app_bridge_flutter && flutter analyze --no-pub
```

When a device is available, also run the Android sample operation flow from
`docs/TEST_PLAN.md`.

## Release And Secret Handling

- npm credentials must be passed through environment variables or local npm
  auth only.
- Credentials must never be written into repository files, shell history,
  generated logs, or progress docs.
- Run package validation and `npm publish --dry-run` before any real publish.
- Publishing requires an explicit final confirmation after the package shape is
  stable and regression checks pass.

## Decision

One canonical contract is the invariant. New platform work enters through
provider-specific sessions, then joins the shared operation, feedback, target
identity, and FactStore schemas before it is exposed to an agent.
