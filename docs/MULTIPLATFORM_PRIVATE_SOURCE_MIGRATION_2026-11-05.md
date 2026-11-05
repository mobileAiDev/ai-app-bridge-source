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

## 渠道交付计划

| 渠道 | 候选产物 | 验收入口 |
| --- | --- | --- |
| Android | 八模块 AAR/JAR、POM、Marker、`.module` | JitPack 下载和原生消费者构建 |
| npm CLI | 压缩 JS、必要运行时文件、五个平台的 native prebuild | 新安装、npx、MCP、setup、Runtime 和 Script |
| Web | 压缩 JS 包及公开示例 | CommonJS、浏览器全局入口、既有 Web 测试 |
| iOS | XCFramework 和公开 Swift 接口层 | SwiftPM Debug/Release、设备/模拟器构建 |
| Flutter | Dart 框架适配、原生注册代码、iOS 二进制与 Android Maven 依赖 | Dart 测试、Android Debug/Profile、iOS CocoaPods/SwiftPM |

iOS 二进制构建保留 Debug 核心逻辑，公开接口层在消费者编译时以 `DEBUG` 条件控制 `start()`。正式候选由固定稳定 Xcode 的私有 CI 构建，本机 Xcode beta 仅用于开发验证。

本文件继续补充各渠道的实际结果、公开入口与回退指针。生态约束和一手资料见 [全平台研究](/Users/macbook/Documents/CompanyProject/ai-app-bridge/docs/MULTIPLATFORM_BINARY_PUBLICATION_RESEARCH_2026-11-05.md)。
