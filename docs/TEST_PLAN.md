# Test Plan

## Canonical regression gate

Cross-platform provider work is allowed only when every public command still
routes through the canonical MCP operation contract. Before merging provider,
Web, mini program, iOS, or desktop-target changes, run the smallest available
gate that covers the changed path:

```bash
cd desktop/ai-app-bridge-cli && npm run check
cd web/ai-app-bridge-web && npm test && npm run build
./gradlew :ai-app-bridge-android:build :ai-app-bridge-gradle-plugin:build :ai-app-bridge-gradle-plugin:test
cd ios/ai-app-bridge-ios && swift package dump-package && xcodebuild -scheme AiAppBridgeIOS -destination 'generic/platform=iOS' -sdk iphoneos CODE_SIGNING_ALLOWED=NO build
cd flutter/ai_app_bridge_flutter && flutter analyze --no-pub
```

When a device is available, also run the Android sample flow below. High-level
command names may remain stable, but they must be syntax inside
`capabilities`/`run`; tests must fail if a direct MCP tool, opaque synchronous
Intent/Script path, optional feedback path, or second fact-payload store appears.

## Static Checks

```bash
node -c desktop/ai-app-bridge-cli/bin/ai-app-bridge.js
node -c desktop/ai-app-bridge-cli/bin/mcp-server.js
node -c desktop/ai-app-bridge-cli/bin/ios-provider.js
cd desktop/ai-app-bridge-cli && npm test
node bin/ai-app-bridge.js --help
```

The direct Node invocation above is a module-level provider diagnostic. Product
acceptance uses only MCP `capabilities` and `run`.

## Android sample operation flow

Build and install the sample app, then start the local MCP server. Discover the
commands through `capabilities` and use `run` for the entire flow. Cover status,
Android tree, UIAutomator tree, screenshot, native tap, native WebView DOM
operations, logs, network, state, events, permission state, Flutter snapshot
availability when a Flutter host is present, and OkHttp auto capture when the
plugin is enabled.
It also attaches to the sample WebView through DevTools/CDP and verifies H5
network and console capture.

Use `batch` as the canonical Script operation and supply an `operationId`. While
it runs, prove `execution status` can read incremental progress, `pause` stops
before the next mutation at a safe point, `resume` continues, and `cancel`
produces a persisted terminal fact. Repeat with `managed` and `autonomous`;
both must keep feedback, FactStore persistence, and agent intervention.

## iOS Full-Control Smoke

Prerequisites:

- Xcode is installed and `xcodebuild -version` works.
- The iPhone is trusted, unlocked, and has Developer Mode enabled.
- `xcrun devicectl list devices --json-output <file>` reports `developerModeStatus: enabled` and developer disk image services available.
- A debug iOS app includes `AiAppBridgeIOS` and calls `AiAppBridge.shared.start(...)`.
- WebDriverAgentRunner can be signed and started by `ios-setup --start-wda --team-id <APPLE_TEAM_ID>`, or is already reachable through an explicit `--wda-url`.

Run:

The `node .../ai-app-bridge.js` commands below are internal provider probes.
Repeat the observable app operations through MCP `run`; only that path counts
as product-interface acceptance.

```bash
cd desktop/ai-app-bridge-cli && npm run check
cd ../..
cd ios/ai-app-bridge-ios && swift package dump-package
xcodebuild -scheme AiAppBridgeIOS -destination 'generic/platform=iOS' -sdk iphoneos CODE_SIGNING_ALLOWED=NO build
cd ../..
cd examples/ios-native-sample
xcodebuild -project AiAppBridgeIOSSample.xcodeproj -scheme AiAppBridgeIOSSample -configuration Debug -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
cd ../..

node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-devices
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-doctor --device-id <device-or-udid> --bundle-id <ios.bundle.id>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-setup --device-id <device-or-udid> --bundle-id <ios.bundle.id> --team-id <APPLE_TEAM_ID> --start-wda
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-install-app --device-id <device-or-udid> --app-path <DerivedData>/Build/Products/Debug-iphoneos/AiAppBridgeIOSSample.app
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-launch-app --device-id <device-or-udid> --bundle-id io.github.mobileaidev.aiappbridge.iossample
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-status --device-id <device-or-udid> --bundle-id <ios.bundle.id>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-tree --device-id <device-or-udid> --bundle-id <ios.bundle.id>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-h5-dom --device-id <device-or-udid> --bundle-id <ios.bundle.id>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-uia-tree --bundle-id <ios.bundle.id> --wda-url <wda-url-from-setup>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-tap --bundle-id <ios.bundle.id> --tap-x 120 --tap-y 360 --wda-url <wda-url-from-setup>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-input --bundle-id <ios.bundle.id> --accessibility-id <field-accessibility-id> --clear-first --text "hello" --wda-url <wda-url-from-setup>
node desktop/ai-app-bridge-cli/bin/ai-app-bridge.js ios-swipe --bundle-id <ios.bundle.id> --start-x 160 --start-y 620 --end-x 160 --end-y 220 --duration-ms 500 --wda-url <wda-url-from-setup>
```

If any prerequisite requires a user action, such as enabling Developer Mode, trusting the Mac, unlocking the device, adding an Apple account/team in Xcode, or accepting a signing/device prompt, stop and record the blocker. Do not skip WDA or fall back to a reduced iOS mode for full-control validation.

The included native sample app is only a validation host. It should be built
and installed to prove the Swift runtime works in a real iPhone app before
publishing the Swift package.

## Web Bridge MVP Smoke

Run the SDK/package checks:

```bash
cd web/ai-app-bridge-web && npm test && npm run build
cd desktop/ai-app-bridge-cli && npm run check
```

For an end-to-end web session, start a local desktop Web provider, open a
browser page that calls `createAiAppBridge({ endpoint, token, appName })`,
then verify the provider can read `web-status`, `web-dom`, `web-logs`,
`web-network`, `web-state`, and `web-events`, can run a registered action
through `web-command`, and can exercise DOM helpers through `web-click`,
`web-input`, `web-wait`, or `web-scroll` where the page fixture exposes stable
selectors.

To verify the published npm packages rather than local source:

```bash
npm install -g @mobileaidev/ai-app-bridge@latest
cd web/remote-smoke && npm install && npm run check
```

Then start `ai-app-bridge-mcp`, run `web-session-start`, open
`web/remote-smoke/index.html` with the returned endpoint/token, and verify
`web-dom`, `web-logs`, `web-network`, `web-state`, `web-events`, and
`web-command`.

## External app validation

For unattended real-app runs, use canonical MCP `run` calls to validate at
least `status`, `tree`, `screenshot`, `keyboard-state`, `install-apk`,
`webview-pages`, and `webview-network`. Include a complex open-source native
App, Flutter App, H5/WebView flow, dynamic page, and system/OEM popup path; the
controlled fixtures are regression hosts, not acceptance evidence.

Run four rounds: happy path, state/edge matrix, interruption and recovery, then
code-informed regression. Preserve target identity, `operationId`, generation,
timestamps, FactStore cursor ranges, screenshots, trees, logs/network facts,
action receipts, and agent decisions for every conclusion.

Large Gradle apps should run under an external watchdog that records the last
output timestamp, build process state, and APK artifact presence before killing
a stale run.

On ROMs with managed installers, exercise `install-apk` as the
`android.install_apk` Intent proxy on both a fresh install and reinstall. During
OEM scanning, delayed confirmation, ambiguous buttons, and foreground drift,
the operation must persist and report new generations immediately. The agent,
not the installer helper, decides whether to wait, choose a candidate, pause,
or cancel. The result includes `installMode`, action receipts, final package
state, and FactStore evidence references; those mechanical facts do not by
themselves prove the user goal succeeded.

## Storage and feedback invariants

- Segmented mmap is the only authoritative payload store on every platform.
- Host SQLite is a rebuildable query projection with an independent 1 GiB
  budget; filling or rebuilding it cannot evict mmap facts.
- Partition saturation cannot let one stream consume the full fact budget.
- Corruption, projection failure, low disk, restart, and cursor-gap tests must
  report explicit persistence health; they cannot silently use another payload
  engine or call memory persistent.
- `_feedback` is present for every normal object result. Only `auto` and `full`
  are accepted; neither assigns semantic success.
