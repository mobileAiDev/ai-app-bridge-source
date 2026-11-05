# 0.4.20 稳定发布、公开历史隔离与本地升级

## 范围

所有者要求 GitHub 只展示制品，不保留可供陌生人发现的完整研发源码及历史源码入口，公开树连 README 也去掉。安装包允许各生态必需的代码、适配层、使用说明、Skill 和许可证。npm、pub、JitPack 的既有发布不删除、不重发；不额外备份 Release 附件。

仅删除普通分支和 Tag 后，匿名 Git 仍能枚举 4 个历史 PR 引用，Activity 仍公开旧提交号。关闭 PR 功能虽令网页、diff 和 patch 返回 404，但不能删除这些内部 Git 引用。因此，经所有者明确授权，将原公开仓库改为私有归档，在原地址建立新的制品仓库。

## 仓库与版本

| 用途 | 仓库 | GitHub ID |
| --- | --- | --- |
| 研发源码 | `mobileAiDev/ai-app-bridge-source`，Private | `1446453116` |
| 新公开制品 | `mobileAiDev/ai-app-bridge`，Public | `1446647184` |
| 原公开仓库的私有归档 | `mobileAiDev/ai-app-bridge-history-20261105` | `1233701259` |

源码构建提交为 `e0ce67e334694c90b9cd8c3ee5faa5f7eddbebcf`，私有源码 Tag 为 `0.4.20`。该提交包含原公开 main、原本地 dev 的完整祖先历史，共 221 个提交。原本地 main/dev 和 3 份 stash 未改动；3 份 stash 仍有私有归档分支。

新公开 `main` 和 `0.4.20` 指向 `073695c4b3368a5ccb8f4277d33ed26a4a8d55fc`：无父提交，41 个制品/元数据文件，无 README。为保留旧制品附件下载，14 个历史 Tag 指向无源码的三文件附件索引根提交 `e1ef9b780999d6c5ae8e35975fb0f4f793aa45fb`。两个实验版本另有独立的无 README 制品根提交。匿名镜像克隆中只有 4 个无父提交，main 历史长度为 1，没有 PR 引用或研发源码目录。

本地源码 checkout 的 origin/source 都指向私有源码仓库，默认 push remote 为 source。公开发布使用生成的制品 checkout 和显式公开仓库地址。

## 发布与验证

- Android 私有 CI：`41978318003`；Node 五平台 CI：`41978315976`；iOS 私有 CI：`41978314801`，均成功。
- Android JitPack：26 个文件、8 个模块二进制、原 POM 依赖及 Gradle 元数据核验通过；8 个模块的 sources archive 均不存在。4 种真实公开接入各产出 2 个 APK。
- CLI/Web：冻结的 CI tarball 发布为 npm `latest=0.4.20`；匿名下载与候选字节一致。五平台验证涵盖 Linux x64/arm64、macOS x64/arm64、Windows x64；Web 测试使用真实 npm 安装包。
- iOS：Xcode 16.0 构建 XCFramework。真实 GitHub SwiftPM 接入通过设备/模拟器 Debug 与 Release 构建，运行时校验及消费者 DEBUG 激活开关通过。
- Flutter：两个 pub 包均为 `0.4.20`，发布预检零警告。5 种 Android 构建验证 SDK 开关，两种 iOS 接入各通过模拟器 Debug、设备 Release；pub 匿名下载的全部文件内容与候选一致。
- GitHub Release 附件迁移以 SHA-256、大小和最终下载 URL 核对；只使用即时传输所需的临时文件，传输完成即删除，不创建附件备份。附件内容审计发现 14 个历史 CLI GitHub 镜像包包含 native C 实现或 `PowerLease.java` 等研发源码，按所有者要求删除了这些 GitHub 镜像，匿名下载均返回 404；历史索引中的对应链接也已删除。
- 最终保留 16 个 Release、40 个附件。所有保留附件均经匿名下载验证，与迁移前字节及下载路径一致；稳定版 `0.4.20` 为 latest。旧 CLI 包在 npm 上仍可按原版本安装，GitHub 镜像清理没有修改 npm 存量包。
- 旧 JitPack `0.4.19` AAR/JAR 在清理前后核对，字节一致。旧 npm/pub/JitPack 发布及其 dist-tag/缓存没有删除或重发；本次新增稳定版按正常流程更新 npm latest。

## 本机与消费者

本机全局 `@mobileaidev/ai-app-bridge` 已安装 `0.4.20`。包内 setup 同步了 Codex、Claude Code、Cursor、Qoder 和 Antigravity 检测到的 MCP 配置与完整 Skill；setup check 无待更新项。新启动的 MCP 握手返回 `ai-app-bridge/0.4.20`，native prebuild 加载成功。既有客户端会话需重连后读取新 MCP/Skill；未中断其他任务的设备连接或运行时。

共更新 15 处项目版本声明，保留原有工作区改动，未替其他项目提交或推送。POS、PDA、Duo dev、Reader、Legado、Measure Assist、Measure Receiver、Protocol Lab 和 Game Mapper 的 Gradle 解析均命中 `0.4.20`。Novel 的 pub 解析升级到 `0.4.20`。

Courier 的声明已更新，但其既有 MobSDK Maven 主机在直接及代理访问下均出现 TLS 握手失败，阻塞 Gradle 配置阶段；不能声称该项目完成依赖解析或构建验收。其他项目验证为依赖解析，不等同于全量业务/真机回归。

## 证据

完整本地证据目录：`build/stable-0.4.20/`。

| 文件/目录 | 内容 |
| --- | --- |
| `candidate-audit.json`、`ci-*` | 冻结版本、构建提交、私有 CI 与候选验证 |
| `jitpack-verified/report.json`、`android-public-consumers/report.json` | JitPack 文件核验与四种消费者 |
| `ios-public-consumer/`、`flutter-*/report.json` | 原生 iOS、Flutter 各构建模式 |
| `hosted-npm/`、`hosted-flutter/`、`hosted-github/` | 发布渠道匿名下载校验 |
| `repository-cutover.json`、`release-transfer.json` | 仓库身份切换和附件逐项传输校验 |
| `all-cli-payload-audit.json`、`final-attachment-audit.json`、`final-release-audit.json` | 14 个含研发源码的历史 CLI GitHub 镜像已删除，40 个保留附件字节与路径验证通过 |
| `rebuilt-anonymous-source-audit.json` | 旧 PR、旧提交、raw 源码和私有归档匿名访问结果 |
| `rebuilt-git-audit.json`、`rebuilt-activity-audit.json` | 新仓库完整 Git 引用/树与 Activity 检查 |
| `old-commit-page-audit.json` | 8 个已知旧源码/PR/制品提交网页均返回 404 |
| `jitpack-after-rebuild/`、`ios-after-rebuild/`、`github-after-rebuild/`、`existing-dependencies-after-rebuild.json` | 同名重建后重复验证 JitPack、SwiftPM、稳定版附件和旧 JitPack 二进制 |
| `local-setup-check.json`、`local-mcp-check.json` | 本地 MCP、Skill 和安装版本 |
| `consumer-update-results.json`、`project-dependency-verification.json` | 15 处精确改动及项目验收边界 |

重建后的匿名检查显示旧 PR、旧源码提交及已验证的 raw 源码链接均为 404；Git 不再公开旧 PR 引用，新 Activity 不含旧提交号。本次隔离不召回用户已有克隆、下载副本或保持不变的包平台存量内容。
