# Android 二进制发布实验与迁移步骤

## 目标与实验范围

在 `codex/binary-release-prototype` 验证私有源码构建、白名单导出、JitPack 安装预编译制品及消费者编译。公开坐标继续采用 `com.github.mobileAiDev.ai-app-bridge:<module>:<version>`。本轮首先使用隔离的 `0.4.19` 本地基线，再执行用户明确授权的公开实验，成功候选为 `0.4.20-binary.2`。

源码基线为 `be5bd1bf519f982c9c4df3f48a4022be1113226f`。原 `dev` 上的 44 个改动文件已保存到 stash `c254a479cc6f2b2c8b5b346459a5daa95ced006c`，名称为 `codex/pre-binary-release-experiment-2026-11-05`。这些进行中的功能改动在后续研发合并时单独恢复和验证。

实验版仅调整 Android SDK、Gradle 插件、executor 发布版本及 SDK 内嵌版本为 `0.4.20-binary.2`。其余平台当前发布版本为 `0.4.19`。本轮公开操作限定为新建实验 Tag 和对应二进制，后续完整私有化迁移单独执行。

## 实现

| 文件 | 作用 |
| --- | --- |
| `publishing/android/export.py` | 从隔离 Maven 仓库导出八模块、两个 Marker 和清单，检查 SDK 内嵌源码版本，移除文档 variant |
| `publishing/android/template/install.py` | 校验完整文件白名单、坐标、依赖、递归 JAR 源文件扫描、SHA-256，安装到 JitPack Maven 目录 |
| `publishing/android/template/jitpack.yml` | 用 Python 标准库执行已冻结制品的安装 |
| `publishing/android/verify.py` | 对照原始输出，覆盖重试、并发、冲突、篡改和源码泄漏场景 |
| `publishing/android/verify-consumer.py` | 复制现有原生 Android 示例，使用专属 Maven 来源编译 SDK、插件和六个 executor |
| `publishing/android/verify-public.py` | 下载 JitPack 制品，检查构建 commit、AAR/JAR 字节、POM 语义及服务端元数据重写 |
| `.github/workflows/android-binary-candidate.yml` | 私有源码仓库手动触发候选构建，测试、导出并归档发布包 |

导出的公开目录包含 33 个文件，共 840,267 字节。26 份 Maven 文件包括八份 AAR/JAR、八份 POM、八份 `.module` 和两个插件 Marker。其余七份为安装入口、JitPack 配置、Maven 项目描述、README、manifest、LICENSE 和 NOTICE。

安装前先检查全部目标路径的内容冲突。同版本相同字节支持重试，进程间用文件锁串行安装，每个文件以临时文件加原子替换写入。公开安装仅依赖 Python 3 标准库和已检入的制品。当前脚本运行环境为 macOS/Linux，候选 CI 采用 Ubuntu。

成功候选的公开壳是独立仓库的根提交 `fd53be4a06fe8b1faeec46a677f06f3ed8ce1c16`，提交树中有 33 个白名单文件，祖先提交数为零。Tag `0.4.20-binary.2` 指向该提交。源码分支在本地保留。

## 本地验收

| 验收项 | 结果 |
| --- | --- |
| `clean publishToMavenLocal` | `0.4.19`、`0.4.20-binary.1`、`0.4.20-binary.2` 均通过 |
| Android SDK 单元测试 | 221 项通过 |
| Gradle 插件单元测试 | 8 项通过 |
| 发布文件校验 | 每版 26 份，通过 |
| 源码文档导出处理 | 六个 executor 的 sources JAR 由白名单排除，对应六个 documentation variant 已移除 |
| 二进制与 POM 一致性 | 原始 Maven 输出、壳和安装目录逐字节一致 |
| 发布脚本专项检查 | 最终九项通过，涵盖旧 Python 语法检查、并发重试、错误版本、错误 owner、既有冲突、二进制篡改、额外源码包、源码 variant、AAR 内嵌源码 |
| 本地消费者接入 | `.module` + 既有 `useModule`、POM-only + `useModule`、原生插件 Marker 三种方式均通过 |
| 本地消费者产物 | 每版三个 App APK 和三个 instrumentation APK，三种方式各解析八模块，SHA-256 匹配 |
| workflow 静态验证 | actionlint 1.7.12 通过 |

消费者使用既有 `examples/android-native-sample` 的源码，移除本地项目依赖后按 Maven 坐标接入。专属仓库过滤规则将 Bridge 模块限制在当前待测仓库，实际解析的八份 AAR/JAR 逐项与冻结清单比对。构建覆盖真实编译、插件加载、字节码 transform、DEX 和 APK 打包。设备运行验收属于后续运行时验证范围。

首次消费者验证在新增校验任务中遇到 Kotlin DSL 的 `java` 名称遮蔽，已改为显式导入 `MessageDigest`，随后三种方式均通过。初次失败日志和成功日志分别保留。

## JitPack 元数据边界

实测既有公开 `0.4.19`，JitPack 将插件 Marker 的 group 改为 `com.github.mobileAiDev.ai-app-bridge`。其 `.module` 中的 component 被改为仓库根坐标，数值 variant attribute 也被转成字符串。维护者确认服务端会重写 component、variants、文件与依赖信息。公开验证分别检查二进制字节、POM 依赖语义和这些具体改写。[JitPack 维护者说明](https://github.com/jitpack/jitpack.io/issues/4205#issuecomment-626500771)

本地 `.module` 原生解析和 JitPack 默认 Maven 接入分别测试。公开消费者首先沿用 README 的 `useModule` 插件映射，再验证显式 `.module`、POM-only 解析和 JitPack group 下的 Marker 映射。公开 POM 中，JitPack 还会补充项目名称、描述、开发者、SCM 等说明字段，校验脚本逐项验证原有字段和全部依赖树，并限制新增字段范围。[Gradle metadataSources API](https://docs.gradle.org/current/javadoc/org/gradle/api/artifacts/repositories/MavenArtifactRepository.MetadataSources.html)

## 公开验收记录

| 版本 | 结果与证据 |
| --- | --- |
| `0.4.20-binary.1` | 根提交 `d2bd081f797c959a43b7bcbf9a6d1a1d8b2a9985`。JitPack legacy 镜像在 f-string 解析阶段失败，SDK 编译产物此前已通过本地检查。失败 Tag 和日志继续保留 |
| `0.4.20-binary.2` | 根提交 `fd53be4a06fe8b1faeec46a677f06f3ed8ce1c16`。安装脚本改用较早 Python 语法和标准库 API，JitPack 实际使用 latest 镜像、Python 3.10.12，安装 26 份文件并成功发布 |

两个版本的公开构建分别有独立状态和日志。首次 `.1` 请求曾发生 HTTP 客户端 30 秒超时，之后通过最终日志判定失败。`.2` 触发请求成功返回，状态 API 确认目标 commit 和十个公开模块身份。[失败构建日志](https://jitpack.io/com/github/mobileAiDev/ai-app-bridge/0.4.20-binary.1/build.log)，[成功构建日志](https://jitpack.io/com/github/mobileAiDev/ai-app-bridge/0.4.20-binary.2/build.log)，[成功状态 API](https://jitpack.io/api/builds/com.github.mobileAiDev/ai-app-bridge/0.4.20-binary.2)

公开下载已逐项验证 26 份文件。八份 AAR/JAR 与冻结清单逐字节一致，八份模块 POM 和两个 Marker 的原有字段、内部及第三方依赖、scope 全部匹配。八份 `.module` 的变化限定在已记录的 JitPack 重写范围。根聚合 POM 包含八个业务模块。八个模块的 sources JAR URL 及根 sources JAR URL 均返回 HTTP 404。

公开 SDK 的 `AiAppBridge.class` 常量池确认内嵌版本为 `0.4.20-binary.2`，SDK AAR 的 SHA-256 为 `c8384043005dbf18df26b07e6c576b626ab8b82af65dc5247e34649effa76ae8`。

消费者使用相同的原生示例源码直接从 `https://jitpack.io` 解析。默认仓库接入、显式 `.module`、POM-only 接入和 JitPack Marker 映射四种方式均已通过，共产出八个 APK，四种方式各解析八模块，实际 SHA-256 全部匹配公开冻结制品。工具链为 Gradle 8.13、AGP 8.9.1 和 JDK 17。

JitPack 成功日志中的 Git safe.directory 提示出现在服务端读取 Git 描述阶段。发布身份通过远端 Tag、根提交和状态 API 三者交叉核验。旧解释器兼容处理另有 Python 3.4 语法检查，成功远端运行环境以日志记录的 Python 3.10.12 为准。

## 重现候选构建

以下命令从源码仓库根目录运行，JDK 17、Android SDK 35 和 Python 3 为前置工具。使用全新的输出目录，避免混入其他版本文件。

```sh
export JITPACK=true
export GROUP=com.github.mobileAiDev
export ARTIFACT=ai-app-bridge
export VERSION=0.4.20-binary.2

./gradlew --no-daemon --console=plain \
  -Dmaven.repo.local="$PWD/build/binary-candidate/source-maven" \
  clean :ai-app-bridge-android:testReleaseUnitTest \
  :ai-app-bridge-gradle-plugin:test publishToMavenLocal

python3 publishing/android/export.py \
  --version "$VERSION" \
  --maven-repository build/binary-candidate/source-maven \
  --output build/binary-candidate/public-repo

python3 publishing/android/verify.py \
  --maven-repository build/binary-candidate/source-maven \
  --release build/binary-candidate/public-repo

python3 build/binary-candidate/public-repo/install.py \
  --repository build/binary-candidate/installed-maven

python3 publishing/android/verify-consumer.py \
  --release build/binary-candidate/public-repo \
  --maven-repository build/binary-candidate/installed-maven \
  --output build/binary-candidate/consumers
```

正式流水线需要从版本已同步且已冻结的源码 commit 运行这些步骤。公开发行必须使用新的版本身份，源码版本、内嵌 SDK 版本、POM、`.module`、manifest 和 Tag 同步。

## 完整迁移的后续步骤

1. **复制完整研发历史。** 创建 `mobileAiDev/ai-app-bridge-source` 私有仓库，复制需要保留的 branches 和 tags，核对所有 ref 与对象可达性。原 stash 单独留存，再按研发合并顺序恢复。
2. **建立多平台交付清单。** Android 使用本轮导出工具。iOS 的 SwiftPM 源码 target 需要先验证 XCFramework 与二进制 manifest。Flutter、CLI、Web 需要分别确定公开入口代码和私有实现的交付范围。历史包的源码副本按已公开资料管理。
3. **运行私有候选流水线。** 当前 workflow 已实现源码构建到候选归档，限定私有目标仓库。私有仓库环境中的 Actions 实跑、权限和跨仓库写入凭证留待仓库建立后验证。
4. **把候选提升为公开版本。** 从审核过的导出目录生成纯制品提交，用范围受限的跨仓库凭证只推目标分支或 Tag。推送前核对目标 Tag 空闲，禁止重用已经公开的版本身份。
5. **切换公开默认分支。** 先验收新旧 Android、SwiftPM 及文档入口，再切换默认分支与正式发布入口。切换前保留 refs、Release 附件和设置清单。
6. **逐项处理历史。** 旧 SwiftPM 版本依赖源码 Tag，旧 JitPack 版本还可能提供 sources JAR。每项历史引用的处理都需要记录消费者影响和可恢复材料。外部 fork、clone 和缓存作为持续存在的公开副本管理。

当前 GitHub 查询返回私有目标仓库尚不可见。完整迁移前需完成仓库建立及以上渠道的交付验证。研究依据见 [方案核验](/Users/macbook/Documents/CompanyProject/ai-app-bridge/docs/BINARY_PUBLICATION_RESEARCH_2026-11-05.md)。

## 回退与证据

本地实验代码落在独立分支。完成提交后可切回 `dev`，再执行 `git stash apply c254a479cc6f2b2c8b5b346459a5daa95ced006c` 恢复原改动，stash 副本继续保留。

远端实验 Tag 与 JitPack 缓存具有独立生命周期。弃用本地实验分支时，应继续保留 `0.4.20-binary.1` 的失败记录和 `0.4.20-binary.2` 的发布记录。后续正式迁移的 refs、Release 附件和设置变更应按迁移记录逐项恢复。

本地基线证据位于 `/Users/macbook/Documents/CompanyProject/ai-app-bridge/build/binary-release-prototype/`。首次候选证据位于 `/Users/macbook/Documents/CompanyProject/ai-app-bridge/build/binary-release-candidate/`。成功候选、生成壳、日志、校验清单和消费者产物位于 `/Users/macbook/Documents/CompanyProject/ai-app-bridge/build/binary-release-candidate-2/`。
