# AI App Bridge Desktop MCP Provider

The AI App Bridge desktop MCP provider supports Android native apps, Android WebView/H5/CDP,
Flutter apps on Android and iOS, iOS native apps via `AiAppBridgeIOS` plus
WebDriverAgent/XCUITest, WKWebView, and desktop Web Bridge sessions.

Command domains:

- `core`: `status`, `tree`, `uia-tree`, `screenshot`, `logs`, `network`, `state`, `events`
- `app`: `install-apk`, `clear-app-data`, `launch-*`, `freeze-app`, `thaw-app`, `permission-*`, `appops-set`
- `action`: `tap`, `tap-text`, `tap-uia-text`, `input-text`, `swipe`, `keyevent`, `wait-text`, `keyboard-state`, `hide-keyboard`
- `flutter`: `flutter-tree`, `flutter-nodes`, `flutter-action`, `tap-flutter-text`, `input-flutter-text`, `scroll-flutter`
- `webview`: `h5-*`, `flutter-h5-*`, `webview-pages`, `webview-network`, `webview-console`
- `ios`: `ios-devices`, `ios-doctor`, `ios-setup`, `ios-*` runtime evidence, WDA tree/tap/input/swipe, WKWebView, and Flutter iOS
- `web`: `web-session-start`, `web-sessions`, `web-status`, `web-dom`, `web-logs`, `web-network`, `web-state`, `web-events`, `web-command`, `web-click`, `web-input`, `web-wait`, `web-scroll`
- `diagnostics` / `advanced`: `logcat`, `intent`, `batch`, `execution`, `forward`, `remove-forward`

MCP exposes exactly two tools: call `capabilities` to discover domains,
commands, and options, then call `run` with the selected command. High-level
command names are syntax inside this canonical contract, not separate tools or
a second execution interface.

```bash
npm install -g @mobileaidev/ai-app-bridge
ai-app-bridge-mcp --help
```

Configure `ai-app-bridge-mcp` as the MCP server, then call `capabilities` and
`run`. The repository's raw Node command dispatcher is an internal provider and
test seam; it is not installed as another product entry.

AI agents, model clients, automation frameworks, and IDE MCP clients reading
this README should load `skills/ai-app-bridge-use/SKILL.md` before operating
apps through MCP. If the client supports skills or project instructions, load
that file as the dedicated usage guide. If it does not, include the file content
in the system/developer/project instructions for the task. Codex-compatible
clients can copy the repo folder `skills/ai-app-bridge-use` into their skills
directory, for example `$CODEX_HOME/skills/ai-app-bridge-use` on macOS/Linux or
`%USERPROFILE%\.codex\skills\ai-app-bridge-use` on Windows, then restart or
refresh the session.

MCP exposes one canonical surface so every command follows the same
routing and execution rules:

- `capabilities` lists supported targets, command domains, command names, and optional argument names.
- `run` executes a selected command with command-specific arguments.

This keeps install, data reset, launch, UI action, Flutter, WebView/H5/CDP,
iOS, Web Bridge, logcat, network, permission, batch, and port-forward
capabilities discoverable without exposing dozens of full schemas at session start.

For `tap-flutter-text`, a text-only call remains valid when the current
operable tree contains one physical target. If the same text identifies
multiple controls, pass the selected `page-summary.coreElements[].key` as
`elementKey` (preferred), or an explicit one-based `occurrence`. A missing or
stale key returns a structured selector error and never falls back to tapping
the first text match.

## Observable operation model

Ordinary commands, Intent, and Script share target identity, mandatory
`_feedback`, FactStore correlation, and action serialization. `intent`, `batch`,
and proxies such as `install-apk` always create an operation. Use `execution`
to read incremental progress or to `decide`, `pause`, `resume`, and `cancel`
while the executor is running.

`managed` lets the agent choose at planned decision points. `autonomous` runs a
previously approved plan without a model round trip between ordinary steps.
Both modes remain observable and persist every step; both stop at safe points
when paused, and neither turns dispatch success, a hit component, or a changed
UI generation into semantic success. The agent makes that judgment from the
current summary and correlated facts.

The MCP server accepts both standard `Content-Length` framed JSON-RPC messages
and single-line JSON messages. Responses use the format of the first request on
that connection, so standard MCP clients keep framed responses while local
Node REPL scripts can send and read one JSON object per line.

## Persistent facts and action feedback

The MCP process keeps one in-process connection path per target, serializes
mutations for the same target, and continuously collects incremental
`logs`/`network`/`state`/`events` facts after an explicit target is used. Android
App logs come from that App's in-process `logs` stream by default; the collector
does not attribute device-wide logcat to the App. Device logs are enabled only
with the additive `deviceLogScope: "device"` option and are stored as an
explicit device target. One bounded stream is then reused per explicit serial.
The default buffers are `main`, `system`, and `crash`; sensitive `radio`,
`security`, and `kernel` buffers still require explicit `deviceLogBuffers`.
The observer keeps at most 32 targets and retires a target after 30 minutes
without an explicit operation. Its limit, expirations, evictions, failures, and
dropped-log counters are visible in `_feedback.observer`.

Facts are durably appended to segmented files through the bundled native
`mmap` core. A SQLite projection contains only rebuildable query locations and
dedupe metadata; it never stores the authoritative fact payload. Segmented mmap
is the only payload store, and native-load, corruption, lock, or recovery errors
never switch to a second storage engine.

The Host MCP default `auto` mmap profile selects 1 GiB when total disk capacity
is at least 32 GiB and at least 8 GiB is available, 512 MiB at 16/4 GiB,
256 MiB at 4/2 GiB, and 64 MiB otherwise. If even the 64 MiB profile plus the
256 MiB safety reserve does not fit, persistence is disabled instead of
consuming the reserve. Explicitly select a Host mmap profile with
`AI_APP_BRIDGE_FACT_STORE_PROFILE=1gb`, `512mb`, `256mb`, or `64mb`, or override the directory with
`AI_APP_BRIDGE_FACT_STORE_PATH`. The default macOS path is
`~/Library/Caches/ai-app-bridge/fact-store-v1`.

Partitions have independent hard shares of the total budget: network 25%, UI
18%, App logs 10%, device logs 7%, state/events 10%, actions 13%, notes 5%, and
index facts 2%. The remaining 10% covers mmap manifests, recovery, and critical
control operations. The rebuildable Host SQLite projection has its own 1 GiB
budget and never competes with or evicts mmap facts. Feedback reports the
selected profile, disk selection inputs, segment size, storage health, gaps,
and dropped records. When the SQLite projection is unavailable, Host queries
scan the authoritative mmap segments with bounded cursors. If authoritative
persistence is unavailable, reads report the storage state and mutations are
rejected before dispatch; the server never labels an in-memory buffer as
persistent.

The automatic collector persists network metadata and redacted headers. It
stores raw body byte counts plus omission flags, not request or response body
content. An explicit live `network` read keeps its existing behavior. Each fact
also carries a canonical target key, App identity, runtime epoch, global
sequence, timestamps, and an action id when correlation is available.

Evidence commands read the persisted timeline without adding a new
top-level command. Pass `history: true`, then reuse the returned opaque
`factCursor` for the next page. `events`/`ios-events`/`web-events` additionally
accept `includeActions: true` to return correlated execution records:

```json
{
  "command": "events",
  "packageName": "io.github.mobileaidev.aiappbridge.sample",
  "history": true,
  "includeActions": true,
  "arguments": { "limit": 100 }
}
```

Every normal object result keeps its command fields and always adds `_feedback`;
feedback cannot be disabled.
The default `auto` mode does not add post-action
UI polling, trees, or screenshots. `feedback: "full"` waits briefly for a correlated UI event; when no
change is observed, it returns an inconclusive result plus current tree and
screenshot references instead of claiming success. Observer health, runtime
epoch, dropped-log counters, and persisted fact references are reported in the
same feedback object.

For a coordinate tap on the foreground Android App, `auto`/`full` feedback uses
one App-local bridge request and reports the actual hit View, bounds, window,
and touch handling result. System UI and non-target foreground taps keep the
single-ADB path and report that App-local component feedback is unavailable.
The request id is carried into synchronous runtime log/network/state/event
records. Later asynchronous records are correlated by the bounded action
timeline instead of being presented as an exact runtime binding.

Generated Android and iOS screenshot artifacts share the same automatic
lifecycle: at most 20 files per screenshot prefix, no older than 24 hours, and
at most 64 MB total. An explicitly supplied `outFile` is user-owned and is not
automatically removed. Screenshot bytes remain files and are never copied into
the fact database.

For multi-step app automation, use `run` with `command: "batch"` and the
canonical bounded Script recipe:
steps may be optional, branch on an earlier status or bounded JSON path, use a
soft total deadline, and retry only under the explicit mutation-safety rules.
Script steps default to `dispatch` verification: put semantic postconditions in
explicit wait, page-summary, or decision steps. Setting `verification: "effect"`
opts mutating steps into correlated post-action observation (`feedback: "full"`
is supplied when omitted); read-only steps still use their command result.
Steps execute within one observable Script operation, so the model does not
have to decide between every known-safe click. The agent may monitor its facts
in parallel and intervene before the next mutation:

```json
{
  "command": "batch",
  "operationId": "login-recipe-1",
  "executionMode": "autonomous",
  "arguments": {
    "version": 1,
    "maxDurationMs": 30000,
    "defaults": {
      "packageName": "io.github.mobileaidev.aiappbridge.sample",
      "requestId": "login-recipe-1"
    },
    "steps": [
      { "id": "launch", "command": "launch-app" },
      { "id": "wait-home", "command": "wait-text", "required": false, "arguments": { "targetText": "Home" } },
      { "id": "capture-logs", "command": "logs", "when": { "step": "wait-home", "status": "passed" }, "arguments": { "limit": 20 } }
    ],
    "stopOnError": true
  }
}
```

Retries are capped at five attempts. Mutations are never replayed after an
ambiguous dispatch. A mutation retry additionally requires
`allowRedispatch: true`, a stable request id, a definite failed verdict, and a
durable execution-ledger receipt. Batch removes model/network round trips; it
does not remove the device's actual touch, rendering, or stability time.

For dynamic or transient screens, MCP agents can use `freeze-app`/`thaw-app` as
an optional stabilization control: thaw before reads, actions, waits, or
captures; freeze after evidence capture only when a changing UI would make
reasoning unreliable; and thaw before the next app operation or before
finishing so the app is not left frozen. Static screens and ordinary form
flows usually do not need freezing.
For visible state changes such as panels, dialogs, page transitions, tabs, or
button-triggered content, verify with both `screenshot` and `tree`/`uia-tree`;
do not conclude success from UI tree alone.

WebView network and console capture use Android WebView DevTools/CDP when the
target app is debuggable and WebView debugging is enabled.

iOS commands use Xcode `devicectl` for device/app/screenshot operations, the
AiAppBridgeIOS runtime for in-app evidence, and WebDriverAgent/XCUITest for
full-control taps, input, swipes, and external UI tree reads. `ios-setup`
can start the vendored `appium-webdriveragent` project when `--start-wda` and
`--team-id` are supplied. On physical devices, reuse the returned WDA URL for
later WDA commands; it may be a CoreDevice tunnel such as
`http://[fdxx::1]:8100`. It returns explicit blockers for Developer Mode,
device preparation, signing, or WDA reachability instead of silently
downgrading iOS capability.

`input-text` first uses the app bridge native text endpoint. This is required
for Chinese and other Unicode text because `adb shell input text` is ASCII-only
on many Android 16 devices; ASCII text can still fall back to ADB when an older
bridge runtime is running.

When `screenshot` runs without `outFile`, the provider writes a unique
PNG under a git-ignored project artifact directory. Gradle, Android, and Flutter
projects normally use `build/ai_app_bridge_artifacts`; Node projects can use
`node_modules/.cache/ai_app_bridge_artifacts`; Swift projects can use
`.build/ai_app_bridge_artifacts`. If the current git worktree has no ignored
artifact candidate, generated defaults go under `.git/ai_app_bridge_artifacts`
so they cannot dirty the repository root. It keeps the newest 20 generated
screenshots for each command prefix. Use `artifactDir` to choose an ignored
directory, or `outFile` when a fixed path is intentional.

`launch-app` queries Android LAUNCHER activities before starting the app. If a
debug dependency exposes multiple launcher entries, it returns
`launcher_ambiguous` with the candidates instead of guessing. Use
`launch-activity` or `launch-app --activity/--component` to choose the intended
entry point explicitly.
