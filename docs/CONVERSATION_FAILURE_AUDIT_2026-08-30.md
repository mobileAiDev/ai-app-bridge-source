# AI App Bridge 近期任务失败审计

日期：2026-08-30（Asia/Shanghai）

## 范围与限制

- 可检索窗口约为 2026-08-10 至 2026-08-30，覆盖用户要求的最近半个月，但不是完整 30–45 天归档。
- 共检查 60 个可见任务，其中 12 个与 AI App Bridge 直接相关；抽取 123 个近期 turn、4,902 次 Bridge 调用。
- 标题、摘要和命令输出仅用于归类；设备序列号、账号、token、代理地址和本机敏感路径不进入本报告。
- 因任务分页和归档可见性限制，以下数字是可复核下界，不冒充全量遥测。

## 失败分布

| 指标 | 结果 |
| --- | ---: |
| Bridge 调用 | 4,902 |
| 顶层失败 | 119（2.43%） |
| 中断调用 | 20 |
| 失败 turn | 2 |
| 长对话压缩 | 122 |
| 明确空 `text` / `targetText` / `payload` 参数错误 | 6，分布在 4 个任务 |
| 文本定位相关失败 | 43，分布在 5 个任务 |
| 设备、包、端口或 runtime 混淆 | 至少 5 个任务 |
| 单次失败耗时不少于 10 秒 | 28 |

失败最多的命令是 `batch`（46）、`tap-text`（22）、`tap`（14）、`wait-text`（8）、`tap-uia-text`（8）和 `tap-flutter-text`（5）。因此“text required”确实存在，但它不是最大的损耗；真正占比更高的是文本定位不唯一、错误 UI 层、目标设备/runtime 混淆，以及失败前经历冗长 fallback。

## 反复出现的根因

1. **只有 dispatch，没有 effect 证据。** 点击命令成功并不等于目标组件收到事件，更不等于页面、弹窗或业务状态改变。
2. **文本不是稳定身份。** ancestor substring、重复文本、隐藏 retained page、Compose/Flutter semantics 与 UIAutomator 不一致都会让文本点击命中错误对象。
3. **缺少时间维度。** 延迟弹窗、动画、光标、异步 route 和稳定后的二次 UI 变化无法由单张树或截图表达。
4. **目标身份不完整。** 曾出现两台 Android 设备同时映射本机 18080，错误设备返回了看似成功的结果；任务记录还出现过透明 Probe Activity 和 stale runtime。
5. **每步重新发现 surface。** 全量 UIA、逐步模型思考和重复连接发现把本可在数百毫秒完成的动作放大到数秒。
6. **设备级事实缺口。** 外部进程占用串口等问题只看 App 日志无法解释，但无限量 device log 又会挤占更重要的执行/UI/网络事实。

## 本轮设计如何对应

| 历史问题 | 本轮措施 | 当前边界 |
| --- | --- | --- |
| 点击假成功 | ActionReceipt、命中组件、handled 状态、effect/goal 分层、full feedback 时间窗口 | goal 仍必须由调用方声明后置条件 |
| 错层/延迟弹窗/动画 | UI semantic/render/interaction/stable 事件；无变化时回退 tree + screenshot | opaque iframe、系统外部 UI 仍可能是 capability gap |
| 多设备/端口混淆 | `serial + package/bundle + runtimeEpoch` 事实身份；Android 自动动态独占 forward；请求执行前 expected app/runtime 校验 | action lease 是归因窗口，不是跨进程分布式锁 |
| 每步思考慢 | 保留 `batch` 高层命令，增加有界 recipe、条件、后置条件、soft deadline 和安全 retry | 设备动作与真实稳定等待仍有物理成本 |
| 事实按问按取 | Host/Android/iOS/Flutter 主动写 segmented mmap；按 target/runtime/action/time/cursor 查询 | device-wide log 仅显式 opt-in 且有独立配额 |
| 日志/网络隐私 | canonical 落盘前脱敏；网络正文默认不持久化；敏感 UI 输入只保存长度/结构 | 第三方 SDK 绕过已声明 capture hook 时需专用 Adapter |
| 长对话分不清上下文 | 每条事实携带 target、platform、app、runtime epoch、actionId 和三类时间戳 | 对话压缩本身不是存储层可完全消除的问题 |

## 优先级结论

按历史收益排序，应优先保证：目标身份与动作回执、时间化 UI observer、预编排 recipe、按 actionId 自取事实；再扩展特定 surface Adapter。单独增加更多文本命令或无边界的全设备日志，收益低且会放大歧义、性能和隐私风险。
