# iOS 输入能力增量调研

日期：2026-10-26。范围：Apple 官方文档、当前仓库 iOS/Flutter/WDA 源码及上游实现。状态：调研完成；未操作设备、未安装键盘扩展、未改产品代码，也未完成真机验证。

总体接入、阶段与验收范围见 [跨平台输入能力扩展方案](CROSS_PLATFORM_INPUT_EXTENSION_PLAN_2026-10-26.md)。

## 可用于总方案的结论

**iOS 可以扩展输入能力，但不应直接承诺与 Android UHID 对等的“虚拟全功能键鼠”。** 应分别提供文本提交、测试框架按键/手势和真实 HID 设备能力；它们不是同一层接口。现有 WDA 已是可复用的独立测试执行器，新增能力优先放进现有 provider、managed action 与回执流程，无需另起总架构。

| 路线 | 能实际承诺的机制 | 本轮边界 |
| --- | --- | --- |
| 真机设备级虚拟 HID | 本轮没有找到适用于普通 iOS App 的公开、通用 Android UHID 等价接口；Apple 的 `HIDVirtualDevice` 可用性仅列 macOS 15+ | 不能把 Mac 上创建虚拟键盘、iPhone 支持外接鼠标或 XCTest 合成事件，合并成“通过现有连接把电脑注册为 iOS 虚拟键鼠”的保证 |
| XCUITest / WDA | 对目标 App 进行文本、触摸、设备按键等自动化；无需把 Bridge SDK 嵌进目标 App | 需要可运行的签名测试 Runner 和设备测试环境；能力随设备、OS、Xcode 和具体 API 变化。当前 Bridge 没有暴露通用鼠标和任意独立 keyDown/keyUp |
| 自定义 Keyboard Extension | 活动键盘通过 `textDocumentProxy.insertText()` 向当前文本编辑对象提交字符串 | 需安装、启用并选中；不能覆盖所有输入框，也不提供鼠标或通用物理按键状态 |
| Simulator | 可使用 Mac 键盘，并把鼠标操作映射为模拟器交互；也可测试键盘扩展 | 属于独立运行环境；不能把 Simulator 的可用路径当成真机已支持 |

来源：[Apple HIDVirtualDevice](https://developer.apple.com/documentation/corehid/hidvirtualdevice)、[Apple XCUIElement](https://developer.apple.com/documentation/xcuiautomation/xcuielement)、[创建自定义键盘](https://developer.apple.com/documentation/uikit/creating-a-custom-keyboard)、[Simulator 键盘与手势](https://developer.apple.com/library/archive/documentation/IDEs/Conceptual/iOS_Simulator_Guide/InteractingwithiOSandwatchOS/InteractingwithiOSandwatchOS.html)。Simulator 链接为 Apple 归档说明，此处只引用模拟器与真机是不同输入环境这一机制，不据其旧菜单名或旧硬件限制判断当前版本。

iPhone 确实可使用连接的 USB/Bluetooth 指针设备，通常通过 AssistiveTouch 配置；这是外设接入事实，不证明已有调试连接提供虚拟外设注册能力。[Apple 指针设备说明](https://support.apple.com/111775)

## 当前仓库已经具备什么

- `ios-input` 解析目标元素后调用受管理 WDA `input`；`ios-input-native-text` 使用绑定后的原生元素并带清空语义。[ios-provider.js:699](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/ios-provider.js:699)、[ios-provider.js:720](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/ios-provider.js:720)
- WDA 先核对前台 App、session、元素和键盘焦点，再用 `XCPointerEventPath.initForTextInput` / `typeText` 合成文本。支持的编辑元素类型包括 TextField、SecureTextField、TextView、SearchField；鼠标形状的动作构建器实际固定为 `pointerType: touch`。[AABWDAManagedRoutes.h:119](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/runtime/ios-wda/AABWDAManagedRoutes.h:119)、[AABWDAManagedRoutes.h:127](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/runtime/ios-wda/AABWDAManagedRoutes.h:127)、[AABWDAManagedRoutes.h:168](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/runtime/ios-wda/AABWDAManagedRoutes.h:168)
- 清空已经使用 XCTest daemon 的单个 keyboard-clear HID usage 事件，并检查清空结果。这只能证明现有清空实现使用了该测试事件，不能推出已注册完整 HID 键盘。[AABWDAManagedRoutes.h:141](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/runtime/ios-wda/AABWDAManagedRoutes.h:141)
- 固定上游为 WDA 14.1.1。其 W3C actions 实现拒绝非 touch pointer；keyDown/keyUp 组被汇总为字符串，再交给 `typeText`，不能当作独立物理按键持有状态。上游也存在 `performIoHidEvent(page, usage, duration)` 和条件支持的 `typeKey`，但当前 Bridge 的受控路由没有把它们作为通用能力开放。[固定版本](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/ios-wda-project.js:8)、[上游文本合成](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/node_modules/appium-webdriveragent/WebDriverAgentLib/Utilities/FBW3CActionsSynthesizer.m:431)、[上游 touch 限制](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/node_modules/appium-webdriveragent/WebDriverAgentLib/Utilities/FBW3CActionsSynthesizer.m:758)、[上游 HID 事件](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/node_modules/appium-webdriveragent/WebDriverAgentLib/Commands/FBCustomCommands.m:302)、[上游 typeKey 检查](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/node_modules/appium-webdriveragent/WebDriverAgentLib/Commands/FBCustomCommands.m:574)、[Bridge 路由准入](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/runtime/ios-wda/AABWDAIntegration.h:33)
- iOS SDK 的旧通用 `/v1/action/input-text` 路径明确返回 unsupported 并要求走 WDA；已有 Flutter 输入直接更新绑定编辑器的 `TextEditingValue`，H5 输入设置 DOM 值并发送 `input/change`。这两条专用能力应保留，不应改称 HID 输入。[iOS SDK](/Users/macbook/Documents/CompanyProject/ai-app-bridge/ios/ai-app-bridge-ios/Sources/AiAppBridgeIOS/AiAppBridge.swift:419)、[Flutter 输入](/Users/macbook/Documents/CompanyProject/ai-app-bridge/flutter/ai_app_bridge_flutter/lib/src/execution_targets.dart:392)、[H5 输入](/Users/macbook/Documents/CompanyProject/ai-app-bridge/ios/ai-app-bridge-ios/Sources/AiAppBridgeIOS/IOSH5Bridge.swift:271)

Apple 官方 `typeText()` 要求元素或后代拥有键盘焦点，并会丢弃当前修饰键上下文以按文本解释输入；组合键应使用相应 `typeKey` API。Apple 的 XCUIElement 概览将键鼠测试交互明确放在 macOS 与 iPadOS 15+ 范围，iPhone 不能据此统一承诺鼠标能力；当前固定 WDA 对 `typeKey` 的运行时提示又要求 Xcode 15 / iPadOS 17，需要按实际 API 探测，不能仅靠概览版本推导。[Apple typeText](https://developer.apple.com/documentation/xcuiautomation/xcuielement/typetext(_:))、[Apple typeKey](https://developer.apple.com/documentation/xcuiautomation/xcuielement/typekey(_:modifierflags:)-9ubn)、[Apple XCUIElement](https://developer.apple.com/documentation/xcuiautomation/xcuielement)

## 自定义键盘适合做什么

键盘扩展可由单独的 containing app 分发，不必修改每个目标 App。用户在设置中启用，并在输入时选中它后，系统可在允许第三方键盘的其他 App 中加载该扩展。扩展通过文本代理提交中文、emoji、多行等字符串；它是“向当前编辑器提交文本”的通道，不是物理键盘扫描码通道。[Apple 创建流程](https://developer.apple.com/documentation/uikit/creating-a-custom-keyboard)、[UIInputViewController](https://developer.apple.com/documentation/uikit/uiinputviewcontroller)

应保留以下明确限制：

1. **必须启用并选中。** 安装 containing app 不等于该键盘已经活动；焦点必须位于可编辑文本对象。
2. **secure text 与 phone pad 限制。** 安全文本输入、`UIKeyboardTypePhonePad` 和 `UIKeyboardTypeNamePhonePad` 会切回系统键盘；普通数字键盘不应一概归为此限制。
3. **目标 App 可整体拒绝第三方键盘。** `application(_:shouldAllowExtensionPointIdentifier:)` 可禁用 keyboard extension。
4. **作用范围是当前文本代理。** 不能任意定位别的 App 元素、代替鼠标或控制所有系统按键；文本提交后目标 App 的校验、格式化与长度限制仍可能改变最终值，因此“提交了指定 Unicode 字符串”不等于“编辑器最终内容已完全一致”。

来源：[Apple 自定义键盘限制](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/CustomKeyboard.html)、[当前虚拟键盘指南](https://developer.apple.com/design/human-interface-guidelines/virtual-keyboards)、[App 拒绝扩展的 API](https://developer.apple.com/documentation/uikit/uiapplicationdelegate/application(_:shouldallowextensionpointidentifier:))。前两项归档细节与当前指南关于 secure/phone fields 的限制一致；没有用旧文档的沙箱规则覆盖新版规则。

## Full Access 与桌面 Host 通信

需区分三个实体：电脑端 Bridge Host、安装键盘扩展的 containing app、当前被输入的目标 App。它们不是同一个“宿主”。扩展只有系统提供的文本代理，不能凭键盘身份取得任意目标 App 的容器或 Bridge SDK。

Apple 当前文档说明：未获得 Full Access 时，键盘没有网络访问、不能写 containing app 的共享容器，但允许只读访问其共享容器。直接通过网络接收电脑命令或双向写共享容器，需要声明 `RequestsOpenAccess` 并由用户在设置中打开 Allow Full Access；可通过 `hasFullAccess` 判断。**不能写成“所有共享读取都需要 Full Access”。** containing app 写命令、扩展只读的 mailbox 可以作为减少权限的研究方向，但命令唤醒、生命周期、目标焦点、去重与回执通路仍需单独验证。[Apple 当前 Open Access 文档](https://developer.apple.com/documentation/uikit/configuring-open-access-for-a-custom-keyboard)

`insertText()` 本身不要求 Full Access；该权限服务于额外通信/共享能力。扩展由系统按键盘使用场景管理，不能直接当作永远存活的后台输入服务。具体调度应在 PoC 中验证，尤其是隐藏键盘、切 App、进程回收和断连后重试。[Apple 创建与调试键盘](https://developer.apple.com/documentation/uikit/creating-a-custom-keyboard)、[Apple 扩展生命周期](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/ExtensionOverview.html)

通信 PoC 应复用已授权设备会话，仅传递当前任务需要的输入，不自动采集用户其他键入内容或周边文本；敏感正文不进入常规日志与回执，命令须有到期和去重机制。这是针对键盘扩展新增通路的设计要求，并非当前已实现能力。

## Flutter 与 WKWebView 何时能共用

**机制上可共用系统文本通道，兼容性需要逐控件验证。** Flutter 的常规文本编辑经 iOS `FlutterTextInputView` / `UITextInput` 及 `insertText:` 接入系统；WKWebView 的内容视图也实现 UITextInput 并将 `insertText:` 交给网页编辑器。因此只要普通编辑器实际获取系统键盘焦点、允许第三方键盘且未触发安全/phone-pad 限制，键盘扩展可以作为与 UI 框架无关的输入来源，无需每个目标 App 都接 Bridge SDK。这是源码支持的可行性判断，本轮未验证具体 App。[Flutter 官方 iOS 输入实现](https://github.com/flutter/flutter/blob/master/engine/src/flutter/shell/platform/darwin/ios/framework/Source/FlutterTextInputPlugin.mm)、[WebKit 官方输入实现](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/ios/WKContentViewInteraction.mm)

不能推广到自绘 Canvas 编辑器、自带键盘、禁用系统输入连接、只读字段或密码字段。Flutter 的 secure 配置、WebKit 的 password 类型会映射到 iOS secure text traits；自定义格式化器、JavaScript 校验和焦点切换也必须纳入结果检查。现有 Flutter/H5 专用 Bridge 能力仍有精准定位和可验证结果的价值。

## 最小增量接入建议

**第一步复用现有 WDA provider 与执行回执，只增加已经过能力探测的输入操作和明确语义。** 保留 `ios-input`、Flutter/H5 的现有路径；针对真实失败案例补“确定文本提交”与“按键动作”的区分、焦点验证、最终内容核对。确有需求的单键/设备键可以逐项接入 WDA 现有事件机制，iPad 的组合键和鼠标交互按设备/API 能力开放。不要把上游所有动作无条件透传，也不要为新增输入重建 Intent/Script 或目标绑定体系。

自定义 Keyboard Extension 作为**可选 Unicode 文本 PoC**：验证安装启用/切换、桌面通信、焦点绑定、中文/emoji/多行、Flutter 与 WKWebView 普通字段，以及被系统替换/被 App 禁用时的返回结果。它不能成为全 iOS 文本输入唯一后端。

真正设备级 HID 模拟、全 iPhone 鼠标语义、任意键盘长按及独立 down/up 跨调用状态保持，均列为可选研究，暂不列为本轮可承诺功能。Simulator 单独报告能力和验证结果。以上均为增量设计建议，尚未实现或验收。
