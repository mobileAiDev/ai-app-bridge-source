# 全平台发布与源码可见性核验

核验日期为 2026-11-05。本轮读取的仓库 HEAD 为 `09ca95095fb47ed1322860d6ddb2d65374368e1e`，Node 文档固定到项目使用的 `26.3.0`。本文记录方案与约束，各平台产物仍需经过实际消费者验收。

用户已要求保留旧分支和历史，待稳定后自行决定清理。此次迁移采用新增私有研发仓库、公开产物目录和新版本的方式推进。

## 可执行结论

| 发布端 | 建议交付形式 | 用户能看到的内容 | 需要验证的契约 |
| --- | --- | --- | --- |
| Android | AAR/JAR、POM、插件 Marker、经过核验的元数据 | 二进制、公开资源、接口与许可证 | 既有 JitPack 坐标、传递依赖、SDK/插件接入 |
| iOS | XCFramework，通过 SwiftPM 与 CocoaPods 分发 | Swift 接口、必要公共头、资源与机器码 | 模块/产品名、设备/模拟器、Debug 激活与 Release 行为 |
| npm CLI | 先构建压缩 JS 分发包，后续按需要验证 SEA | 构建后的 JS、启动器、用户可用脚本与资源 | 三个命令入口、安装配置、MCP、共享 Runtime、Script 子进程、native addon |
| Web | 压缩的 JS 构建产物，私下保存 source map | 浏览器实际执行的 JS、公开 API 和协议 | CommonJS、全局变量、直接脚本接入、DOM/H5 行为 |
| Flutter | Dart 适配层配合原生二进制或本机 CLI，逐步收缩适配层职责 | Flutter 框架接入、必要的 Dart API 与回调 | Android/iOS Debug、Android opt-in Profile、integration_test |

“GitHub 默认入口只展示发布物”和“用户下载包后可读取多少实现”需要分别验收。按当前保留历史的要求，旧分支、旧 Tag 和既有包版本仍能提供历史源码。新的独立根提交可以隔离未来研发源码，旧引用的可见性按用户后续决定处理。[GitHub 源码归档](https://docs.github.com/en/repositories/working-with-files/using-files/downloading-source-code-archives)

## Flutter 的发布约束

### 当前实现依赖宿主 Flutter 对象

`ai_app_bridge_flutter` 直接使用 `Element`、渲染树、调度器、手势和 `WidgetInspectorService`。它在 Android/iOS Debug 启用，并允许 Android 在指定 `AI_APP_BRIDGE_PROFILE` 时启用 Profile。`ai_app_bridge_test` 在应用的 integration_test 入口中建立 `WidgetTester` 会话，当前支持 Android 测试构建。这些能力需要接触消费者应用正在运行的 Flutter 对象。[Flutter 实现](/Users/macbook/Documents/CompanyProject/ai-app-bridge/flutter/ai_app_bridge_flutter/lib/ai_app_bridge_flutter.dart)，[测试执行器](/Users/macbook/Documents/CompanyProject/ai-app-bridge/flutter/ai_app_bridge_test/lib/ai_app_bridge_test.dart)

Dart 团队在闭源库分发问题中说明，标准构建以完整程序及其源码为输入，库级分发需要稳定中间格式。维护者给出的可实施方向是公开 Dart 接口，核心采用原生语言并通过 FFI 或平台插件调用。该历史讨论需要结合下面的当前动态模块状态理解。[Dart 团队回复](https://github.com/dart-lang/sdk/issues/42863#issuecomment-665115458)，[原生核心与 Dart 接口示例解释](https://github.com/dart-lang/sdk/issues/42863#issuecomment-688660599)

### AOT、dill 与动态模块的适用范围

- `dart compile` 的 `exe`、`aot-snapshot`、`jit-snapshot` 和 `kernel` 都以程序为编译输入。Kernel 是源码的中间表示，AOT snapshot 由匹配的运行时执行。文档提供的是程序执行入口，复用现有 pub 包 API 还需要额外的链接、类型和运行时集成设计。[Dart 编译产物](https://dart.dev/tools/dart-compile)
- Dart VM 文档说明 `.dill` 保存序列化的 Kernel AST，Flutter 的 frontend server 在开发机生成 Kernel 后送给设备。把 Dart 文件替换为 `.dill` 会引入 Flutter 工具链、平台库、类型解析和热重载集成工作，原包的 `import` 接入仍需验证。[Dart VM 架构](https://github.com/dart-lang/sdk/blob/main/runtime/docs/README.md)
- 当前 Dart Dynamic Modules README 将功能标为早期实验，要求特殊 SDK 构建和宿主预先声明动态接口。字节码 ABI 依赖工具链，宿主和模块还需匹配应用代码与接口。项目现有 Flutter/Dart 版本范围应继续由常规 SDK 路线覆盖，动态模块只能作为单独实验。[Dynamic Modules 当前说明](https://github.com/dart-lang/sdk/blob/main/pkg/dynamic_modules/README.md)
- `flutter build aar` 和 iOS framework 分发用于把 Flutter module 嵌入原生宿主。多个 Flutter engine 各自拥有 UI 与状态，通过平台通道通信。由此推断，另起预编译 Flutter module 仍需原应用内的适配层才能观察原应用的 widget tree。[Add-to-app](https://docs.flutter.dev/add-to-app)，[多 Flutter 实例](https://docs.flutter.dev/add-to-app/multiple-flutters)
- Flutter 官方混淆作用于 Release 编译，针对符号名。当前 SDK 的 Debug、Android Profile 和 integration_test 验收需要各自执行。[Flutter 混淆支持范围](https://docs.flutter.dev/deployment/obfuscate)

### 建议的 Flutter 落地方式

先将 Android/iOS 原生实现替换为已验收二进制，Dart 包保留公共 API、插件注册、宿主对象访问和测试框架调用。然后把可分离的数据处理、协议编排与通用逻辑移动到本机 CLI 或原生核心，给适配层建立明确输入输出边界。原生核心可经平台通道或 FFI 调用。[Dart FFI](https://dart.dev/interop/c-interop)

如果用户接受公开必要的 Dart 适配层，可以沿用现有 pub 包入口。若要求下载包内的 Dart 实现也只向授权客户开放，需要私有 hosted 分发，并把客户可读取的源码范围写入交付约定。Dart 的 Git、path 和 hosted 依赖各有支持方式，公开 pub.dev 包要求依赖来自默认 hosted 服务或 SDK，依赖私有 Git 的壳需要另选分发入口。[Pub 依赖来源](https://dart.dev/tools/pub/dependencies)，[pub.dev 发布要求](https://dart.dev/tools/pub/publishing#prepare-your-package-for-publication)

压缩或重命名后的 Dart 仍由消费者编译，内容仍可读取。采用这类处理时，需要准确称为源码转换产物，并覆盖公开 API、字符串协议、动态访问与调试行为。

## Node 26.3 CLI

### 构建包与 SEA

Node 26.3.0 支持 `--build-sea`，可把单个 CommonJS/ESM 入口嵌入 Node 可执行文件。嵌入入口默认只加载内建模块，文件系统依赖可通过 `createRequire` 加载，或提前打包。`__filename`、`__dirname` 以最终可执行文件定位，资源路径需要重新核对。[Node 26.3 SEA](https://nodejs.org/download/release/v26.3.0/docs/api/single-executable-applications.html)

同版文档要求生成 blob 与目标 Node 版本一致。跨平台生成时要关闭 code cache 和 startup snapshot，启用 code cache 时动态 `import()` 受限。native addon 可以作为资源写到文件后用 `process.dlopen()` 加载，最终仍要按系统和架构验证。[SEA 工具链与 addon 约束](https://nodejs.org/download/release/v26.3.0/docs/api/single-executable-applications.html#generating-single-executable-applications-with---build-sea)

SEA 默认序列化脚本文本。Node 26.3.0 实现中，关闭 startup snapshot 时会把 `main_script` 写入资源，同时可附加 code cache。因此 SEA 内仍可提取嵌入的构建脚本，先压缩再打包能减少研发结构和原始命名的暴露。[Node 26.3 SEA 源码](https://github.com/nodejs/node/blob/v26.3.0/src/node_sea.cc#L727-L785)

V8 cached data 的兼容性受 V8 版本、命令行 flags 与 CPU 特性影响。采用第三方 bytecode 工具时，需要额外验证对应 Node/V8 版本和平台，并保留可维护的重建链路。[V8 cached data 版本标记](https://nodejs.org/download/release/v26.3.0/docs/api/v8.html#v8cacheddataversiontag)

### 当前 CLI 的必须项

当前 CLI 启动器会 `fork` 独立 Runtime，Script 执行器会通过 `process.execPath` 启动另一个 SDK 脚本。`fork` 默认使用当前 Node 可执行路径。SEA 改造应显式定义 Runtime、MCP、setup 与 Script 的入口选择，继续验证 IPC、退出码、信号和用户脚本运行。[Runtime 启动](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/runtime-client.js)，[Script 启动](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/script/node-runtime-adapter.js)，[Node fork 契约](https://nodejs.org/download/release/v26.3.0/docs/api/child_process.html#child_processforkmodulepath-args-options)

优先建立按入口构建的 npm 分发目录，保留用户命令名及 runtime/recipe 资源。原始研发文件、测试与 source map 放在私有仓库和私有构建证据中。esbuild 支持 bundle、external、minify 和 source map 控制，动态路径与运行时加载仍需按项目实际调用保留。[esbuild API](https://esbuild.github.io/api/)

验收至少包括全新 npm/npx 安装、三个 bin 入口、postinstall/setup、MCP stdio、共享 Runtime 的启动和复用、JS/Python Script、FactStore addon、WDA、UIA 与各平台资源查找。recipes 的源码查询是现有用户功能，应列入允许公开的示例/接口清单。[CLI 包定义](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/package.json)，[recipe 查询](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/script/recipes.js)

## Web 分发

浏览器运行的是下载到本机的 JS。Chrome DevTools 可以查看并格式化 minified JS，source map 还可关联到作者的原始文件。因此可采用“仅发压缩构建产物、source map 私下保存”的交付标准，并接受运行逻辑可被分析这一边界。[Chrome source map 文档](https://developer.chrome.com/docs/devtools/javascript/source-maps)，[DevTools 格式化设置](https://developer.chrome.com/docs/devtools/settings/preferences)

当前 Web SDK 同时支持 CommonJS 和 `globalThis.AiAppBridgeWeb`，对外提供 `createAiAppBridge` 与 `snapshotDom`。构建时应保留这些入口、API 属性名和协议字符串，检查 tarball、CDN/脚本入口及 source map 引用。浏览器中的 DOM 采集与动作代码仍需交付给浏览器执行，适合将可分离的编排逻辑移到本机 CLI。[Web SDK](/Users/macbook/Documents/CompanyProject/ai-app-bridge/web/ai-app-bridge-web/src/index.js)，[Web 包定义](/Users/macbook/Documents/CompanyProject/ai-app-bridge/web/ai-app-bridge-web/package.json)

## SwiftPM、CocoaPods 与 XCFramework

Apple 正式支持通过 XCFramework 分发闭源库，SwiftPM 的远程 `binaryTarget(name:url:checksum:)` 以 ZIP 和 SHA-256 固定产物，binary target 名称要匹配模块名。设备与模拟器切片分别归档后合并，消费者仅能使用包内包含的平台与架构。[Apple 二进制包指南](https://developer.apple.com/documentation/xcode/distributing-binary-frameworks-as-swift-packages)，[SwiftPM checksum API](https://developer.apple.com/documentation/packagedescription/target/checksum)

跨编译器使用 Swift framework 通常需启用 `BUILD_LIBRARY_FOR_DISTRIBUTION`，生成模块稳定性所需的 `.swiftinterface`。接口会暴露公开声明，`@inlinable` 会向消费者编译器提供函数体，C/Objective-C 公共头和 module map 也属于消费接口。导出时需要核对这些文件的内容和公开 API 范围。[Swift library evolution](https://www.swift.org/blog/library-evolution/)，[Apple XCFramework 分发说明](https://developer.apple.com/videos/play/wwdc2020/10147/)

CocoaPods 的 `vendored_frameworks` 支持 `.framework` 和 `.xcframework`，HTTP source 支持 SHA-256。Flutter 插件包可以携带薄注册层和 podspec，再引用固定版本 XCFramework。[CocoaPods podspec](https://guides.cocoapods.org/syntax/podspec.html#vendored_frameworks)

当前 iOS SDK 的 `start`、自动采集及 UI observer 多处受 `#if DEBUG` 控制。二进制构建会提前决定这些代码的保留与否。迁移需要先定义 Debug 核心和消费者启动条件，随后分别验证 Debug 能力与 Release 行为。单纯归档一套 Release framework 会裁掉现有 Debug 逻辑。[iOS SDK 条件编译](/Users/macbook/Documents/CompanyProject/ai-app-bridge/ios/ai-app-bridge-ios/Sources/AiAppBridgeIOS/AiAppBridge.swift)，[UI observer 条件编译](/Users/macbook/Documents/CompanyProject/ai-app-bridge/ios/ai-app-bridge-ios/Sources/AiAppBridgeIOS/AiAppBridgeUiObserver.swift)

当前 Flutter iOS podspec 还直接收录 Swift、C 和 Objective-C 实现。新包需要把这些实现归入 XCFramework，核对其 SwiftPM 与 CocoaPods 两条集成路径，同时保留 Flutter 插件注册所需接口。[现有 podspec](/Users/macbook/Documents/CompanyProject/ai-app-bridge/flutter/ai_app_bridge_flutter/ios/ai_app_bridge_flutter.podspec)，[现有 Swift Package](/Users/macbook/Documents/CompanyProject/ai-app-bridge/flutter/ai_app_bridge_flutter/ios/ai_app_bridge_flutter/Package.swift)

## 历史版本与回退

npm 的包名和版本组合一经使用就保留该身份，即使撤下也需用新版本重新发布。撤下受官方政策限制，deprecated 版本仍可下载。此次按用户要求保留既有版本，迁移使用新版本与测试 dist-tag，正式提升默认版本前保存旧 dist-tag 的目标。[npm unpublish 政策](https://docs.npmjs.com/policies/unpublish/)

pub.dev 将长期保留已发布包作为基本政策，只在有限条件下允许删除。发布新版本后旧版本继续提供，retract 与 discontinue 仍保留包内容。已经公开的 Dart 源码包属于历史可见范围。[pub.dev 政策](https://pub.dev/policy)，[发布与版本管理](https://dart.dev/tools/pub/publishing)

公开仓库保留旧分支与历史时，旧 commit 对应的源码归档也可能继续获取。迁移回退应通过恢复默认入口或默认版本指针完成，旧分支、Tag、Release 与包版本的删除留给用户后续决定。[GitHub 归档规则](https://docs.github.com/en/repositories/working-with-files/using-files/downloading-source-code-archives)

## 需要确定的验收范围

1. 公开页面与安装包分别列出允许存在的文件。建议允许 README、许可证、接入示例、协议/API 定义、必要公共头、Swift 接口、Flutter 薄适配层和压缩 JS 产物。
2. Flutter 先确定可公开的框架接入层。完整 Dart 核心进一步移出应用需要架构改造和逐功能回归，可单独制定后续阶段。
3. CLI/Web 的近期验收采用“原始研发源码私有、仅交付压缩构建产物”。若要求 JS 实现也由原生核心承担，需要追加语言迁移与性能/兼容性验证。
4. 按用户要求保留历史，把“新默认入口与新版本的内容”作为本阶段可见性验收范围。历史数据的撤回由用户另行决定。
5. 每个平台从公开候选制品执行新消费者安装、构建和关键功能测试，并保存版本、来源 commit、SHA-256 与回退入口。

以上均为方案约束和建议验收项。正式完成状态以各端实际产物与消费者证据为依据。
