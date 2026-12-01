# 终端界面验收基线

记录于 2026-11-29，使用目录重组前的实际应用、浏览器和模拟器作为验收基线。Fira Sans、JetBrains Mono 和多窗口图标随包提供。首次启动默认为亮色，系统主题跟随操作系统的亮暗变化。

## 当前黑白灰配色

按后续配色要求，亮色使用白底和浅灰面板，深色使用炭灰面板和浅色文字。连接由空心、点线、实心指示灯及状态文字区分。应用界面的默认前景、光标、选区和终端背景也采用中性色，终端程序的 ANSI 调色板继续生效。

基线 Web 构建已通过亮暗切换和可见控件颜色核对。预览文件为 `neutral-light.png` 和 `neutral-dark.png`。

## 基线页面验收

| 页面 | 核对依据 | 现场验收 |
| --- | --- | --- |
| Horizon 工作区 | macOS 的 76/248 像素侧栏、44 像素标题区、52 像素标签栏、12 像素边距与圆角。 | Chromium 用实际 daemon 验证亮色窄侧栏、展开态、分组、终端回显、分屏调宽和调高、拖动重排、等分及重置。重新加载后分屏尺寸从 daemon 恢复。macOS 包配置原生交通灯与拖动区域。 |
| Horizon 设置与配对 | 独立设置窗的 Server / Client 布局，Server 下 General、Remote、VPN、Devices 导航，配对浮层及设备名称。 | 主窗与托盘调用同一个创建入口。隔离 macOS 验证副本中，原生窗口数从 1 增至 2，重复打开复用同一 NSWindow，真实 Tauri 事件同步主窗主题，关闭设置后回到 1 窗口。全程保持 1 条 LAN 连接和 1 个 PTY 会话。配对通过独立真实 relay 协议测试。 |
| Horizon 连接二维码 | 侧栏 Connect mobile device。优先显示 Wormhole Session ID，缺失时编码 LAN WebSocket 地址。 | 在 Chromium 显示两种二维码和可复制字段。Apple Vision 从截图解码得到测试 LAN URL 和测试 Session ID。 |
| Voyager 桌面 | 1040 × 680 桌面视口中的连接环和开关、标签、网格、左右抽屉及欢迎页。 | Chromium 验证断线欢迎页、LAN 和 Wormhole 设置、分组抽屉、真实 LAN 终端、创建会话与网格。 |
| Voyager 手机 | 390 × 844 手机视口中的窄屏规则、单会话、左右抽屉、聚焦模式、快捷栏与 HHKB。 | Chromium 验证手机宽度、双会话标签、抽屉、聚焦模式、亮暗主题、五排键盘、拼音候选、系统 IME 和备用屏滚轮。模拟器复拍 Android 状态栏/手势区域和 iPhone 快捷栏。 |
| 图标与字体 | 复用工作区 JetBrains Mono 和多窗口图标。Fira Sans 离线随包。 | 开发服务器访问字体及 grid 图标均返回 HTTP 200，生产构建包含这些文件。 |

## 证据和产物

基线截图在当时的 Tauri target 中保存于 `release/installers/ui-verification/`。产物的程序版本和布局均对应基线工作区。

- `chromium/` 截图 使用实际生产前端和隔离 LAN daemon。Horizon 的本机设置、配对响应是 fixture，macOS 交通灯由窗口系统绘制。
- `native/` 截图 包含隔离 macOS 验证副本中的 Horizon WKWebView 工作区与独立设置窗，以及实际安装运行的移动模拟器截图。Android 检查终端、分组、设置和深色 HHKB/Fn，验证 LAN、中文输入及 VPN 服务同意、启动和停止。iPhone 17 验证 LAN 自动连接和系统亮暗主题，关闭 WKWebView 自动 inset 后快捷栏下由约 96pt 缩至系统应保留的 34pt。
- Horizon 与 Voyager 的 Apple Silicon DMG 是本地未签名验证包。
- Voyager Android arm64 debug APK 与 iOS 模拟器归档 用于模拟器验证。

## 验收范围

- 此环境未授予 macOS 全窗截图和输入注入权限。Horizon 原生图通过本应用的 WKWebView 截取内容，原生标题栏及交通灯不在图中。通过临时验证入口和渲染器主窗按钮 fixture 验证了设置窗行为，托盘和标题栏拖动仍待直接点击复核。
- Horizon 与 Voyager 共用的分屏已接入拖动与键盘尺寸编辑和桌面拖移，iPad 等触屏的长按重排仍需移植和验收。
- Voyager 的连接入口提供 Session ID 粘贴与 LAN 地址输入。
- iOS 真机键盘、剪贴板和 VPN 数据面仍待验收。
- 仍待复核部分细节控件和动画、电视遥控焦点、移动设备实际 VPN 数据面、Windows 和 Linux 的原生窗口，以及签名、公证和发布。
