# Moodle Hybrid/H5 真实复杂 App 基线（脱敏版）

日期：2026-08-30（Asia/Shanghai）  
用途：记录 Web/Ionic、Shadow DOM、retained page、opaque iframe 与网络隐私在新实现前的 held-out 基线。该报告不是修复后的通过证明。

## 固定基线

- 上游：`moodlehq/moodleapp`
- 版本：`5.2.1`
- commit：`66f26caf4b3a29727f10db5b76e493b6b4ccee90`
- 源码归档 SHA-256：`0e162e3f30cf965ad1f2df015ec855622f4e51cda2cc7cd060f1cf581454f58b`
- Bridge 只接入 development Angular 配置；没有修改业务 DOM、selector 或 production 配置。
- 账号、token、cookie、请求正文和本机路径均未写入本报告。

## 构建隔离

| 构建 | 结果 |
| --- | --- |
| baseline development | 成功，约 79.7s |
| debug Bridge development | 成功，约 46.4s |
| SDK copy 校验 | 与仓库源文件 SHA-256 一致 |

## 三类策略结果

| 场景 | static command.ok | recipe + postcondition | bounded + declared Browser/CDP Adapter |
| --- | --- | --- | --- |
| Help modal | false success，约 34ms | safe inconclusive，约 284ms | success，约 543ms |
| Accordion item | false success，约 14ms | safe inconclusive，约 264ms | success，约 333ms |
| 异步账号/页面切换 | false success，约 79ms | safe inconclusive，约 329ms | success heading 约 1.87s，稳定约 3.67s |

如果 bounded replanner 只能使用当时的 Web SDK Adapter，则三项都必须返回 capability gap；成功列是独立 Browser/CDP surface Adapter 的可行性证明。

## 已确认的能力缺口

1. 文本解析使用 ancestor substring matching，实际选择 `ion-content` 或 `ion-list`，命令返回 ok 但页面不变。
2. DOM snapshot 不遍历 open ShadowRoot，也没有 page/surface identity；Help modal host、dialog role、Close button均缺失。
3. Ionic retained hidden pages 排在 active page 前。My courses 的首 200 个 control 中 140 个为 zero-bounds；H5P 页首 200 个全部来自隐藏页。
4. H5P 使用 opaque `filesystem:` iframe；外层页面能看见 iframe，但不能读取内容。该情况必须显式返回 capability gap。
5. 基线捕获 734 个 UI event、8,647 个 mutation record，但没有正确分类 Help modal 打开/关闭。
6. 自动 XHR 捕获在基线中包含原始 request body；28 个 sampled POST 均标记未脱敏，其中 26 个含 token key。凭据值没有进入 evidence 文件，但证明必须在 enqueue/persistence 前完成投影。
7. 浏览器模式可捕获 XHR；设备上的 Cordova advanced-http 可能绕过 fetch/XHR，这属于明确的环境/Adapter 边界。

## 关键观测

| 项目 | 基线 |
| --- | --- |
| My courses 首 200 controls | 140 个 zero-bounds |
| 错误 course click | command ok，route 不变，前后截图字节完全一致 |
| Help modal controls | 32，总计 9 个 zero-bounds；未暴露 modal/dialog/Close |
| H5P controls | 200 个全部 zero-bounds，当前 iframe 无可操作 control |
| UI capture batches | 93 |
| UI events | 734 |
| DOM mutation records | 8,647 |
| route changes | 11 |
| dropped events | 0 |

## 脱敏证据清单

| Evidence | SHA-256 | 说明 |
| --- | --- | --- |
| `false-click-before.png` | `07bd1edec1bd7298efb6d4684cd40fd2afbcb3839f81b6d96205c20477a6c480` | 错误 course click 前 |
| `false-click-after.png` | `07bd1edec1bd7298efb6d4684cd40fd2afbcb3839f81b6d96205c20477a6c480` | hash 相同，证明 command ok 但无 UI 变化 |
| `help-modal-open.png` | `dcb6fe3356fabf64bfca8a9697915828615ca40f9dd51ee5a01bd3079e3c7903` | 视觉上存在但旧 DOM snapshot 缺失的 modal |
| `moodle-h5p-iframe.png` | `233176d02189b34fd00c997f9ed94a4b7b6de29969df5ef0c0ea9d9c945433d7` | opaque filesystem iframe |
| `moodle-my-courses.png` | `a93c9277c6edfd5125f5a6f9a9887cfb4312536f8e651844e7b43a046bebc24b` | retained page/zero-bounds 场景 |
| 原始 machine-readable summary | `a021d85a71514c883cd3edaa54c8a66f8ded002f45d352a242c7e918778fb2ff` | 留在 Git ignored artifact 中，不提交原始环境细节 |

## 对新实现的验收要求

- 默认解析为 active、visible、unblocked surface 内唯一的 role + accessible name；歧义不得点击。
- snapshot/observer 必须遍历现有及未来 open ShadowRoot。
- 先过滤 hidden/inactive/zero-bounds controls，再应用 `maxControls`。
- document、Ionic page、overlay、ShadowRoot、iframe 必须拥有稳定 surface identity。
- opaque/cross-origin/filesystem iframe 必须返回 capability gap，除非存在声明过的 child/CDP Adapter。
- 网络 Header、URL、body 必须在 capture enqueue 前投影；长期事实缓存不得保存原始 body。
- async route/overlay 必须经过稳定窗口，不能用一次即时快照判定成功。

