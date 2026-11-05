# 二进制发布方案核验

核验日期为 2026-11-05。仓库基线为 `be5bd1bf519f982c9c4df3f48a4022be1113226f`，实验分支为 `codex/binary-release-prototype`。本文记录官方规则、当前源码中的约束和建议验收顺序，实际构建结果另行记录。

## 评估结论

保留 `mobileAiDev/ai-app-bridge` 作为公开制品仓库、在私有仓库构建 Android 制品，技术上可行。JitPack 官方支持发布现成 AAR/JAR，并提供自定义安装示例。公开壳需要携带完整发布元数据和可执行安装入口。[JitPack FAQ](https://docs.jitpack.io/faq/#can-i-publish-an-existing-jar-or-aar-file)，[官方预编译制品示例](https://gist.github.com/jitpack-io/f928a858aa5da08ad9d9662f982da983)

本方案以“后续研发源码在私有仓库维护，公开仓库承载已审核的发布文件”为目标。已经发布的源码、许可证授权与历史消费者需要单独处理，迁移计划应保留其来源和可用性记录。

## JitPack 发布契约

### 坐标与构建输入

多模块坐标遵循 `com.github.User.Repo:Module:Tag`。本项目要继续提供 `com.github.mobileAiDev.ai-app-bridge:<module>:<version>`，公开入口的 owner、repo 和模块 artifactId 均需保留。JitPack 还会生成依赖全部模块的顶层聚合模块，坐标为 `com.github.mobileAiDev:ai-app-bridge:<version>`。[多模块规则](https://docs.jitpack.io/building/#multi-module-projects)

JitPack 构建环境提供 `GROUP=com.github.USER`、`ARTIFACT=仓库名`、`VERSION=请求的 tag 或 commit`。自定义 `install` 需要将产物放入项目目录和 `~/.m2/repository`。因此冻结版本、安装目录、POM、`.module` 和内部依赖必须共同使用同一发布身份。[构建环境与自定义命令](https://docs.jitpack.io/building/#build-environment)

JitPack 接受 release tag、commit hash 和 `branch-SNAPSHOT`。实验可使用专用 prerelease tag，正式发布使用已经冻结的 tag。私有源码 commit 与公开壳 commit 应分别记入发布清单。[JitPack 版本规则](https://docs.jitpack.io/)

### 元数据与二进制文件

Maven Install Plugin 的 `pomFile` 参数可以把预先生成的 POM 与二进制一同安装。采用该入口时，应输入原构建生成的 POM，保留内部模块依赖、第三方依赖、scope 和 exclusions。[Maven 自定义 POM 安装](https://maven.apache.org/plugins/maven-install-plugin/examples/custom-pom-installation.html)

Gradle Module Metadata 描述 variants、依赖约束和 capabilities。Gradle 发布时会同时生成 POM 和 `.module`，POM 中的 marker 会引导 Gradle 读取 `.module`。公开壳应成套导出两种元数据，并核对所有文件引用及校验和。[Gradle Module Metadata](https://docs.gradle.org/current/userguide/publishing_gradle_module_metadata.html)

本轮后续实测发现，JitPack 会改写已发布 `.module` 的 component 和 variant 属性。维护者也确认服务端会重写 component、variants、文件和依赖，因此本地正确元数据与公开默认 Maven 接入需要分别验证。具体结果及原始失败记录见实验报告。[维护者确认](https://github.com/jitpack/jitpack.io/issues/4205#issuecomment-626500771)，[实验报告](/Users/macbook/Documents/CompanyProject/ai-app-bridge/docs/BINARY_PUBLICATION_EXPERIMENT_2026-11-05.md)

Gradle 默认插件 Marker 坐标为 `plugin.id:plugin.id.gradle.plugin:plugin.version`，其依赖指向插件实现模块。`pluginManagement.resolutionStrategy.useModule` 可以显式选择实现模块。两种消费者接入路径需要分别验证。[Gradle 插件解析与 Marker](https://docs.gradle.org/current/userguide/plugins_intermediate.html#sec:plugin_markers)

本项目已有 README 使用 `useModule("com.github.mobileAiDev.ai-app-bridge:ai-app-bridge-gradle-plugin:${requested.version}")`。验收首先覆盖该既有入口，再核对两个 Marker POM 的坐标和依赖。JitPack 对 Marker 的实际公开路径与路由还需用候选版实测。[当前接入说明](/Users/macbook/Documents/CompanyProject/ai-app-bridge/README.md)

### 版本固定与历史制品

JitPack 官方称公开制品发布七天后冻结。已经构建的版本在原 GitHub tag 或仓库删除后仍可下载，移动旧 tag 也会继续得到既有制品。实验应使用独立版本号，失败修复使用新版本。[JitPack 制品保留与冻结规则](https://docs.jitpack.io/faq/#can-artifacts-be-deleted-from-jitpack)

## 当前仓库的实现约束

八个 Maven 模块由一个 Android SDK、一个 Gradle 插件和六个 executor 组成。另有 `ai-app-bridge-uia` DEX runtime，它通过 CLI runtime bundle 分发。八模块的基础验收共十六份 POM/AAR/JAR，另有两个插件 Marker POM，并需覆盖构建实际生成的 `.module`。[Android 发布清单](/Users/macbook/Documents/CompanyProject/ai-app-bridge/docs/ANDROID_PUBLICATION.md)，[项目配置](/Users/macbook/Documents/CompanyProject/ai-app-bridge/settings.gradle.kts)，[UIA 构建配置](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/ai-app-bridge-uia/build.gradle.kts)

| 当前事实 | 原型要求 |
| --- | --- |
| executor 发布配置调用 `withSourcesJar()` | 按文件白名单导出公开包，同时处理 `.module` 中的 sources variant 和引用 |
| SDK、executor、插件各有 group/version 发布逻辑 | 使用一致的公开坐标构建，逐项核对内部依赖 |
| SDK 源码内嵌 `bridgeVersion = "0.4.19"` | 记录源码版本与壳实验版本，正式版从对应版本源码构建 |
| 插件 JAR 依赖 ASM，executor 存在互相依赖与 AndroidX 依赖 | 消费者实际解析并编译，核对最终依赖图 |
| 既有发布保留源码许可证与 NOTICE | 在二进制分发中保留对应的许可及归属信息 |

上述事实来自当前版本的 [executor 发布配置](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/executors/publishing.gradle)、[SDK 发布配置](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/ai-app-bridge-android/build.gradle.kts)、[插件发布配置](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/ai-app-bridge-gradle-plugin/build.gradle.kts)、[SDK 版本字段](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/ai-app-bridge-android/src/main/kotlin/io/github/mobileaidev/aiappbridge/android/AiAppBridge.kt)、[LICENSE](/Users/macbook/Documents/CompanyProject/ai-app-bridge/LICENSE) 和 [NOTICE](/Users/macbook/Documents/CompanyProject/ai-app-bridge/NOTICE)。

私有 CI 向另一公开仓库写入时需要跨仓库权限。GitHub Actions 自带 `GITHUB_TOKEN` 的权限限于 workflow 所属仓库，可为发布任务配置受限 GitHub App installation token 或专用 PAT。公开壳安装流程只读取公开文件，私有仓库凭证保存在私有 CI。[GITHUB_TOKEN 范围](https://docs.github.com/en/actions/concepts/security/github_token)，[额外权限方案](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token#granting-additional-permissions)

## Sonatype 收费核验

截至核验日，官方页面明确要求商业性质制品自 **2026-10-01** 起使用 Maven Central Publisher Pro，商业性质和发布量是独立判断维度。SDK、集成组件、开发工具等支持商业产品或服务的制品均可能适用。普通社区开源项目可使用免费发布额度，超量可申请调整或豁免。当前阈值以 Usage Center 为准，具体商业报价需要与 Sonatype 确认。下载限流由另一套规则管理。[Maven Central Publishing Limits](https://central.sonatype.org/publish/maven-central-publishing-limits/)

据此，本方案通过 JitPack 分发制品，无须购买 Maven Central 发布服务。若以后选择 Central，再按届时规则确认商业分类、额度和报价。该判断仅涉及 Central 发布服务的使用条件。

## 源码私有化的范围

GitHub 可从分支、tag 和特定 commit 生成源码归档。公开壳应从独立根提交开始，发布 tag 指向仅包含公开文件的提交。普通源码分支上删除文件后，旧提交仍属于历史。[GitHub 源码归档](https://docs.github.com/en/repositories/working-with-files/using-files/downloading-source-code-archives)

GitHub 官方说明，历史重写后，其他 clone、fork、缓存的 SHA 视图和 PR 引用仍可能持有旧内容。其他人的本地拷贝由其持有人管理，GitHub Support 的清除协助限于符合条件的敏感数据。已公开的历史源码应列为持续存在的外部副本。[GitHub 历史清理限制](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)

仓库使用 Apache-2.0。该许可证第 2 条授予永久、不可撤销的版权许可，第 4 条规定再分发条件。已按该许可分发的版本继续受其约束，后续私有维护与二进制分发需要保留适用的许可证、版权和 NOTICE 要求。正式调整发行条款前，应核对代码权属和第三方贡献范围。[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0)

当前源码还包含 npm CLI/Web、pub.dev Flutter 和 SwiftPM 分发入口。Swift Package 使用源码 target，过去的发布记录也包含这些渠道的源码交付。整体迁移需要逐个平台定义后续交付物和消费者接入方式，Android 原型先验证 Maven 发布链路。[Swift Package](/Users/macbook/Documents/CompanyProject/ai-app-bridge/Package.swift)，[CLI 包定义](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/package.json)，[Flutter 包定义](/Users/macbook/Documents/CompanyProject/ai-app-bridge/flutter/ai_app_bridge_flutter/pubspec.yaml)，[0.4.19 发布记录](/Users/macbook/Documents/CompanyProject/ai-app-bridge/docs/RELEASE_VERIFICATION_0.4.19_2026-10-19.md)

## 建议执行顺序

1. 在实验分支冻结源码版本和工具链，以隔离的 Maven 输出目录构建八模块，生成文件清单和 SHA-256。
2. 生成公开壳目录，仅包含预编译制品、审核后的 POM/`.module`、Marker、许可证、清单和安装入口。
3. 从公开壳安装到新的本地 Maven 目录，确认安装前后 AAR/JAR 逐字节相同，核对坐标、依赖及所有元数据引用。
4. 通过真实 Android 消费者验证既有 SDK、插件接入路径及 executor 编译，记录实际解析文件的 SHA-256。
5. 为壳建立独立根提交，在原公开仓库使用专用实验 tag 做 JitPack 验证。下载全部目标文件，核对公开产物、构建 commit 和消费者结果。
6. 完成多平台后续发布方案后，将完整研发历史复制到私有仓库并验证，再切换公开仓库默认分支和正式发布流程。
7. 为旧源码 refs、Release 附件、源码包和历史消费者列出逐项处置方案，依据已验证的可用性结果执行。

其中第 5 至第 7 步涉及远端状态。公开 Tag/JitPack 验证应在本地原型完成后单独推进，正式迁移以完整发布物和消费者验收结果为依据。

## 回退范围

| 所处阶段 | 回退动作与残留状态 |
| --- | --- |
| 本地实验分支和生成目录 | 切回原分支，按名称恢复 stash，按需删除实验分支和生成目录 |
| 私有仓库已复制 | 原公开入口继续提供既有版本，可暂停复制后的发布流程 |
| 实验 tag 已触发 JitPack | 停止后续发布，记录已产生的公开制品和版本身份 |
| 默认分支或发布流程已切换 | 按切换前保存的 refs 和配置恢复，验证旧版本下载与消费者构建 |
| 公开历史已重写、附件已删 | 需要逐项恢复服务端 refs、附件和配置，外部副本由各持有人管理 |

## 本轮验证结果与后续事项

- `0.4.20-binary.2` 的八模块和两个 Marker 已通过真实 JitPack 构建及 26 份公开文件下载核验。
- `.module` 已移除六个源码 variant，所需 variant、依赖及文件校验和通过本地和公开对照。
- 八份 AAR/JAR 在源码构建输出、公开壳、JitPack 下载和消费者缓存之间逐字节一致。
- 原生 Android 示例完成三种本地接入、四种公开接入构建，公开四种方式共生成八个 APK。
- JitPack 的聚合 POM、Marker 路由、`.module` 和 POM 说明字段改写均已记录。首次 `.1` 的旧解释器失败保留了完整证据。
- 私有仓库迁移、私有 Actions 实跑、iOS/Flutter/CLI/Web 后续交付方式及历史版本保留策略进入下一阶段。详细证据及执行步骤见 [实验报告](/Users/macbook/Documents/CompanyProject/ai-app-bridge/docs/BINARY_PUBLICATION_EXPERIMENT_2026-11-05.md)。
