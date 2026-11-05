# 跨平台输入能力扩展方案：键鼠、文本提交与专属输入法

日期：2026-10-26。状态：**方案与调研，尚未实现、安装或验收新增能力。** 基于 `dev` 工作区、HEAD `be5bd1b` 及当前未提交代码核对。设备证据仅包括 Android 的只读探测；iOS、Web 的新增能力结论来自官方文档与源码。

关联证据：[Android 调研与 K2 权限诊断](ANDROID_KEYBOARD_MOUSE_INPUT_RESEARCH_2026-10-26.md)、[iOS 输入能力调研](IOS_INPUT_CAPABILITIES_RESEARCH_2026-10-26.md)。本文是覆盖所有平台的实施方案，不能以某一平台通过代替其他平台验收。

## 1. 决策与范围

可以作为**现有 Bridge 的能力扩展**完成。复用 MCP `capabilities/run`、CLI 命令注册、Intent、Script、平台 provider、目标定位、设备通信和执行回执。新增 Android HID 执行模块与独立 IME APK，扩展现有 Web 执行器；iOS 沿用 WDA，专属键盘先做受限文本通道验证。

需要局部增加输入状态、会话占用、焦点绑定和输入法恢复。尤其“按住键，再操作鼠标”会跨越单次动作，不能只加几个参数就认为生命周期已经正确，也不需要为此重建整个执行架构。

明确区分四类能力：

| 能力 | 对外承诺 | 典型实现 |
| --- | --- | --- |
| 设备级 HID | 操作系统识别一个键盘/鼠标输入设备 | Android UHID；经验证的 USB AOA HID |
| 输入事件 | 合成键盘、鼠标或触摸事件 | Android 系统注入、iOS XCTest/WDA、浏览器自动化 |
| 文本提交 | 向当前编辑器提交指定 Unicode 字符串，保留未被选中的其他文字 | Android Bridge IME、iOS Keyboard Extension、浏览器 `insertText` |
| 整框替换 | 把目标编辑器内容替换成指定值 | 现有 `input-text`、Flutter 输入、H5/Web SDK 输入、Playwright `fill` |

scrcpy 默认 SDK 模式与 `adb shell input` 都属于系统事件注入；它们不能作为“已模拟 HID 设备”的证据。HID 发送按键状态，也不能直接编码任意中文字符串。测试原输入法拼音组词使用 HID + 原输入法；准确插入指定中文使用独立文本提交通道。[scrcpy 键盘模式](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/keyboard.md)

后端在执行前明确选择。缺少 UHID 权限时返回原因，不静默改走事件注入；专属输入法不可用时不静默整框替换。现有命令语义保留，新能力通过新增操作开放。

## 2. 平台与 UI 框架的覆盖关系

| 平台/页面 | 键鼠路线 | 中文文本路线 | 需要单独处理的部分 |
| --- | --- | --- | --- |
| Android 原生 | UHID；USB AOA 为单独验证路线 | Bridge IME | 原生定位、编辑器焦点与结果读取 |
| Android Flutter | 共用同一设备 HID | 标准 `TextField/EditableText` 共用 Bridge IME | Flutter 节点定位、输入格式化器、焦点与结果验证 |
| Android WebView/H5 | 共用同一设备 HID | 标准网页编辑器经 WebView 共用 Bridge IME | DOM/frame 定位、网页焦点、JS 校验及结果读取 |
| iOS 原生、Flutter、WKWebView | WDA/XCTest 已有事件路线；没有已验证的真机通用虚拟 HID 后端 | 现有 WDA/SDK 文本路线；可选 Keyboard Extension | 第三方键盘限制、框架定位、签名运行环境及真机验证 |
| iPadOS | 单独探测 XCTest 支持的键盘/指针交互；仍属于测试事件 | 同 iOS 文本路线 | OS/Xcode/API 版本、现有 WDA 是否接入；不推广到 iPhone |
| 桌面 Web：Chromium/Firefox/WebKit | 在现有 Playwright 执行器扩展键鼠事件 | `keyboard.insertText`；已有 `fill` 保留替换语义 | 浏览器会话所有权、文档/焦点绑定、引擎差异 |

**Android Flutter 和 H5 不需要各做一套 HID 或输入法。** Flutter 标准编辑器连接系统文本输入；Chromium 的 Android IME 实现将 `InputConnection` 的组合/提交文本传入网页编辑器。这支持共用底层输入模块，但不是当前所有 App 已兼容的证明。[Flutter TextInput](https://api.flutter.dev/flutter/services/TextInput-class.html)、[Chromium IME 实现](https://chromium.googlesource.com/chromium/src/+/56d606947d05764a2effb644561263f8c77372dd/content/public/android/java/src/org/chromium/content/browser/input/ImeAdapterImpl.java)

框架主要决定“定位谁、焦点是否正确、怎样读取结果”；操作系统决定“通过什么输入通道”。自绘编辑器、自带键盘、未建立系统输入连接、只读字段、格式化/长度限制仍须分别处理。Flutter Web 属于浏览器路线；iOS 中的 Flutter/H5 属于 iOS 路线。

## 3. 增量接入位置

```mermaid
flowchart TD
  A[既有 MCP / CLI / Intent / Script] --> B[命令注册、权限、目标与回执]
  B --> C[Android provider]
  B --> D[iOS provider / WDA]
  B --> E[现有 Web executor]
  C --> F[新增 HID shell runtime]
  C --> G[新增 Bridge IME APK]
  F --> H[系统键盘与鼠标设备]
  G --> I[当前编辑器 InputConnection]
  D --> J[现有测试输入与增量按键]
  D -.可选验证.-> K[Keyboard Extension]
  E --> L[浏览器键鼠事件与文本插入]
  M[既有 Native / Flutter / DOM 定位与结果读取] --> B
```

| 现有位置 | 本次扩展 |
| --- | --- |
| [command-registry.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/command-registry.js:21) | 新增 Android 命令族与 schema、操作级 mutation 分类、Script 权限；扩展既有 Web/iOS 合同 |
| [command-request.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/command-request.js) | 沿用通用请求，不新增一组平行 MCP 工具 |
| [device-provider.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/device-provider.js:2684) | 分发新能力；保留 `input-text/keyevent/swipe` 的原合同 |
| [uia-runtime-port.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/uia-runtime-port.js:157)、[ADB socket transport](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/adb-socket-transport.js) | 复用内容哈希部署、`app_process` 和指定设备 socket 的模式；HID runtime 独立运行 |
| [device-mutation-lease.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/device-mutation-lease.js:50)、[script-host-port.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/script/script-host-port.js:234) | 为输入会话增加持续占用与同 owner 准入，取消/超时有明确清理证据 |
| [android-test-session.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/recipes/android-test-session.js:11) | 复用输入法设置保存/恢复思路，增加“仍由本会话控制才恢复”约束 |
| [Playwright schema](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/executors/command-schema.js:15)、[worker](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/executors/playwright-worker.js:140) | 在既有会话、文档身份与回执上加文本插入及键鼠动作序列 |
| [ios-provider.js](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/ios-provider.js:720)、[WDA managed routes](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/runtime/ios-wda/AABWDAManagedRoutes.h:168) | 增加已探测支持的操作；键盘扩展另设可选模块，不替换 WDA |

HID 与 IME 可以共用部署、传输和会话工具，但权限与进程保持明确：HID 由具备节点权限的 shell runtime 执行，IME 是普通安装 APK 内由系统绑定的输入法。不能把 `/dev/uhid` 操作放入 IME APK 就认为获得了 shell 权限。

## 4. 建议的最小公开合同

以下为**待实现的命名和合同建议**，不是当前可调用命令。

| 入口 | 操作 | 关键约束 |
| --- | --- | --- |
| `android-hid` | `status / prepare / open / perform / state / receipt / close` | `open` 显式指定 `uhid` 或经验证的 `aoa`；同时持有键盘和鼠标；`perform` 接收有界、有序动作 |
| `android-ime` | `status / prepare / open / editor / commit / receipt / close` | `commit` 绑定会话及编辑器代次；提交 Unicode，不全选；`close` 执行条件恢复 |
| 既有 `web-executor` | 增加 `insertText` 与 `inputSequence` 动作 | 沿用 browser/session/frame/document/action 身份；浏览器事件不标记为 HID |
| 既有 iOS 输入入口 | 增加经验证的按键/文本操作 | 按设备/API 开放；Keyboard Extension 经 PoC 后再确定公开合同 |

状态查询不安装、不启用输入法、不创建 HID。实际注册设备、切换输入法、准备安装均按 mutation 管理。状态应分别报告“已检查权限”“已注册设备”“已完成指定流程验证”；节点存在不等于可用，源码支持不等于真机验收。

回执至少包含实际 `mechanism/backend`、会话身份、`actionId`、是否已提交及结果是否未知；编辑操作附编辑器代次。复用原有执行记录，避免另建一套日志体系。具体报错包括权限不足、设备占用、无输入连接、焦点已变、后端不支持与回执未知；不会用另一个后端的结果掩盖失败。

对状态不明的输入，先查原 `actionId` 回执，禁止重复提交文字或重放按键。编辑器最终内容、页面导航或业务提交由现有观测能力验证；设备/浏览器接收动作不能直接返回“业务成功”。

## 5. Android HID 模块

### 5.1 设备支持与初版范围

使用独立的小型 shell DEX runtime，通过现有 ADB 通路启动，管理同一会话中的键盘、鼠标描述符与报告。无需启动 UIA 或额外持有 `UiAutomation`。ADB 可以同时承载两种设备的控制，USB 与 TCP/IP ADB 均可作为 UHID 传输。[scrcpy UHID 管理实现](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/server/src/main/java/com/genymobile/scrcpy/control/UhidManager.java)

初版把“全功能”落到可验收范围：常规键盘按下/释放、修饰键、组合键、按住、方向/功能键；鼠标相对移动、左/右/中/两侧键、纵横滚轮与拖动。可采用六个普通键加修饰键的 HID 报告；超出同时按键数量明确拒绝，不丢键。媒体键、NKRO、特殊厂商键和多显示器暂不宣称支持。[键盘报告参考](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/app/src/hid/hid_keyboard.c)、[鼠标报告参考](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/app/src/hid/hid_mouse.c)

按键合同表达物理键及状态，字符结果由设备布局和 IME 决定。鼠标相对移动与截图绝对坐标是不同语义，保留原有精确点按与触摸手势；不暗中把 HID 鼠标点击改成触摸。

### 5.2 K2 MINI 与兼容路线

K2 MINI Android 7.1.2 的 `/dev/uhid` 存在，但只读查询被 SELinux 拒绝；当前 shell 也无法只读打开。`uinput` 同样受阻。本轮没有更改权限，UHID 不列为该设备当前可用能力。节点实际 DAC 配置未读出，不能承诺单改 mode 或组即可修复。

USB AOA 2.0 HID 是独立候选：先确认物理 USB 通路与设备 AOAv2 支持，再验证注册键盘和鼠标。HID 功能不以 shell 能访问 `/dev/uhid` 为前提；只有 TCP ADB 的云手机不能直接用这条 USB 通路。当前 K2 尚未完成 AOA 探测，不能把候选写成已兼容。[AOA 2.0 HID 与支持探测](https://source.android.com/docs/core/interaction/accessories/aoa2)

若限定“当前 K2、只用 ADB、不改变系统权限”，当前没有已验证的 HID 方案；这不等于所有 Android 7 都不能模拟 HID。厂商系统授权与外部 USB 路线单独评估，不默认改系统策略。

## 6. Android Bridge IME

### 6.1 行为与框架覆盖

新增可独立安装的输入法 APK，以 `InputMethodService` 注册。安装、启用、选中后，从当前 `InputConnection` 调用 `commitText(text, 1)`。无需在目标 App 接入 SDK，也不依赖 UHID/root；核心接口在 Android 7 之前已存在，但 K2 的具体输入流程仍须实测。[创建输入法](https://developer.android.com/develop/ui/views/touch-and-input/creating-input-method)、[当前连接](https://developer.android.com/reference/android/inputmethodservice/InputMethodService#getCurrentInputConnection())

首版只做最终文字提交，不实现拼音词库。普通 Android、Flutter、H5 编辑器共用它。输入流程为：使用已有定位能力聚焦 → 确认 Bridge IME 活动及输入连接 → 取得编辑器代次 → 提交 → 从目标页面验证结果。

`commit` 的合同是在当前光标/选区编辑，不调用全选。明确选择 composing 处理策略；建议首版要求调用者选择 `finish-existing`，先结束已有组词状态再提交，避免无意替换未完成的 composing 区域。若结束或提交失败，分别报告已发生的阶段，不重试。整框替换继续使用原命令。[InputConnection 合同](https://developer.android.com/reference/android/view/inputmethod/InputConnection)

`onStartInput/onFinishInput` 及连接更换使旧编辑器代次失效。校验 `EditorInfo` 的包名等属性，但不把可能重复的 `fieldId` 当作全局唯一控件 ID。无 SDK 的系统连接不能保证与某个 Flutter 节点或网页 DOM 元素一一绑定；需要相应观测能力核对焦点，缺失时如实报告绑定范围。

### 6.2 通信、分发与恢复

- 复用指定设备的 ADB socket 传输。采用 Host 生成的会话身份、认证信息和明确 socket 名，输入正文走有界协议，避免依赖 shell 文本转义。
- 独立签名 release APK 不能假设支持 `run-as`。现有 SDK 的私有端点文件发现方式不能原样照搬。[当前 SDK 发现合同](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/docs/COMMAND_CONTRACT.md:209)
- bootstrap 候选为受调用权限保护的显式 receiver：只允许授权的 shell/系统调用者初始化会话，再通过认证的设备本地 socket 收发。保护权限在 K2 与现代 Android 上须做小范围验证；若不满足，先报告缺口，不开放无保护的任意广播输入。
- APK 与 runtime 纳入现有发布物，固定应用身份/签名、版本、内容哈希与协议版本。新增 Android application 构建模块即可，不因本功能升级整个工程工具链。
- 保存当前 Android user、原输入法、相关 subtype 及本次实际修改的设置。结束时仅恢复仍由本会话控制的值；用户中途切换后不强行切回，不整体覆盖 enabled IME 列表。
- Host 记录恢复 journal；断连后 IME 设备端超时停止接收新输入，并在仍为本会话活动输入法时尝试恢复原 IME。细粒度设置恢复失败须保留待恢复记录，不能声称已经完整恢复。

APK 不收集用户的其他输入。日志与普通回执保存必要的身份、阶段、长度和错误，敏感文本不写入普通日志。精确内容校验通过任务已授权的观测路径完成。

## 7. 持续按住状态与任务占用

当前 Script 对普通 Android mutation **逐次调用**取得并释放设备 lease；把 `keyDown` 和 `keyUp` 放在同一个 Script 中，并不能自动保证中间没有其他任务进入。[mutationResult](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/script/script-host-port.js:234)、[admitExecutionMutation](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/execution-admission.js:8)

因此按两层实施：

1. 首个可交付接口支持有界动作序列，在一次占用期间完成“按 Ctrl → 按鼠标 → 移动 → 释放鼠标 → 释放 Ctrl”；正常结束处于全释放状态。
2. 需要在按住期间观察并决定下一步时，增加由 managed operation 持有的输入会话，使整个持有期间保留设备占用，并允许同一 owner 的后续调用进入。不能只调用现有 `retain()` 就假定跨命令身份与锁生命周期已经接好。

状态以设备会话为准：维护已按下键/按钮、有序序号、会话超时和原动作回执。取消、显式关闭、超时都释放输入状态；UHID 关闭描述符会销毁虚拟设备，但仍须验证目标 App 不残留拖动等状态。[Linux UHID 生命周期](https://docs.kernel.org/hid/uhid.html)

Host `finally` 不能解决断连后送不出释放的问题，设备端必须有超时清理。AOA 清理需要 Host USB 后端发送中性报告/注销，并验证断开行为；不能套用 UHID 文件描述符清理实现。失败后查询与清理原会话，未确认释放时阻止新的冲突输入。

## 8. iOS / iPadOS

**当前不承诺仅靠现有调试连接，把电脑注册成 iPhone/iPad 的一套虚拟 HID 键鼠。** 本轮没有找到普通 iOS App 可用的通用 UHID 等价接口；Apple `HIDVirtualDevice` 当前列出的平台是 macOS。WDA 的 IOHID usage、文本和触摸合成都属于测试输入，不能据名称中的 HID 就宣称注册了硬件设备。[Apple HIDVirtualDevice](https://developer.apple.com/documentation/corehid/hidvirtualdevice)

iPhone/iPad 支持实际外接设备是另一件事。可编程 USB/Bluetooth 外设作为硬件路线保留研究项，但电脑端能否扮演 peripheral、设备/系统设置、键鼠组合与断连恢复均未验证，也不把普通 USB 数据线连接视为已经具备这项能力。[Apple 外接指针设备](https://support.apple.com/111775)

软件增量继续复用 WDA：按当前 OS/Xcode 和实际入口，逐项开放单键、设备键及支持的 iPad 键盘/指针操作。当前固定 WDA 的 pointer actions 实际只放行 touch，不能直接当成通用鼠标后端；其 keyDown/keyUp 汇总为文本的实现也不保证独立按住状态。具体源码和版本差异见 [iOS 调研](IOS_INPUT_CAPABILITIES_RESEARCH_2026-10-26.md)。[Apple XCTest 能力范围](https://developer.apple.com/documentation/xcuiautomation/xcuielement)

专属 Keyboard Extension 可用 `textDocumentProxy.insertText()` 提交中文，普通 Flutter/WKWebView 可共用系统文本通道，但先作为可选 PoC：

- 必须安装、启用并选中，不能把安装成功当作当前活动。
- secure text、PhonePad/NamePhonePad，以及主动禁止第三方键盘的 App 不支持；不把所有数字字段都归为此限制。
- 扩展作用于当前文本代理，不负责任意 App 元素定位，也不提供鼠标和通用系统按键。
- 直接联网或写共享容器需要 Full Access；当前文档允许未 Full Access 时只读 containing app 共享容器。文本提交本身与远程命令通道的权限分别判断。
- 远程命令/回执、到期去重、焦点确认、系统回收扩展及切换行为必须先验证，不能把扩展当作永久后台输入服务。

来源：[创建键盘](https://developer.apple.com/documentation/uikit/creating-a-custom-keyboard)、[键盘限制](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/CustomKeyboard.html)、[当前 Open Access 合同](https://developer.apple.com/documentation/uikit/configuring-open-access-for-a-custom-keyboard)。Simulator 单独列能力与测试结果，不作为真机 HID 支持证据。

## 9. 桌面 Web

当前已有 Playwright 执行器，覆盖 `fill/type/press/hover/drag` 等动作。其 worker 启动并持有自己的浏览器，因此新增能力先针对这些受管理会话；不顺带承诺控制用户任意已打开的浏览器。现有页面 SDK 的 `web-input` 是 DOM 整框替换与事件通知，保持该语义。[现有 worker](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/executors/playwright-worker.js:169)、[Web SDK input](/Users/macbook/Documents/CompanyProject/ai-app-bridge/web/ai-app-bridge-web/src/index.js:528)

在现有 executor 内补两类动作：

- `insertText`：聚焦并验证指定编辑器后，向当前光标/选区提交 Unicode。Playwright 官方支持直接插入中文；该操作不生成逐键 keyDown/keyUp，因此不宣称测到了真实输入法候选过程。
- `inputSequence`：键盘 down/up、修饰键与鼠标 move/down/up/wheel，共用同一浏览器输入会话。鼠标坐标使用 viewport CSS 像素；键名与修饰键按浏览器平台解释。

来源：[Playwright Keyboard](https://playwright.dev/docs/api/class-keyboard)、[Playwright Mouse](https://playwright.dev/docs/api/class-mouse)。这些是浏览器输入自动化，不创建操作系统 HID，也不控制地址栏或系统原生窗口。浏览器内最终中文提交不需要再装桌面专属输入法。

定位后必须再次检查 frame/document 与焦点；页面导航、iframe 更新、编辑器移除应使旧动作身份失效。现有回执/去重继续生效，状态未知不重放。受控组件、富文本编辑器、IME 相关事件监听和字数格式化分别检查最终效果。

如果进一步需要网页 composing 状态测试，可对指定 Chromium 会话研究 CDP `imeSetComposition` 等实验接口；这是浏览器编辑状态测试，仍不覆盖操作系统中文输入法的候选 UI，不承诺跨浏览器等价。[CDP Input 官方协议](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/Input.pdl)

## 10. 实施顺序与通过条件

| 阶段 | 工作 | 完成条件 |
| --- | --- | --- |
| 0. 锁定失败案例 | 在同一设备、同一页面记录当前替换/软键盘输入的问题及期望 | 有可复现输入、选区、焦点和预期结果；已有失败单独记录 |
| 1. Android IME | 独立 APK、明确安装启用、通信、编辑器代次、提交/回执与恢复 | K2 与一台现代 Android；原生、Flutter、H5 均覆盖无 SDK 或清楚标注 SDK 依赖的流程；中文插入与取消恢复通过 |
| 2. Android UHID | shell runtime、同时键鼠注册、有界动作、会话状态与清理 | 真机确认系统注册两种设备；按住键配合拖动、滚轮及中断释放通过 |
| 3. Web 扩展 | 现有 executor 增加插入和键鼠状态操作 | Chromium、Firefox、WebKit 分别验证；文档变更与焦点丢失不输入到错误位置 |
| 4. iOS 增量 | WDA 能力探测与文本/按键验证；Keyboard Extension PoC | iPhone 真机与 iPad 按实际能力分别记录；第三方键盘限制正确返回；PoC 通过后再承诺扩展通道 |
| 5. K2 HID 兼容 | USB AOA 支持、Host USB 通路、键鼠注册与恢复验证 | 实测通过才标为 K2 可用；失败不影响已经验证的 IME 通道，也不冒充 HID 完成 |

阶段之间可按优先级安排；这里没有宣称每台设备必须具备全部后端。若需要跨观察周期按住状态，必须完成第 7 节的持续占用后才开放该合同，不能用有界序列测试代替它。

最低验收场景：已有文本中间插入中文、只替换选区、emoji/多行、格式化/长度限制、组词未结束时提交、无输入连接、输入途中换焦点/页面、按住键配合鼠标、取消/断连释放、用户中途切换 IME 后的条件恢复。按平台另测 Flutter、WebView、WKWebView、浏览器 iframe 与富文本。

每个流程记录实际后端、设备/OS、原始结果、重试结果、最终页面结果。安装成功、设备注册成功、`commitText` 返回或浏览器 API 返回均只是阶段证据；不会单独作为产品验收。

## 11. 当前证据状态

- K2：已确认 shell 查询 UHID 被 SELinux 拒绝、打开失败；未测试 AOA、未安装 Bridge IME。
- OPPO：已读取 UHID 节点权限与 shell 分组；未创建虚拟键鼠，未执行 HID 输入验证。
- 云手机：曾读取 UHID 节点；后续连接不可见，未改变原有连接配置，未完成输入验证。
- iOS/iPadOS/Web：本轮仅官方文档与源码核对，未做新增输入流程的运行验证。
- 本轮交付为三份调研/方案文档，未新增产品命令、安装包或发布物。
