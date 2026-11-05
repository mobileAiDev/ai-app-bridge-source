# 私有源码与公开制品发布

研发仓库为 `mobileAiDev/ai-app-bridge-source`，公开制品仓库继续使用 `mobileAiDev/ai-app-bridge`。Android 坐标、npm 包名、pub 包名和 SwiftPM 仓库地址保持原有身份。

本地源码 checkout 的 `source` remote 指向私有仓库，`remote.pushDefault=source`。公开操作必须显式指定公开仓库，并且从生成的制品目录执行。

## 构建候选

先协调源码中的 Android、CLI、Web、iOS 和 Flutter 版本。三个手动工作流仅在私有仓库执行候选构建，保留构建日志和验收报告。

- `.github/workflows/android-binary-candidate.yml` 构建八模块 Maven 制品，检查导出内容及 Android 消费者。
- `.github/workflows/node-binary-candidate.yml` 导出 npm 包，在 Linux x64/arm64、macOS x64/arm64 和 Windows x64 安装验证。
- `.github/workflows/ios-binary-candidate.yml` 使用 Xcode 16.0 运行源码测试并构建 iOS XCFramework。

通过 `gh workflow run` 触发工作流，检查运行结果后用 `gh run download` 下载对应候选。npm 的最终发布对象是已完成跨平台验证的 `.tgz`，不要在发布时重新从源码打包。

## 生成生态接入包

`publishing/ios/export.py` 接收 iOS CI 制品目录，通过版本和校验和检查后生成 SwiftPM 包。省略 `--url` 时生成本地二进制包，提供 `--url` 时生成 checksum 固定的远程 binaryTarget。

`publishing/flutter/export.py` 接收本地 iOS 导出目录，核对运行时文件清单和版本，导出两个 pub 包。包内保留 Dart 框架/test 适配、Android 注册代码、Swift 接口层及 XCFramework。研发源码目录中的原始 iOS 实现不会复制进包。

`publishing/npm/export.mjs` 压缩 CLI/Web JavaScript，不输出 source map。CLI 保留原有路径、五平台 native prebuild、Python Script SDK、recipes 和 WDA 签名集成所需文件。源码测试、native C 实现和开发构建脚本不进入发行包。

## 验证候选

- Android 使用 `android/verify.py` 核对八模块二进制、元数据和安装器，再以 `android/verify-consumer.py` 编译原生消费者。
- iOS 使用 `ios/verify.py` 构建设备和模拟器的 Debug/Release，检查运行时嵌入及消费者控制的 `start()` 开关。`--git-tag` 可验证真实 GitHub SwiftPM 入口。
- Flutter 使用 `flutter/verify.py --platform android` 检查 Debug、普通 Profile、启用 Profile、Release 和 integration_test APK。`ios-pods` 与 `ios-spm` 分别构建两种 iOS 接入。
- Flutter 验证器的 Android 消费者采用 Flutter 3.47.7 模板工具版本。运行 APK 分析时为命令设置本机实际存在的 `JAVA_HOME`。

Flutter 的发布预检应在 Git 忽略规则之外的独立临时目录中解压候选，然后执行 `flutter pub publish --dry-run`。直接在源码仓库被忽略的 `build/` 子目录中发布，会使 pub 排除整个包。发布前核对文件列表及零警告结果。

## 组装并发布

`publishing/assemble.py` 接收已验证的 Android 导出、npm CI 目录、iOS CI 目录和 Flutter 导出，生成公开树。树中包含 26 个 Maven 文件、5 个生态归档、Swift 接口层、接入说明、安装器和校验清单。

公开树与研发仓库分开提交。首次迁移使用独立根提交，后续制品版本在公开制品分支上正常追加提交。每个版本使用新的固定 Tag，GitHub Release 附件直接取自这棵树。SwiftPM URL 必须与该 Tag 的 XCFramework 附件一致。

npm 预览版本使用 `--tag distribution` 发布冻结的 `.tgz`。pub 使用相同的 prerelease 版本发布两个包。当前版本发布需要的 GitHub/npm/pub 账号认证在执行环境完成；npm 可由 CLI 触发浏览器 Passkey 验证。

发布后运行 `verify-hosted.py` 的 `github`、`npm` 和 `flutter` 三种模式，匿名下载并比较制品。npm/GitHub 归档要求字节相同，pub 归档要求全部文件内容相同并匹配服务器 SHA-256。运行 Android 的 `verify-public.py` 核对 JitPack 实际 POM、Gradle 元数据和源码包不存在，再编译真实 JitPack 消费者。

仓库和包索引可能在上传成功后延迟数分钟。以匿名下载、正常版本解析及全新消费者安装作为完成依据，不重复发布同一版本。

## 当前迁移约束

旧公开分支、Tag、Release 和历史全部保留。其删除由仓库所有者在稳定后自行决定。当前回退只需把公开仓库默认分支切回原来的 `main`；现有稳定依赖仍使用 `0.4.19`。已发布的预览包和外部缓存可能继续存在。

实际迁移证据与恢复指针见 `docs/MULTIPLATFORM_PRIVATE_SOURCE_MIGRATION_2026-11-05.md`。
