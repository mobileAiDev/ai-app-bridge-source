# AI App Bridge

AI App Bridge connects AI agents to running Android, iOS, Flutter and Web applications for inspection, interaction and verification.

This is the public distribution repository. Version **__VERSION__** is a distribution preview. Full development sources, tests and build workflows are maintained separately. Packages include the runtime and integration code required by each ecosystem.

## Install the CLI

```sh
npm install -g @mobileaidev/ai-app-bridge@__VERSION__
ai-app-bridge --help
```

Or run without a global installation.

```sh
npx --yes @mobileaidev/ai-app-bridge@__VERSION__ --help
```

The npm `distribution` tag selects this preview. The stable `latest` tag is retained until the preview is promoted. Supported native prebuilds cover macOS arm64/x64, Linux arm64/x64 and Windows x64. The package includes client setup, MCP, recipes and the Script SDK.

## Android

Keep the existing JitPack repository and Maven coordinates. Select the preview version explicitly.

```kotlin
repositories {
    google()
    mavenCentral()
    maven("https://jitpack.io")
}

dependencies {
    debugImplementation("com.github.mobileAiDev.ai-app-bridge:ai-app-bridge-android:__VERSION__")
}
```

The eight modules remain `ai-app-bridge-android`, `ai-app-bridge-gradle-plugin`, `ai-app-bridge-test-core`, `ai-app-bridge-test-instrumentation`, `ai-app-bridge-test-espresso`, `ai-app-bridge-test-espresso-web`, `ai-app-bridge-test-compose` and `ai-app-bridge-test-uia`. Their binaries and transitive dependency metadata are frozen under `repository/`.

For the Gradle plugin DSL, add JitPack to `pluginManagement.repositories` and map both plugin IDs to the plugin module.

```kotlin
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
        maven("https://jitpack.io")
    }
    resolutionStrategy {
        eachPlugin {
            if (requested.id.id in setOf("io.github.mobileaidev.aiappbridge.android", "io.github.mobileaidev.aiappbridge.test")) {
                useModule("com.github.mobileAiDev.ai-app-bridge:ai-app-bridge-gradle-plugin:${requested.version}")
            }
        }
    }
}
```

## iOS

Keep the same Swift Package repository and `AiAppBridgeIOS` product.

```swift
.package(url: "https://github.com/mobileAiDev/ai-app-bridge.git", exact: "__VERSION__")
```

```swift
import AiAppBridgeIOS
AiAppBridge.shared.start(appName: "My App")
```

The package downloads a checksum-pinned XCFramework for iOS 13 and later. It includes arm64 devices and arm64/x86_64 simulators. The public adapter compiles with the consuming app, so `start()` remains inactive in Release builds. Only the adapter and public Swift interfaces are distributed as Swift text.

## Flutter

```yaml
dependencies:
  ai_app_bridge_flutter: __VERSION__

dev_dependencies:
  ai_app_bridge_test: __VERSION__
```

The optional test package belongs in `dev_dependencies`. Flutter's Dart integration and native plugin registration remain in the package. The iOS runtime is precompiled and supports CocoaPods and SwiftPM. Android uses the same JitPack SDK coordinate.

Bridge runs in Debug builds. Android Profile builds require explicit `--dart-define=AI_APP_BRIDGE_PROFILE=true`; regular Profile and Release builds omit the Android runtime. iOS Release activation remains disabled.

## Web

```sh
npm install @mobileaidev/ai-app-bridge-web@__VERSION__
```

The package provides the existing CommonJS and browser global entry points, minified without source maps. It includes usage examples.

## Artifacts and integrity

[GitHub Releases](https://github.com/mobileAiDev/ai-app-bridge/releases/tag/__VERSION__) provides the same frozen npm, Flutter and iOS archives. `distribution.json` records their SHA-256 checksums. `manifest.json` covers Android Maven files. Verify a checked-out distribution with `shasum -a 256 -c checksums.sha256`.

This branch has an independent distribution history. Historical source branches, tags and releases remain available during migration and are managed separately. Issues continue at [the existing tracker](https://github.com/mobileAiDev/ai-app-bridge/issues).

License and third-party notices accompany the packages in `LICENSE` and `NOTICE`.
