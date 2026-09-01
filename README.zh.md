# AI App Bridge

[English](README.md) | 中文

## 从“AI 写代码”到“AI 完成交付”，让 AI 长出眼睛和手

> **以前：** AI 写完代码，你还要自己跑、自己点、遇到问题自己抓日志、自己抓网络请求、自己判断。
>
> **现在：** AI 写完代码，可以自己构建安装 App、自动操作 UI 功能路径、读取真实 UI 状态、检查网络和日志，并完成验收。

AI App Bridge 让自主 AI agent 可以直接接入正在运行的 Android、iOS、Flutter、WebView / WKWebView 和桌面 Web 目标。Agent 可以读取当前屏幕，操作原生 UI 和 Web 内容，读取 View tree / Widget tree / DOM，采集网络请求和日志，验证结果，并基于真实证据持续迭代。

它的核心目标是让 AI agent 按“观察 -> 操作 -> 读取结果 -> 验证 -> 继续迭代”的方式自主推进，而不是在缺少运行证据时猜测。

## 能力索引

支持目标：

- Android native app：debug runtime 提供应用内证据，ADB/UIAutomator 提供设备级截图、tree 和动作
- Android WebView/H5：runtime DOM/eval/click/input/wait/scroll，以及可选 DevTools/CDP 网络和 console 捕获
- Flutter Android/iOS：widget 快照、可操作节点、runtime action、文本输入、滚动和 H5 adapter
- iOS native app：`AiAppBridgeIOS` 提供 UIKit/WKWebView/logs/network/state/events，WebDriverAgent/XCUITest 提供截图、UI tree、tap、input、swipe 和系统 UI
- 桌面 Web Bridge session：浏览器 SDK 提供 DOM、logs、network、state、events、白名单 command、click/input/wait 和 scroll

MCP 命令域：`core`（`status`、`tree`、`uia-tree`、`screenshot`、`logs`、`network`、`state`、`events`）、`app`（安装、清数据、启动、freeze/thaw、权限、appops）、`action`（tap、input、swipe、keyevent、wait、keyboard）、`flutter`、`webview`、`ios`、`web`、`diagnostics`、`advanced`（`intent`、`batch`、`execution`、端口转发）。

MCP 只有 `capabilities` 和 `run`：先用 `capabilities` 发现 domain、command 和 options，再用 `run` 执行选定命令。高层命令名只是 canonical operation 协议内的语法，不是并行工具或另一套入口。

## 解决的问题

移动端自动化如果只依赖截图，AI 很容易在关键细节上猜错。要让 AI 自主迭代，运行时需要同时提供两类能力：看清当前应用状态，并执行下一步动作。

- 当前页面处在什么状态？
- 原生 View、WebView DOM、Flutter Widget 的真实结构是什么？
- 哪些元素可以点击、输入或滚动？WebView 中能执行哪些脚本？
- 如何精准地操作 UI 和输入内容？
- 执行动作后产生了哪些网络请求、日志、状态变化和事件？
- 修改代码或触发操作后，应用是否真的进入了预期状态？

## 模块结构

```text
android/ai-app-bridge-android          Android runtime SDK
android/ai-app-bridge-gradle-plugin   Debug 构建插桩插件
ios/ai-app-bridge-ios                 iOS Swift runtime SDK
flutter/ai_app_bridge_flutter         Flutter 插件
web/ai-app-bridge-web                 桌面 Web Bridge session 的浏览器 SDK
desktop/ai-app-bridge-cli             桌面 MCP provider 和内部命令 adapter
examples/android-native-sample        干净的 Android 示例应用
examples/ios-native-sample            用于 runtime 安装验证的干净 iOS 示例应用
docs                                  设计、集成和测试文档
```

## 核心能力

- 本地 bridge 状态查询：从 `127.0.0.1:18080` 开始自动选择可用端口
- Android View tree、窗口树和截图
- 原生 UI 操作，以及桌面端 ADB / UIAutomator 兜底操作
- iOS UIKit tree、WKWebView DOM/eval、截图，以及 XCUITest/WebDriverAgent 操作
- 原生 Android WebView DOM 快照和 JavaScript 执行
- Debug WebView DevTools/CDP 网络请求和 console 捕获
- Flutter Widget 快照、语义动作信息和运行时动作处理
- Flutter H5 操作和 DOM 快照，通过 Dart 层 H5 adapter 暴露
- 桌面 Web Bridge session，通过浏览器 SDK 暴露 DOM/log/network/state/event 证据和白名单页面命令
- 日志、网络请求、状态和事件缓冲区，支持 `sinceId` / `sinceMs` 增量读取
- Host、Android、iOS 和 Flutter-iOS segmented mmap FactStore，按分区独立限额、持久化 action/证据关联并支持不透明游标
- 原生、Flutter 和 Web 的 UI 变化/动画批次观察，记录 changed/stable 事件
- 目标连接复用、同目标动作串行、幂等 request id 和必需的结构化反馈
- 可观测 Intent/Script operation，支持运行中进度、agent 决策、安全点 pause/resume、cancel 和基于 FactStore 的介入
- Debug Gradle 插件支持 OkHttp HTTP 自动捕获
- 桌面 MCP stdio provider，方便 AI 工具接入运行时能力

UI 观察会有界记录语义/渲染变化批次、焦点和输入元数据、对话框/窗口/路由以及稳定点；它不是持续录像或逐帧截图。需要完整视觉状态时，Agent 再按需读取 tree 和 screenshot。

## Android 快速接入

在目标 App 的 debug 构建里引入 Android runtime SDK：

`settings.gradle.kts`：

```kotlin
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        maven("https://jitpack.io")
    }
}
```

`app/build.gradle.kts`：

```kotlin
dependencies {
    debugImplementation("com.github.mobileAiDev.ai-app-bridge:ai-app-bridge-android:0.2.8")
}
```

Runtime SDK 会在 debuggable Android 应用中通过 init provider 自动启动。
Android runtime 支持 `minSdk 19+`。

对于未接入 runtime、系统弹窗或跨 App 页面，桌面 provider 会按需使用
UiAutomator2。发布的桌面 npm 包已经内置匹配版本的 UiAutomator2 server
依赖，并在首次需要时通过 ADB 校验、安装和复用两个独立的 Android test
package；它们没有 LAUNCHER Activity，因此不会在桌面生成图标。已授权的 ADB
连接通常可以静默安装，但部分 OEM 的“USB 安装”或安全扫描策略仍可能要求用户
首次确认。这个 test runner 不能合并进普通目标 App 的 runtime SDK：Android 的
跨 App instrumentation 需要独立 package 身份；目标 App 内的 runtime SDK 负责
毫秒级的进程内语义树，UiAutomator2 只补充黑盒/系统级 UI。

ADB shell 超时后的 transport reconnect 默认关闭，因为 reconnect 会让同一设备上
现有的端口转发和 warm provider session 全部失效。`page-summary` 及显式开启的后台
observer 属于只读观察，即使单个证据源超时也只会降级/失败，不会重置 transport。
只有确实需要主动恢复时，才应通过 CLI 的 `--adb-timeout-recovery true` 或环境变量
`AI_APP_BRIDGE_ADB_TIMEOUT_RECOVERY=true` 显式开启。

可选的 OkHttp 自动捕获由 debug Gradle 插件提供：

`settings.gradle.kts`：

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
            if (requested.id.id == "io.github.mobileaidev.aiappbridge.android") {
                useModule("com.github.mobileAiDev.ai-app-bridge:ai-app-bridge-gradle-plugin:${requested.version}")
            }
        }
    }
}
```

`app/build.gradle.kts`：

```kotlin
plugins {
    id("io.github.mobileaidev.aiappbridge.android") version "0.2.8"
}

aiAppBridge {
    setOkHttpCaptureEnabled(true)
}
```

同一个插件会自动选择 AGP backend：AGP 7+ 使用新版 Android Components instrumentation，AGP 4.x 使用 legacy Transform API。

## iOS 快速接入

在 debug 构建里通过 Swift Package Manager 引入 Swift runtime：

```swift
.package(url: "https://github.com/mobileAiDev/ai-app-bridge.git", from: "0.2.11")
```

在 debug app 进程启动一次 runtime：

```swift
#if DEBUG
import AiAppBridgeIOS

AiAppBridge.shared.start(appName: "your_ios_app")
#endif
```

安装并配置桌面 MCP provider，通过 `capabilities` 发现 `ios-doctor` 和 `ios-setup`，再通过 `run` 执行。

iOS 完整控制需要 Xcode、已信任且解锁的真机、已开启 Developer Mode、App 内 debug runtime，以及已签名并可访问的 WebDriverAgent/XCUITest。桌面 provider 内置 `appium-webdriveragent`，可由 `ios-setup` 使用 `teamId` 和 `startWda` 启动，并默认使用唯一的 WDA bundle id；需要时可指定 `wdaBundleId`。WDA 与 Android UiAutomator2 test runner 一样是独立的测试 Runner，不能嵌入普通 App SDK 后获得跨 App 控制；真机首次部署可能涉及签名、Developer Mode 或信任确认。真机上后续命令应复用 setup 返回的 WDA URL，它可能是 CoreDevice tunnel，例如 `http://[fdxx::1]:8100`，不一定是 `127.0.0.1`。

## Flutter 快速接入

Flutter 项目只需要添加 pub 包。插件的 Android debug variant 会自动引入 `ai-app-bridge-android` runtime，用来启动设备内本地 bridge server；iOS plugin 会在 debug app 进程中启动 Swift runtime。release 构建不应自动暴露 debug runtime。

添加 Flutter 插件：

```yaml
dependencies:
  ai_app_bridge_flutter: ^0.2.4
```

初始化一次：

```dart
import 'package:ai_app_bridge_flutter/ai_app_bridge_flutter.dart';
import 'package:flutter/widgets.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  AiAppBridge.instance.initialize(appName: 'your_app_name');
  runApp(const MyApp());
}
```

Flutter WebView DOM 支持需要注册 H5 adapter，因为 WebView controller 在 Dart 层：

```dart
AiAppBridge.instance.registerH5Adapter(
  AiAppBridgeH5Adapter(
    id: 'main-webview',
    source: 'webview_flutter',
    evaluateJavascript: (script) {
      return controller.runJavaScriptReturningResult(script);
    },
  ),
);
```

## 连接 AI Agent

每个正常对象结果都带 `_feedback`，且不能关闭。`auto` 返回即时机械证据，`full` 可额外等待关联 UI 证据；只有 agent 能判断这些事实是否满足业务目标。Intent、Script 和 `install-apk` 这类高层代理在 `managed` 与 `autonomous` 模式下都是可观测 operation，运行中可通过 `execution` 查询或控制。

Segmented mmap 是唯一权威事实 payload store。Host SQLite 只是独立 1 GiB、可从 mmap 重建的查询投影，不保存权威 payload，也不与 mmap 共享配额或淘汰。

### 给 AI agent / 模型客户端的强制使用说明

如果你是正在阅读本 README 的 AI agent、模型客户端、自动化框架或 MCP 调用方：在使用 AI App Bridge 操作 app 前，必须加载本仓库的 `ai-app-bridge-use` 使用规范。

- 如果你的客户端支持 skill / project instructions / custom instructions，把 `skills/ai-app-bridge-use/SKILL.md` 作为专用规范加载。
- 如果你的客户端不支持 skill，至少把 `skills/ai-app-bridge-use/SKILL.md` 的内容加入本次任务的系统提示、开发者提示或项目说明。
- 如果你使用 Codex 或兼容 Codex skill 目录的客户端，可以把本仓库的 `skills/ai-app-bridge-use` 复制到该客户端的 skills 目录，然后重启或刷新会话。

安装本仓库内置 skill / 使用规范到 Codex 兼容目录。

macOS / Linux：

```bash
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
mkdir -p "$CODEX_HOME/skills"
cp -R skills/ai-app-bridge-use "$CODEX_HOME/skills/ai-app-bridge-use"
```

Windows PowerShell：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex\skills" | Out-Null
Copy-Item -LiteralPath "skills\ai-app-bridge-use" -Destination "$env:USERPROFILE\.codex\skills\ai-app-bridge-use" -Recurse -Force
```

### 安装 MCP server

```bash
npm install -g @mobileaidev/ai-app-bridge
```

在你的 AI agent / 模型客户端 / IDE 的 MCP 配置里添加。

macOS / Linux：

```json
{
  "mcpServers": {
    "ai-app-bridge": {
      "command": "ai-app-bridge-mcp"
    }
  }
}
```

Windows：

```json
{
  "mcpServers": {
    "ai-app-bridge": {
      "command": "cmd",
      "args": ["/c", "ai-app-bridge-mcp"]
    }
  }
}
```

## 仅限 debug 构建

AI App Bridge 会暴露运行时检查和操作能力，建议只在 debug 构建接入。除非已经完成针对自身环境的安全评审，否则不要把它打进 production / release 包。

## 开源协议

AI App Bridge 使用 [Apache License 2.0](LICENSE) 开源。

如果你分发修改后的版本，请保留许可证和版权声明，并明确说明你的版本基于或修改自 AI App Bridge。详见 [NOTICE](NOTICE)。
