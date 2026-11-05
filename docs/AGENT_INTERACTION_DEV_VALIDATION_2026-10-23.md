# Agent 交互改进：dev 实施与验证

2026-10-23；从 `main@be5bd1b` 建立本地 `dev`。本轮仅修改和验证代码，未发布、未推送；包版本仍为 0.4.19，全局 CLI/MCP/skill、共享 Runtime 和业务项目依赖未升级。

## 实现范围

- `extract:{mode:"ui"}`：对已注册 tree/DOM 命令与 Intent 观察提供 `aab.ui/v1` 语义视图，保留文本、值、状态、上下文、来源覆盖与可用的当前定位信息。原始响应独立保存，按 `control.source.persisted/ref` 判断是否可重读。默认 `auto`、完整 `delta` 和 Script 内的普通 `ctx.call` 对象继续可用。
- 显式 `base`：同一完整 Web 页面、运行周期和查询范围可返回 added/updated/removed；换页、截断、过期、范围变化或 diff 更大时返回带原因的 full。UIA 的快照引用不适合跨快照匹配，返回当前完整语义视图；不按文本或位置猜测删除/定位。
- 现有 `web-steps` 增加 `present`；新增 `android-uia-steps`，提供读、唯一匹配、实际目标绑定、点击与条件等待。内部读取不推进 Agent 展示基线，只有收到对应展示后才 acknowledge。错误保留原回执，不自动重做动作。
- 新增普通 `javascript-repl` Script 配方：保留变量、函数和导入的 helper，支持顶层 await；通过原 `decide` 提交 eval/reset/close。沿用 Script 进程、目标、权限、回执、取消及结果持久化；不修改 resume 的源码冻结语义。MCP 工具仍只有 run/capabilities。
- MCP 定向说明、命令帮助、配方发现和两份 skill 同步；主 skill 保持 59 行。独立日志/截图/查询仍可直接调用 Bridge 命令。

同时修复复用摘要时暴露的压缩树问题：Native compact 节点不应消失；UIA compact 保留 checkable/checked；来源覆盖不能被未截断的投影升级成 complete；保留输入投影的截断与过滤。可用的 Native/UIA/H5/Flutter 绑定进入视图，显示 ID 不成为新的点击协议。

## 验证

`desktop/ai-app-bridge-cli` 内执行 `npm run check`：功能 **1959 通过、23 跳过、0 失败**；性能 **50 通过、0 失败**。跳过项按原套件的平台条件保留，主要为 Windows。两份 skill 均通过 skill-creator 校验，`git diff --check` 通过。

新增测试覆盖：值与重复标签、焦点/状态、完整重建、节点重排、独立调用者、过期/错误基线、换页/换范围、截断、源保存失败、输出预算、未知执行结果；常驻变量隔离、同步/异步/语法错误、输出限制、未 await 的 Bridge 调用排空、重复 decide、reset、关闭结果、CPU 死循环取消及会话超时。压缩树修正另经 108 项相关回归。

隔离的真实 Chrome + Web SDK + 本分支 MCP/Runtime 验证通过：

- 真正的 DOM 变化产生可读 diff；截断、基线缺失和导航得到明确 full。
- Intent 的 full → diff 保留当前 revision 与继续操作字段。
- 三条执行路径各运行 5 次，共 15 次真实表单提交；每次恰好提交一次，输入值与页面结果匹配。
- MCP 断开/重新连接后 REPL 变量仍在；重交原 decide 不重跑；close 得到持久化结果。

测试页与 Runtime 独立建立并关闭，未使用用户正在操作的生产权限页面。核心实现还通过了本地 tarball 的包外安装验证和 126 个命令发现；这次包验证早于最后的 compact 覆盖修正，最终代码以完整 check 和浏览器第 06 轮为准。

## 测量

完整样本、环境与源码校验值见 [测量 JSON](AGENT_INTERACTION_DEV_MEASUREMENTS_2026-10-23.json)。Node 26.3.0、Chrome 156.0.8078.48；最终测量在仓库测试套件结束后运行。每条路径 5 次，表中为中位数与最小—最大值；字节为完整 MCP 回包。

| 重复观察 | 字节中位数 | 耗时中位数 / 范围 ms |
| --- | ---: | ---: |
| 现有 auto | 10108 | 11.13 / 10.85—13.21 |
| 现有 lossless delta | 3609 | 12.87 / 11.48—13.56 |
| 新 readable UI diff | 3128 | 11.70 / 11.22—12.81 |

UI diff 相对 auto 少约 **69.1%**，相对已有 delta 少约 **13.3%**；没有证明采集变快。首次 UI 正文 **21501 B**，auto 正文 **9008 B**，因此保持显式可选，未替换默认 auto。

| 固定表单流程 | 每次外层调用 | 回包字节中位数 | 耗时中位数 / 范围 ms |
| --- | ---: | ---: | ---: |
| 直接命令 + auto | 5 | 41439 | 153.63 / 142.18—154.14 |
| 既有一次性 Script + helper | 1 | 1350 | 234.49 / 230.23—242.01 |
| 常驻 REPL 重用函数 | 1 | 3446 | 132.31 / 126.02—135.55 |

常驻重复执行相对一次性 Script 快约 **43.6%**，相对直接命令快约 **13.9%**。会话发现、启动与函数定义另需 **3 次调用、139.83 ms**；关闭也单独计，不包含在每次执行里。一次性 Script 已经能减少外层调用，这部分不是新 REPL 的独有收益；REPL 回包比单次 Script 的精简返回更大。

这些是确定性脚本测量，不含模型思考或新 Agent 首用发现/纠错，不证明陌生业务页面普遍提速，也未达到“默认路径所有任务端到端改善 20%”的广泛结论。样本用于选择开发方向，不作统计显著性宣称。

## 边界与复现

Native/UIA/Flutter/iOS 使用已有真实采集材料和受控 fixture 验证；本轮未做新的物理设备动作验收。唯一在线云机的 UIA Runtime 未运行，本轮未启动或改变该设备环境。未在 Windows 主机或实体 iOS 设备实测，Python 没有常驻 REPL/新 helper 对等实现。

REPL 使用 Node REPL 的作用域语义（包括 const/await 限制），属于可信本地代码。整个 Script 的 timeout 包括等待 Agent 的时间；错误不回滚已发生效果。进程退出丢失内存变量，不恢复堆、不重放历史代码。完整内部调用载荷仍按既有 `recordingDir` 合同保留，普通事件历史有留存上限。没有增加通用 Chrome 接入或全平台稳定节点身份。

复现浏览器验证：给 `AAB_PLAYWRIGHT_MODULE` 和 `AAB_CHROMIUM_EXECUTABLE` 指定已有安装，再执行 `node scripts/validation/agent-interaction-browser.js /absolute/new-artifact-directory`。脚本创建隔离 Runtime/FactStore/浏览器页面，结果写入 `result.json`。详细使用见包内 [Script authoring](../desktop/ai-app-bridge-cli/docs/SCRIPT_AUTHORING.md) 和 [响应提取](../desktop/ai-app-bridge-cli/docs/RESPONSE_EXTRACTION.md)。

验证过程的修正均保留在记录中：最初套件发现旧文案断言和 skill 同步时机问题，已修复后全套通过；REPL 错误处理返回值及语义投影遗漏已通过测试修复。浏览器验证器曾误用 query 的 tag-only 参数、未解码 auto 表格、把请求取消当作 ok:true，均为验证器合同错误；最终第 06 轮完整通过，前三项失败说明列在测量 JSON 中。
