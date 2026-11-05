# 全平台源码与制品分离

## 用户确认的范围

- 完整研发源码、测试和构建流程进入私有仓库 `mobileAiDev/ai-app-bridge-source`。
- 原公开仓库的新默认入口展示制品、接入说明和各生态必需的接口代码。
- npm、Web、iOS、Flutter 均允许分发其生态所需代码，以尽量隔离整体研发源码为目标。
- 旧分支、Tag、Release 和历史的删除由用户在稳定后自行决定。本轮采用新增提交、分支和版本推进迁移。
- 当前候选统一使用 `0.4.20-distribution.1`，原 `dev` 的开发改动继续存放在指定 stash。

## 已完成的源码保护

私有仓库创建后已验证 `isPrivate=true`。50 个本地源码分支和 Tag 引用、3 个 stash 归档分支已逐项核对远端 SHA。最新 stash 为 `c254a479cc6f2b2c8b5b346459a5daa95ced006c`，另外两个历史 stash 也已归档。

本地恢复材料位于 `/Users/macbook/Documents/CompanyProject/ai-app-bridge-migration-backup/2026-11-05/`。`source-history.bundle` 包含 refs 与 reflog 可达对象，已通过 bundle 校验并在独立对象库中验证三个 stash commit。初始 bundle SHA-256 为 `fa54b8049739192abf0ecb7dc34efcd3801dd87838fadd8cc2b83e010afb3447`。

本地 Git 新增 `source` remote 指向私有仓库，`remote.pushDefault=source` 用于后续研发推送。原 `origin` 继续提供公开仓库地址，公开发布采用明确的目标 ref。

初次历史复制被 GitHub 拒绝了包含 workflow 的提交，已由用户完成 GitHub CLI 的 `workflow` 授权，随后补齐并验证了全部源码引用。

## 渠道交付结果

| 渠道 | 已发布产物 | 验收结果 |
| --- | --- | --- |
| Android | 八模块 AAR/JAR、POM、Marker、`.module` | JitPack 的 26 个文件核验通过，4 种接入编译 8 个 APK，8 个模块二进制均与私有构建一致 |
| npm CLI | 压缩 JS、必要运行时文件、五个平台的 native prebuild | 5 种平台组合安装通过，本地完整 MCP/npx/Runtime/Script 测试通过，真实 npm 新安装的 246 个文件逐一一致 |
| Web | 压缩 JS 包及公开示例 | 真实 npm 新安装的 6 个文件一致，43 个测试通过 |
| iOS | XCFramework 和公开 Swift 接口层 | 原 GitHub SwiftPM 地址、精确 Tag 解析成功，设备/模拟器 Debug/Release 共 4 次构建通过，启停编译条件核验通过 |
| Flutter | Dart 框架适配、原生注册代码、iOS 二进制与 Android Maven 依赖 | 82 个 Dart 测试通过，Android 5 种构建通过，iOS CocoaPods/SwiftPM 共 4 次构建通过，真实 pub.dev + JitPack 的 integration_test APK 构建通过 |

iOS 二进制构建保留 Debug 核心逻辑，公开接口层在消费者编译时以 `DEBUG` 条件控制 `start()`。正式候选由固定稳定 Xcode 的私有 CI 构建，本机 Xcode beta 仅用于开发验证。

生态约束和一手资料见 [全平台研究](MULTIPLATFORM_BINARY_PUBLICATION_RESEARCH_2026-11-05.md)。后续发布操作见 [发布说明](../publishing/README.md)。

## 公开入口与固定身份

- 私有研发仓库为 <https://github.com/mobileAiDev/ai-app-bridge-source>，默认分支 `main`。
- 公开仓库为 <https://github.com/mobileAiDev/ai-app-bridge>，默认分支已切换为 `codex/distribution`。
- 固定版本为 `0.4.20-distribution.1`，Tag 指向独立根提交 `812beed9b2049196f9c4320e8176b16834118416`。
- 公开分支当前提交为 `f667d1540ad7442753854e8dc33ef858ae8ee401`，只在根提交之后修正了 CLI 发现命令的 README 示例和相应校验和。CLI 使用 `--help`，MCP 使用 `capabilities` 工具。Tag 和二进制没有移动或替换。
- [GitHub prerelease](https://github.com/mobileAiDev/ai-app-bridge/releases/tag/0.4.20-distribution.1) 有 5 个生态归档及校验清单。公开树共有 42 个文件。
- npm 的两个原包名均已发布此版本，`distribution` dist-tag 指向它。`latest` 和 `next` 仍为 `0.4.19`。
- pub.dev 的 [Flutter 插件](https://pub.dev/packages/ai_app_bridge_flutter/versions/0.4.20-distribution.1) 和 [test executor](https://pub.dev/packages/ai_app_bridge_test/versions/0.4.20-distribution.1) 均已发布并经全新缓存解析。

匿名 GitHub 附件下载的归档 SHA-256 与候选一致。npm registry 下载的两个 `.tgz` 也与 CI 候选逐字节一致。pub.dev 会重新生成压缩归档，验证采用服务器归档 SHA-256 加全部 28/6 个文件的内容比较。

| 产物 | SHA-256 |
| --- | --- |
| npm CLI `.tgz` | `3071aecd82bcbe0600d6614959e6b40533486b6000a932e5761305371b1ef48d` |
| npm Web `.tgz` | `c62ec4031f6bec4f2752a5a0ff344fd59c05acc9f18ae0ba2546f84a82f5cdfe` |
| iOS XCFramework `.zip` | `8779baaef358da09a5e9689d0fb6f10c379254bba9ddb2a5fa2379f3ddb00de0` |

## 验收证据

本地证据根目录为 `build/multiplatform/`。核心报告如下。

| 证据 | 内容 |
| --- | --- |
| `android/public-downloads/report.json` | JitPack 提交身份、26 个文件、原始 POM 字段和依赖、服务器已知 metadata 改写、8 个模块源码包 404 |
| `android/public-consumers/report.json` | 默认、Gradle metadata、POM、JitPack marker 四种接入及全部 APK/制品校验和 |
| `node-final-ci/` | [私有 Node CI](https://github.com/mobileAiDev/ai-app-bridge-source/actions/runs/41972671753) 的 Linux x64/arm64、macOS x64/arm64、Windows x64 报告 |
| `cli-verification/report.json` | 本机完整 CLI 包验收，使用受控 ADB/UIA 测试桩，无真实设备操作 |
| `npm-hosted-installed.json`、`npm-hosted-native.json` | 正常 npm 版本安装后的文件一致性和 native prebuild 实际加载 |
| `web-hosted-tests.log` | 对真实 registry 安装内容执行的 43 个 Web 测试 |
| `ios-from-ci/` | [私有 iOS CI](https://github.com/mobileAiDev/ai-app-bridge-source/actions/runs/41960224445) 的稳定 Xcode 16.0 产物与日志 |
| `ios-git-consumers/` | 原仓库 URL 的四种原生 iOS 构建、Package.resolved 精确提交及 Debug/Release SIL 激活检查 |
| `flutter-android-template/report.json` | Debug 和启用 Profile 包含 SDK，普通 Profile 和 Release 排除 SDK，integration_test 入口编译成功 |
| `flutter-ios-pods/report.json`、`flutter-ios-spm/report.json` | 两种 iOS 接入分别通过模拟器 Debug 和设备 Release |
| `flutter-hosted/report.json` | 两包均从全新 pub.dev 缓存解析，所有文件与候选一致，Android 依赖从 JitPack 解析并产出 APK |
| `download-github/report.json`、`download-npm/report.json`、`download-pub/report.json` | 三个公开渠道的匿名下载及内容校验 |
| `refs-audit.json` | 迁移前 79 条公开 refs（含 annotated tag 解引用）全部保持原 SHA，仅新增制品分支和版本 Tag |

Android 源码测试 221 项和 Gradle plugin 测试 8 项均通过。Flutter 的本地包与最终 pub 包仅补充了 CHANGELOG，运行时代码与完成 iOS 构建的包逐文件一致。实际发布后又完成了独立 pub.dev 消费者构建。

此次验收聚焦分发、包内容、安装和消费者编译。CLI 的设备流程使用受控测试桩，未把这次迁移宣称为所有真实设备场景的完整回归。

## 处理过的构建问题

- Windows 验收脚本的 `tar` 把盘符误判为远端主机，改为从 stdin 读取同一候选归档，随后 Windows CI 通过。
- iOS Swift Package 主机测试需要 CryptoKit 可用的 macOS 最低版本，增加 `.macOS(.v10_15)` 后稳定 Xcode CI 通过。
- Flutter 3.47.7 与旧示例 Gradle/AGP 组合不兼容，旧 lint 还无法解析本机 SDK 的 `37.0` 平台信息。隔离消费者采用 Flutter 当前模板的 Gradle 9.3.1、AGP 9.1.0、Kotlin 2.4.0，并先统一各子项目构建目录再触发求值，Release 构建和 SDK 排除检查通过。
- pub 发布预检先在 Git 忽略的 build 子目录中排除了全部文件，改为独立临时目录后两个包均为零警告。npm/pub 的索引延迟以实际正常安装验证收尾，没有重复发布同一版本。

## 恢复与历史保留

公开仓库原来的 `main`、历史分支、Tag 和 Release 均未删除或改写。新访客默认看到制品树，仍可主动进入保留的旧引用查看历史源码。历史清理由用户自行决定，本轮迁移不执行它。既有下载副本、fork 和第三方缓存无法由本次切换收回。

若需要回退默认入口，可以执行 `gh repo edit mobileAiDev/ai-app-bridge --default-branch main`。原公开 `main` 指针为 `8cd3467e51bea503a5761fffba36454d82f5bb70`，以备份清单和远端实际 SHA 为准。稳定 npm 标签仍为 `0.4.19`，本轮使用 prerelease，恢复入口无需修改已有稳定坐标。

原始源码 bundle 和 stash 归档继续保留。迁移后的公开树另有 `public-distribution.bundle`，完整公开 refs 快照和最终源码 bundle 一同保存到前述迁移备份目录。公开候选制品及其缓存不会因切回默认分支而自动消失。

本地 `main`、`dev` 和当前研发分支的 upstream 指向私有 `source`，普通推送也默认走私有仓库。原 `dev` 未提交内容仍保存在 `stash@{0}`，没有应用或丢弃。
