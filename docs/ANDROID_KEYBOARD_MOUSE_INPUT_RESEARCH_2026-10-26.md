# Android 完整键鼠输入调研

调研日期：2026-10-26（Asia/Shanghai）。状态：一手文档与源码核对、当前 Bridge 代码审计、三台已连接 Android 设备的只读探测；尚未实施 Bridge 键鼠后端，也未完成真机功能验收。scrcpy 源码核对时的 `master` 为 `a60891aea193d92e7e5c3942700eca63f9d19a5f`。

完整实施范围见 [跨平台输入能力扩展方案](CROSS_PLATFORM_INPUT_EXTENSION_PLAN_2026-10-26.md)，包含 Android Flutter/H5、iOS 与桌面 Web。

## 结论

**ADB 连接不会使键盘和鼠标二选一。可以通过同一连接，在 Android 上同时创建虚拟 HID 键盘和鼠标。** scrcpy 的官方控制文档直接给出 `--keyboard=uhid --mouse=uhid` 的组合；其实现按设备 ID 管理多个 `/dev/uhid` 文件描述符。这里 ADB 负责传输和启动设备端服务，HID 后端负责让 Android 识别输入设备。[scrcpy 控制文档](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/control.md)、[UhidManager 源码](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/server/src/main/java/com/genymobile/scrcpy/control/UhidManager.java)

因此，“输入不好用”应进一步定位为 Bridge 暴露的能力、所用输入后端、焦点/输入法、设备权限或目标 App 的行为。单凭 ADB 连接方式，不能判断完整键鼠无法实现。

## 当前 Bridge 实际实现

检查的是 `/Users/macbook/Documents/CompanyProject/ai-app-bridge` 的 `dev` 工作区，HEAD 为 `be5bd1b`；已有未提交改动，所以以下是本次读到的工作区状态，不是对已发布版本的声明。本轮仅新增调研与方案文档。

| 现有入口 | 本次代码确认 | 对问题的意义 |
| --- | --- | --- |
| `keyevent` | 接收单个 `keyCode`，执行 `adb shell input keyevent <code>`。公开合同没有独立 down/up、组合键、修饰键或按住时长字段。 | 一次按键动作不能表达“按住 Ctrl，同时拖动鼠标，再释放 Ctrl”这样的持久状态。 |
| `swipe` | 执行 `adb shell input swipe ...`。 | 是一次触摸滑动，不是完整鼠标按钮、移动和滚轮协议。 |
| `input-text` | Host 调用内嵌 SDK；Android SDK 选定 `EditText`，取得 `InputConnection`，全选后 `commitText(text, 1)`。 | 当前合同是替换文本，支持 Unicode；不等于逐键输入、输入法组词或系统级硬件键盘。此公开命令要求目标 App 接入 SDK。 |
| UIA executor 的 `setText` | 独立 executor 通过 `UiObject2.setText()` 并回读。 | 这也是文本操作，不能据此说公开 `input-text` 已支持任意无 SDK App，更不是 HID 后端。 |

代码依据：[Host input-text](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/device-provider.js:2684)、[Host swipe](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/device-provider.js:2735)、[Host keyevent](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/device-provider.js:2790)、[Android SDK 文本替换](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/ai-app-bridge-android/src/main/kotlin/io/github/mobileaidev/aiappbridge/android/AiAppBridge.kt:1780)、[UIA executor](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/executors/uia/src/main/java/io/github/mobileaidev/aiappbridge/executor/uia/UiaExecutor.java:63)。同时通过已安装 Bridge 的 `capabilities(input-text)` 与 `capabilities(keyevent)` 核对了公开合同。

在 Host `bin`、Android SDK、UIA runtime 与 executors 的生产源代码中检索 `uhid/uinput/keyDown/keyUp/SOURCE_MOUSE` 等，未发现通用 HID 键鼠实现。当前缺口在于尚未暴露完整的设备输入模型；本轮没有复现用户提到的具体失败，因此不能把这些缺口直接认定为某次输入失败的根因。

## 几种输入方式的区别

| 路线 | 实际含义 | 键鼠能力与主要边界 |
| --- | --- | --- |
| `adb shell input` | shell 命令构造并注入 Android 输入事件 | 适合点按、滑动、按键等离散动作。当前 AOSP 还支持 `keycombination`、`motionevent`、`scroll`，具体参数随版本变化；不是只能输入文字，也不会自动注册一套 HID 设备。 |
| 设备端常驻服务 + `UiAutomation` / `InputManager` | 直接提交 `KeyEvent` / `MotionEvent` | 可以设计独立 down/up、修饰键、鼠标按钮、悬停和滚轮等事件；保持会话状态与事件顺序。需要相应的 shell/instrumentation 权限，不能把隐藏 API 反射等同于绕过权限。 |
| **UHID 虚拟键盘 + 鼠标** | 设备端向 `/dev/uhid` 注册 HID 设备并发送报告 | 最接近普通外接键鼠，可同时存在；连接可为 USB ADB 或 TCP/IP ADB。需要内核、设备节点权限和 SELinux 均允许。 |
| AOA 2.0 HID | 电脑通过 USB 协议向 Android 注册 HID | 也可以同时提供键鼠；无需 ADB，但必须有相应 USB 通路及设备支持，不能直接用于只有 TCP ADB 的云手机。 |
| `uinput` | 在 Linux 输入子系统创建虚拟输入设备 | 也能实现键鼠，但需要 `/dev/uinput` 与对应内核/权限支持，不能假定普通 App 或所有 ROM 都可访问。 |
| IME / `InputConnection` / 控件赋值 / 粘贴 | 直接提交或替换文本 | 适合中文、emoji、长文本等“我要填入这段内容”；不会自然覆盖真实按键组合、按住状态或鼠标交互。 |

来源：[AOSP InputShellCommand](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/core/java/com/android/server/input/InputShellCommand.java)、[UiAutomation.injectInputEvent](https://developer.android.com/reference/android/app/UiAutomation#injectInputEvent(android.view.InputEvent,%20boolean))、[scrcpy 鼠标模式](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/mouse.md)、[Linux UHID](https://docs.kernel.org/hid/uhid.html)、[AOA 2.0](https://source.android.com/docs/core/interaction/accessories/aoa2)、[Linux uinput](https://docs.kernel.org/input/uinput.html)、[Android 输入法文本提交](https://developer.android.com/develop/ui/views/touch-and-input/creating-input-method)。

`app_process` 只是设备端运行 Java 服务的一种启动方式；是否拥有注入权限取决于进程身份与系统策略。它本身不是一种键盘协议。

## UHID 能否覆盖“全功能”

普通键鼠交互可以作为明确目标：键盘按下/释放、长按、多键与 Ctrl/Shift/Alt 等修饰键；鼠标移动、左/右/中键、侧键、按住拖动、纵向及横向滚轮。当前 scrcpy HID 键盘实现维护按键集合与修饰键状态；鼠标描述符包含五个按钮、相对 X/Y 及两方向滚动。[键盘报告实现](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/app/src/hid/hid_keyboard.c)、[鼠标报告实现](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/app/src/hid/hid_mouse.c)

但应把“全功能”拆成验收项：scrcpy 当前键盘报告最多同时表示六个普通按键，另有修饰键；这不是 ADB 的限制。厂商宏键、媒体键、特殊布局、无限多键、特定 App 快捷键与跨键鼠组合需要分别定义、实现和验证。收到物理键盘事件也不代表 App 一定执行某个快捷键；实际行为由系统、IME 与 App 共同决定。[键盘报告实现](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/app/src/hid/hid_keyboard.c)、[scrcpy 快捷键与应用行为说明](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/control.md)

**HID 鼠标不能直接替代全部触摸操作。** scrcpy 的 UHID 鼠标采用相对位移，光标由 Android 管理；AI 根据截图点击 `(x, y)`、多点触摸、手势等仍适合保留绝对触摸路线。鼠标按钮、悬停、滚轮与手指触摸也有不同事件语义，目标 App 支持情况需要实际检查。[scrcpy 鼠标文档](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/mouse.md)、[鼠标报告描述符](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/app/src/hid/hid_mouse.c)

## 中文、Unicode 与键盘布局

物理键盘发送的是按键状态，不是任意 Unicode 字符串。UHID 的意义是让 Android 正常处理硬件键盘和设备端 IME；例如发出拼音按键，再由 Android 输入法组词和选词。需要配置 Android 的物理键盘布局，不能假定电脑与手机布局一致，也不能把“支持 IME”理解成发送一个 HID 报告就能插入任意中文。[scrcpy 键盘文档](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/keyboard.md)、[Android 键盘设备](https://source.android.com/docs/core/interaction/input/keyboard-devices)

对于“把这段中文/emoji/多行文本准确放进输入框”，保留文本提交通道更合适。`InputConnection.commitText()` 面向文本与选区，和物理按键是不同抽象；`adb shell input text` 则通过虚拟键盘的 `KeyCharacterMap` 转为按键，并非通用 Unicode 文本提交接口。粘贴也是独立通道，受剪贴板、焦点和编辑器行为影响。[InputConnection.commitText](https://developer.android.com/reference/android/view/inputmethod/InputConnection#commitText(java.lang.CharSequence,%20int))、[AOSP sendText 实现](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/core/java/com/android/server/input/InputShellCommand.java)、[scrcpy 剪贴板控制](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/control.md)

建议 API 明确区分 `typeText/replaceText` 与 `keyDown/keyUp/keyChord`，让调用者选择“最终文本正确”还是“真实键盘交互过程正确”。此处为接口建议，尚未实现。

### 新增需求：中文输入能否通过虚拟键鼠改善

用户现状是通过中文软键盘点按，或直接替换输入框内容；希望判断设备级键鼠模拟能否缓解。结论：**可以改善真实输入法交互和编辑操作，但标准 HID 本身不提供任意中文字符串提交能力。** 设备级 HID 与中文文本提交应作为两项互补能力，不再混用概念。

| 诉求 | 虚拟键鼠的帮助 | 仍需解决的问题 |
| --- | --- | --- |
| 少点屏幕软键盘 | 可以发送拼音字母，交由手机端中文 IME 组词；输入法支持时，用空格、数字或方向键选择候选。 | 仍需确认输入法语言、硬件键盘布局、候选内容及选择结果，不能保证目标词总在第一项。 |
| 在已有文字中插入、移动光标、选择和删除 | 硬件键盘与鼠标可以提供正常编辑操作，具体取决于编辑器和输入法支持。 | 需要状态和选区控制；HID 不会自动修复现有 `input-text` 的整段替换合同。 |
| 一次准确提交指定中文、emoji 或多行文本 | HID 本身只传按键状态，不能直接携带任意 Unicode 文本。 | 需要独立的文本提交或粘贴通道；模拟拼音再选词不是任意字符串的确定性编码。 |
| 验证真实中文输入法流程 | HID 适合覆盖硬件键盘输入、组词、候选与提交过程。 | 直接提交最终文本不会覆盖原输入法组词逻辑，两者应分开验收。 |

Android 的输入法服务可以接收硬件键盘事件并处理候选选择，随后通过 `InputConnection` 向编辑器提交文字；这说明 HID 可以减少软键盘坐标点击，但手机输入法仍然参与汉字生成。[Android 输入法与硬件按键](https://developer.android.com/develop/ui/views/touch-and-input/creating-input-method#InterceptHardware)、[scrcpy 物理键盘模式](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/keyboard.md#physical-keyboard-simulation)

**当前整段替换是 Bridge 的明确实现行为，不是 Android 文本接口只能这样做。** 本次再次核对 SDK：`dispatchInputText()` 在提交前调用 `setSelection(0, text.length)`，然后调用 `commitText()`。Android 的 `commitText()` 在没有 composing 区间时，会在光标处插入，或只替换当前选区；若存在 composing 区间，会替换该组合区间。因此可以设计单独的“在当前光标/选区提交文字”操作，保留现有替换整框的命令语义，并显式处理正在组词的情况。[当前 SDK 行为](/Users/macbook/Documents/CompanyProject/ai-app-bridge/android/ai-app-bridge-android/src/main/kotlin/io/github/mobileaidev/aiappbridge/android/AiAppBridge.kt:1807)、[commitText 合同](https://developer.android.com/reference/android/view/inputmethod/InputConnection#commitText(java.lang.CharSequence,%20int))

建议将新增需求暂定为：**向明确选中的编辑器提交指定 Unicode 文本，在光标或选区处编辑，保留其余内容；分别提供整框替换与插入语义。** 已接入 SDK 的原生编辑器可以沿用其 `InputConnection` 路线设计新操作。无 SDK 的第三方 App 可调研安装并切换到专用 Bridge IME，由已激活的 IME 使用当前 `InputConnection` 提交文字；这不依赖 UHID，也不能称作硬件键盘模拟。IME 核心接口早于 Android 7 已存在，但设备是否允许启用、目标编辑器是否提供正常连接、自定义/安全键盘是否接受，仍须实测。专用 IME 会改变当前输入法路径，不能用它替代对原中文输入法的验收。[Android 输入法框架](https://developer.android.com/develop/ui/views/touch-and-input/creating-input-method)、[InputMethodService 当前连接](https://developer.android.com/reference/android/inputmethodservice/InputMethodService#getCurrentInputConnection())

粘贴可作为另一项显式文本操作，但依赖剪贴板和目标编辑器接受粘贴；仅发送 Ctrl+V 不会自动把电脑中的中文传到手机剪贴板。scrcpy 为此另行实现剪贴板同步。[scrcpy 粘贴机制](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/control.md#copy-paste)

本节是需求评估与接口建议：未新增命令、未安装或切换 IME、未在 K2 或其他设备验证中文输入流程。建议后续用“已有文字中间插入中文”“只替换选区”“组词未提交时插入”“emoji/多行文本”“真实拼音候选选择”等不同场景分别验收。

### Bridge 自身作为输入法提交文字

用户进一步明确希望“我们自己变成一个输入法，直接告诉系统输入了 XXX”。**这是 Android 正式提供的 IME 路线，可以作为独立的 Bridge 输入法模块实现。** 手机端需要一个安装并注册了 `InputMethodService` 的 APK，启用且选中为当前输入法；系统为当前编辑器建立输入连接后，Bridge IME 取得 `getCurrentInputConnection()` 并调用 `commitText(text, 1)`。Host 通过 Bridge 的设备通信传递最终文字即可，IME 无须实现拼音词库或让 agent 点击字母和候选。[输入法服务注册](https://developer.android.com/develop/ui/views/touch-and-input/creating-input-method)、[当前输入连接](https://developer.android.com/reference/android/inputmethodservice/InputMethodService#getCurrentInputConnection())

链路：`Host Bridge → 设备通信 → 已激活的 Bridge IME → 系统绑定的 InputConnection → 当前 App 编辑器`。这是一套输入法服务，不是设备级 HID，也不是从外部 App 任意取得其他 App 的输入连接。目标 App 只需支持正常的系统输入法协议，无须嵌入 Bridge SDK；此路线不要求访问 `/dev/uhid` 或取得 root。核心连接与文本提交 API 自 API 3 已存在，Android 7 在 API 层支持；K2 安装、启用、切换与具体编辑器输入仍需验证。[InputMethodService API](https://developer.android.com/reference/android/inputmethodservice/InputMethodService#getCurrentInputConnection())、[commitText API](https://developer.android.com/reference/android/view/inputmethod/InputConnection#commitText(java.lang.CharSequence,%20int))

建议最小能力包括：读取当前 IME/编辑会话状态、在当前光标或选区提交 Unicode 文本、明确的整框替换操作，以及按编辑器合同执行搜索/完成等 IME action。插入请求不主动全选；组成区间按明确合同处理。每次提交前检查当前 IME、有效输入连接与目标编辑器会话，避免焦点切换后输入到另一处；提交回执与页面实际结果分开记录。输入法切换需保存原状态并在会话结束时恢复，恢复时尊重用户期间的主动切换。

该方式适合“提交确定的中文结果”，不能代替原中文输入法的拼音组词测试，也不能保证所有不使用标准输入连接的自定义控件都接受。当前仓库尚无 `InputMethodService` / `BIND_INPUT_METHOD` 实现；本轮仅确认技术路线并补充需求，未新增 APK、启用输入法或修改产品代码。

## 权限、Android 版本与云手机

当前 AOSP 的 `adbd` 为 shell 添加 `AID_UHID` 补充组，`ueventd.rc` 将 `/dev/uhid` 设为 `0660 uhid uhid`，SELinux shell 策略也允许读写该节点。这构成 **无需 root 的 UHID 实现路径**；普通 App 自身通常不具备同等身份。不能据此保证每个厂商系统、旧 Android 或云手机镜像都可用。[adbd 身份与补充组](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/daemon/main.cpp)、[设备节点权限](https://android.googlesource.com/platform/system/core/+/refs/heads/main/rootdir/ueventd.rc)、[shell SELinux 策略](https://android.googlesource.com/platform/system/sepolicy/+/refs/heads/main/private/shell.te)

scrcpy 的项目最低 Android 版本不等于每种 UHID 功能的保证版本；其键盘/鼠标文档明确提示旧版本可能遇到权限问题。应按设备探测 `/dev/uhid` 存在性、可访问性、创建结果和输入行为，避免仅凭 Android 版本给出“必定可用”的结论。API 注入也可能受厂商安全开关影响。[scrcpy 前置条件](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/README.md)、[UHID 键盘限制](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/keyboard.md)

UHID 事件可以通过 TCP/IP 控制链路传递，因此从架构上适合远程 ADB 或云手机；前提是云端 Android 实例确实开放了所需内核设备及权限。只有 TCP ADB 时，AOA 不是可用替代通道，因为 AOA 直接依赖 USB 访问。[UHID 与 TCP/IP](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/keyboard.md)、[AOA/OTG](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/otg.md)

## 当前设备的只读探测

首轮均经 AI App Bridge `adb-exec` 执行，读取 `id`、系统版本属性、`ls -lZ /dev/uhid`、`getenforce` 以及 `input` 帮助。首轮没有打开或写入 UHID 节点，没有创建虚拟设备、注入按键或改变输入法。后续 K2 专项定位见下节。

| 设备 | 系统自报版本 / API | 观察到的 UHID 条件 | 本轮可下的结论 |
| --- | --- | --- | --- |
| OPPO PKR110 | 16 / 36 | shell UID 2000 的补充组包含 `3011(uhid)`；节点 `0660 uhid:uhid`，SELinux 标签 `uhid_device`；Enforcing | 具备候选基础，值得优先做 UHID 键鼠验证；尚未证明创建及输入成功。 |
| vcloud 云手机 | 17 / 37 | 初次探测同样观察到 shell 的 `uhid` 组、上述节点权限及标签；Enforcing | TCP 连接方式本身不是障碍；只确认初次探测条件，尚未证明该云镜像允许完整 UHID 操作。 |
| K2 MINI | 7.1.2 / 25 | shell 补充组没有 `uhid`；列出 `/dev/uhid` 返回 `Permission denied`；Enforcing | 后续已通过设备审计日志确认：SELinux 拒绝 shell 查询该节点属性，UHID 驱动和节点均存在；见下节。 |

OPPO 实际 `input help` 列出了 `keycombination`、`scroll`、`motionevent`、`draganddrop`，以及 `keyevent` 的 `--duration/--doubletap/--async/--delay`。K2 MINI 打印的旧版帮助仅有 `text/keyevent --longpress/tap/swipe/press/roll`。这直接证明系统命令能力随设备变化，也证明当前 Bridge 单键封装没有覆盖 OPPO 系统已提供的所有能力；帮助条目不等于对应业务流程已测试通过。

初次使用 `input --help` 时这些系统未接受该拼写；随后 OPPO 的 `input help` 成功。云手机后续帮助查询返回 `device not found`，本轮没有重连、断开或修改隧道，未取得该机帮助内容。上述云机版本仅是设备属性报告，不用于判断 Android 官方发布状态。

## K2 MINI 权限拒绝的专项定位

2026-10-26 用户进一步要求查明原因。**已确认首轮 `Permission denied` 的直接原因是设备 SELinux 策略拒绝 `shell` 对 `uhid_device` 的 `getattr` 操作。** 这一步只是查询节点属性，尚未到 HID 注册或按键注入。

最小复现通过 Bridge 连续执行两次，均为 exit code 1：

```javascript
run({command: "adb-exec", arguments: {
  serial: "<K2_SERIAL>", argv: ["shell", "ls", "-lZ", "/dev/uhid"], readOnly: true
}})
```

```text
ls: /dev/uhid: Permission denied
```

设备 `logcat` 和 `dmesg` 都记录到对应的拒绝；以下保留关键字段，省略 PID、时间与 inode：

```text
avc: denied { getattr } for comm="ls" path="/dev/uhid"
scontext=u:r:shell:s0 tcontext=u:object_r:uhid_device:s0
tclass=chr_file permissive=0
```

`scontext` 是发起查询的 ADB shell 安全域，`tcontext` 是 UHID 节点类型，`getattr` 是被拒绝的属性查询权限；`permissive=0` 与 `getenforce=Enforcing` 一致，说明拒绝实际生效。

| 排查假设 | 实际探测 | 结论 |
| --- | --- | --- |
| SELinux 拒绝 shell 查询 UHID | 精确匹配 `/dev/uhid` 的 `avc denied { getattr }` | **确认是本次查询失败的直接原因。** |
| 仅 `ls -Z` 的安全标签读取异常 | `ls -l /dev/uhid`、`stat /dev/uhid` 同样失败；`stat` 也有对应 `getattr` 拒绝日志 | 排除 `-Z` 参数造成的假象。 |
| 父目录 Unix 权限不允许遍历 | `/` 为 `1777`，`/dev` 为 `0755`；同身份可查询 `/dev/null` | 父目录 DAC 权限不是这次失败原因。 |
| UHID 驱动或节点不存在 | `/proc/misc` 包含 `239 uhid`，`/sys/devices/virtual/misc/uhid` 目录存在；拒绝日志含节点路径、inode 与 `uhid_device` 类型 | 排除“内核没有 UHID / 节点不存在”这一解释。 |

进一步只做了打开探测：在短命 shell 中执行 `exec 9</dev/uhid`，不读取、不写入，返回 `can't open /dev/uhid: Permission denied`，进程随即退出。它证明当前 shell 连只读打开也失败；没有观察到匹配此次打开的新增 AVC，不能单凭这个错误把打开失败精确归因于 SELinux 或 DAC 中的某一层。未创建任何 HID 设备。

补充事实：当前是 UID 2000、`u:r:shell:s0`，固件报告 `ro.build.type=user`、`ro.debuggable=0`、`ro.secure=1`。`/dev/uinput` 的属性查询也被拒绝，目标类型同为 `uhid_device`，因此换成 uinput 不能直接消除已观察到的权限问题。

### 与 Android 版本的关系

AOSP Android 7.1.2 的默认 `ueventd.rc` 把 `/dev/uhid` 和 `/dev/uinput` 设置为 `0660 system:net_bt_stack`；该版 adbd 给 shell 的补充组不包含 `net_bt_stack`。其 `bluetooth.te` 明确授权 Bluetooth 域访问 `uhid_device`，而 `shell.te` 没有现代 Android 的直接 UHID 授权；两个节点在该版 `file_contexts` 中都标为 `uhid_device`。这些是一手源码中的旧版设计背景，与 K2 实测限制相符，但不用于替代 K2 厂商最终配置的证据。[Android 7.1.2 节点权限](https://github.com/aosp-mirror/platform_system_core/blob/android-7.1.2_r39/rootdir/ueventd.rc#L43)、[同版本 adbd 补充组](https://github.com/aosp-mirror/platform_system_core/blob/android-7.1.2_r39/adb/daemon/main.cpp#L113)、[Bluetooth 策略](https://android.googlesource.com/platform/system/sepolicy/+/refs/tags/android-7.1.2_r39/bluetooth.te)、[shell 策略](https://android.googlesource.com/platform/system/sepolicy/+/refs/tags/android-7.1.2_r39/shell.te)、[节点类型](https://android.googlesource.com/platform/system/sepolicy/+/refs/tags/android-7.1.2_r39/file_contexts)

现代 AOSP 则有明确的 shell UHID 读写授权，并配合前文的 `uhid` 补充组和节点权限设计。这解释了为什么 OPPO 上能查到节点，而 K2 的旧系统策略会拦住查询；不能将此差异概括成所有 Android 7 设备都没有 UHID。[现代 shell 策略](https://android.googlesource.com/platform/system/sepolicy/+/refs/heads/main/private/shell.te)

K2 的 `/ueventd.rc` 虽可查看文件属性，实际读取仍被拒绝；`/dev/uhid` 的 Unix mode、owner、group 也因属性查询受阻而未取得。**已确认 SELinux 这层阻断，但尚未确认 K2 节点的实际 DAC 设置及其是否构成第二层阻断。** 因此不能承诺单改组、单改文件权限或只取得 UID 0 就能解决全部限制。

### 对实现路线的影响

这属于设备系统权限与固件策略问题，增加普通 App 权限或修改 Bridge 的参数封装不能直接授权当前 shell 访问 UHID。若必须在这台设备使用 UHID，应由具备授权的系统服务或厂商固件提供能力，并同时满足 SELinux 与 DAC 条件。保持“系统识别一套 HID 键鼠设备”的目标时，可另行验证 USB AOA；系统事件注入只能作为单独的自动化能力增强，不能据此声称已实现设备级虚拟键鼠。本次任务仅诊断原因，没有修改系统策略、节点权限、调试配置或固件，没有开展键鼠功能验收，也没有应用修复。

### Android 7 的兼容路线澄清

**用户所说的“模拟键鼠”要求 Android 识别一套虚拟键鼠设备。事件注入不能替代这一要求。** 先前把 scrcpy 默认模式列作该目标的 Android 7 兼容方案，混淆了“发送键鼠事件”和“注册 HID 设备”，此处纠正。scrcpy 支持 Android 5.0 起的默认事件注入，并不能证明 K2 已有免 root 的 HID 设备模拟方案。这里的 `--keyboard=sdk/--mouse=sdk` 指 Android 系统 API，和本项目的内嵌 App SDK 不是同一个概念。[scrcpy 前置条件](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/README.md#prerequisites)、[键盘后端](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/keyboard.md#sdk-keyboard)、[鼠标后端](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/doc/mouse.md#sdk-mouse)

| 路线 | 是否注册 HID 键鼠设备 | K2 上的验证边界 |
| --- | --- | --- |
| 系统事件注入 | 否。通过设备端服务提交 `KeyEvent` / `MotionEvent`，与 `adb shell input` 属于同一类输入机制。 | 可增强当前按键、鼠标事件接口，但不能作为“系统识别虚拟键鼠”的已满足方案。 |
| USB AOA 2.0 HID | 是。通过 USB 向 Android 注册一个或多个 HID，不依赖当前 shell 的 UHID 权限。 | 必须探测 K2 的 AOAv2 协议支持与 USB 通路；不能用于仅 TCP ADB 的连接。 |
| UHID | 是。在设备内核输入栈注册虚拟键盘和鼠标。 | 当前 K2 shell 权限探测失败，需系统侧授权；不作为当前已可用后端。 |

Android 7.1.2 的 `input` 命令本身调用 `InputManager.injectInputEvent()`。scrcpy 默认模式通过常驻服务提供更细的键盘 action/repeat/metaState、鼠标按钮按下/释放与滚轮控制，避免被 CLI 现有参数范围限制，但仍属于事件注入，不会因此注册一套新 HID 设备。这只能证明事件控制的增强路径存在。[Android 7 input 源码](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-7.1.2_r39/cmds/input/src/com/android/commands/input/Input.java#L231)、[scrcpy 事件注入源码](https://github.com/Genymobile/scrcpy/blob/a60891aea193d92e7e5c3942700eca63f9d19a5f/server/src/main/java/com/genymobile/scrcpy/control/Controller.java)

对于设备级模拟，当前结论是：K2 的普通 shell UHID 路径受限，AOA 是否可用尚未探测；“仅通过 ADB、不改变设备现有权限”的约束下，本轮尚未找到并验证可行的 HID 设备模拟方案。这个结论限定于当前设备和已调查路线，不表示所有 Android 7 都不支持 HID。AOA 官方规范要求通过协议查询确认设备是否支持 v2。[AOA 支持探测](https://source.android.com/docs/core/interaction/accessories/aoa2#detect-aoav2-support)

## 对 Bridge 的建议

以下为基于上述机制的工程建议，不是已实现能力或已完成测试结论。

1. 保留现有控件定位、绝对坐标触摸和文本通道；增加持久化输入会话，分开表达键盘状态、鼠标状态、触摸与文本。
2. 对设备级模拟优先验证 UHID 键盘与鼠标并存；不支持时明确返回能力缺失。API 事件注入是独立能力，不可当成已满足 HID 设备模拟的替代实现。后端选择应在动作前完成，不做隐式降级；回执未知时先核对状态，避免换后端重复执行。
3. 让会话显式管理已按下的键和鼠标按钮、事件顺序、设备/显示器身份；断连、取消和结束时释放按键及销毁虚拟设备，避免按键卡住。
4. 不把“设备创建成功”当作输入成功。分别记录设备创建、事件提交以及页面实际结果，保留输入法/布局与后端信息。
5. 将精确坐标点选继续路由到绝对触摸；将真实键鼠过程、快捷键、拖拽、滚轮等路由到相应键鼠后端。

可复用现有通过 `app_process` 启动设备端 runtime 的部署方式，增加独立的输入模块；UHID 本身不要求另占一个 `UiAutomation` 连接。键盘和鼠标应由同一会话持有。当前 Script 对普通 Android mutation 逐次取得和释放占用，因此仅放在同一个 Script 内还不足以保护跨调用按住状态；需新增持续会话占用，或先用一次占用内完成的有界动作序列。设备仲裁不意味着一台设备只能有一种输入设备。连接断开后 Host 未必能送达释放事件，因此还需要设备端会话超时清理或进程退出时关闭 UHID 描述符，而不能只依赖 Host 的 `finally`。以上均为待设计与验证事项。[现有 runtime 启动](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/uia-runtime-port.js:157)、[逐次准入](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/execution-admission.js:8)、[现有设备仲裁](/Users/macbook/Documents/CompanyProject/ai-app-bridge/desktop/ai-app-bridge-cli/bin/shared-kernel/device-mutation-lease.js:55)、[Linux UHID 生命周期](https://docs.kernel.org/hid/uhid.html)

## 最小验证范围

需要在同一设备、同一页面对比当前输入与候选后端，先记录可复现的失败场景，再验证对应改进。建议覆盖：

- 同一会话同时注册键盘与鼠标，分别验证输入，并验证按键按住期间拖动鼠标。
- Enter/Tab/方向键、独立 down/up、长按、Ctrl+A/C/V、Shift+方向键选区、连续操作及中断后的释放。
- 左/右/中键、侧键、悬停、纵横滚轮、拖拽；区分鼠标事件与触摸手势。
- 中文 IME 组词选词、物理键盘布局、emoji 与多行文本提交；原生输入框、WebView 和自定义编辑器分别观察。
- USB 与 TCP ADB、旋转与焦点改变、断连恢复；适用时检查多显示器事件归属。
- 云手机检查 UHID 节点、权限、实际创建和输入结果；不要把本地设备结果推广到云端。

本轮调研未执行上述验收。源码和官方工具证明路线存在，具体设备与 Bridge 集成仍需验证。
