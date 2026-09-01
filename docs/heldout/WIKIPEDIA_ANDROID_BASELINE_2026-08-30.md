# Wikipedia Android 真实复杂 App 基线（脱敏版）

日期：2026-08-30（Asia/Shanghai）  
用途：记录 segmented mmap、ExecutionCore、稳定反馈和多 surface routing 实施前的 held-out 基线。该报告不是修复后的通过证明。

## 固定基线

- 上游：Wikimedia `apps-android-wikipedia`
- commit：`0777721523cb5ad76c1a01d560f4a5b185e1da15`
- 测试包：`org.wikipedia.dev`
- 业务 Activity：`org.wikipedia.main.MainActivity`
- Bridge 仅通过 debug dependency 注入；未修改 Wikipedia 业务 UI、selector 或 test id。
- release 构建复核不含 Bridge runtime。
- 设备序列号、型号、本机 SDK 路径、代理地址等环境标识已从本报告删除。

## 构建隔离证据

| 产物 | 结果 | SHA-256 |
| --- | --- | --- |
| 无 Bridge dev debug | 构建成功 | `8949c3182c5ac0bc67282e832c51e909d6de71955bbf84f6ffc7411a728b80a2` |
| debug-only Bridge | 构建成功 | `d5d4af3f86b8eaa8357f8ff66de5fe2803e5527d6501f500c41567b56c7e16b6` |
| 无 Bridge dev release | 构建成功且 release 不含 Bridge | `ecf5179d7ad9238a8e2b6f56b91b3bb3716190b409168ef3bb16df49aa35b8e3` |

## 三类策略结果

`static` 只相信 command/action `ok`；`recipe` 检查预先声明的后置条件；`bounded` 允许重新观察顶层窗口并在 Native tree、UIAutomator、WebView DOM/CDP 间有界切换。

| 场景 | static | recipe | bounded |
| --- | --- | --- | --- |
| Compose 首启、onboarding、Explore | Activity 已切换但页面显示网络错误，形成 false success | 截图与失败文本使结果降为 safe inconclusive | 识别 Compose surface 后改用 UIA，最终真实列表加载并验证 |
| 搜索入口与结果列表 | 被引导层遮挡仍返回 ok；同名文本命中搜索框而非结果，两次 false success | blocker 与目标 Activity 后置条件使其降为 safe inconclusive | 关闭顶层 blocker，使用唯一副标题定位结果并进入文章 |
| WebView 文章、异步弹窗、链接预览 | Activity 短暂正确后异步弹窗覆盖；popup 点击命中错误层，均 false success | 加稳定窗口、重截图及 popup-absent 条件后可安全判定 | 重观察后处理 popup，使用 H5 selector/URL 完成链接预览和文章跳转 |
| 返回栈 | BACK 只证明 keyevent 发出 | Activity/H5 URL 双后置条件通过 | 同样通过，并在 Native 与 H5 两层验证 |

本轮确认 5 个 action-level false success。普通 recipe 捕获 4 个；剩余一个证明必须加入 quiescence/stability window。

## 已确认的能力缺口

1. Compose 页面 Bridge tree 只到 `AndroidComposeView`，需要 UIA/Compose semantics Adapter。
2. 重复文本必须返回候选、容器和 selector identity；只按文本点击会误选。
3. Bridge tree、UIA 和 screenshot 对顶层 overlay/z-order 的可见性不一致，必须合并并在点击后验证目标层变化。
4. H5 DOM/CDP 对文章正文有效，但文本操作需要返回候选和拒绝原因；真实 href selector 才稳定成功。
5. H5 JavaScript click 可绕过可见遮挡，默认必须尊重 topmost modal，除非明确允许 background DOM action。
6. 大 WebView 的 UIA dump 约 1.88MB、5,224 节点；应先识别 surface，再复用 H5/CDP，避免每步全量 UIA。
7. 基线事实缓存只积累了部分 events，未自动形成足够 network/log/state 事实，仍依赖 Agent 主动截图和查询。

## 性能基线

| 操作 | 观测时间 |
| --- | ---: |
| Compose 通用 tap-text fallback | 约 2.8s，最慢约 9.5s |
| 直接 UIA 文本点击 | 约 2.5s |
| Native Bridge-tree 点击 | 约 0.46–0.66s |
| Native input-text | 约 0.50s |
| H5 DOM | 约 0.33s |
| H5 selector click | 约 0.35–0.68s |
| CDP pages | 约 0.76s |
| BACK dispatch | 约 0.28–0.31s |
| H5/Activity 后置条件 | 约 1.69–2.60s |

这些数字只作为旧实现基线，不能替代新实现的重复测量。

## 脱敏证据清单

大体积文件留在 Git ignored artifact 目录；提交报告只保存稳定文件名和 hash。

| Evidence | SHA-256 | 说明 |
| --- | --- | --- |
| `01-first-launch.png` | `a278f0bc4acecf1f91d28f24b9c112cc257b8efea79b739d9f78d1ca2465cbe2` | Compose 首启与 surface 差异 |
| `05-after-onboarding.png` | `5c61fc868181f9ef2c168ad0e2a1f00e402c061e4bff8d8f7228d0c7ad3c5b59` | Activity 已切换但业务页面失败 |
| `06-explore-loaded-via-proxy.png` | `9e0a27dcf9b18f17d30af076166895a1ef891e493a83f74e702d490fa57c2e84` | 真实复杂列表加载 |
| `07-search-empty.png` | `bb9aef80c43721c4940128b43b5f3e9e4983958d1043e928f4efe48236335ede` | 搜索页 blocker |
| `08-search-unblocked.png` | `46b80375e8b11ebe242aa85b49a63e641571e74be873fa2e3e3d37551b84d01e` | blocker 已关闭 |
| `10-article-android.png` | `84e6a775e98ca2f7249fe6e0ab45664c377fce61481c6adeba3ddf91c6177141` | 异步 blocker 覆盖文章 |
| `11-article-android-after-blocker.png` | `b22e750daa28cc749a3f8fb1be8a213b3dcbb3891bd8f36ac67d3b5c5aac80de` | WebView 与 popup 并存 |
| `12-after-h5-link-click.png` | `b7d822296cc199e0385b426df179ee9bed6de9fa2a17a3a7fa217ed20a1db49e` | background DOM action 风险 |
| `13-link-preview-clean.png` | `8a9a25a6b62a93c5f9a4407f56b0538ad90853f9cbebda1882e73f05e870cb62` | 第一次点击关闭错误层 |
| `16-link-preview-opened-article.png` | `00bcb311ce0914e03f7020b9c6cf389325b86efd9e7cc816cf0618cc08074ac3` | bounded flow 最终文章 |

## 对新实现的验收要求

- command `ok` 不得直接映射为 effect/goal success。
- feedback 必须报告目标候选、命中 surface/window、dispatch receipt、稳定窗口和最终后置条件。
- surface routing 必须缓存，不得每步重复失败链。
- delayed overlay 必须在稳定窗口中被观察，或明确返回 inconclusive。
- background DOM action 默认阻断。
- UI、network、log、state 与 execution timeline 必须自动进入事实缓存，并能按 actionId 查询。

