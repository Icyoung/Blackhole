# Blackhole 迁移到 Tauri 2

Horizon、Voyager 和 Voyager Web 从仓库根目录构建。两端共享代码位于 `packages/terminal/`，产品源码位于 `apps/horizon/` 和 `apps/voyager/`，共用构建入口位于 `apps/shell/`。

## 目标架构

桌面 Horizon 和 Voyager 各自产出独立的 Tauri 应用，沿用原产品名称、标识和数据。共用 Web 终端组件（xterm.js）、输入策略、协议编解码、会话管理和布局。Voyager Web 直接加载 Web 前端。协议层不依赖 Tauri，浏览器不能调用本机命令。Horizon daemon 管理 PTY、ConPTY、会话生命周期和历史。Wormhole 继续中继，现有 tunnel 实现继续负责 WireGuard。Tauri 命令或平台插件负责连接界面与原生能力。

## 实施顺序和验收

| 步骤 | 落地内容 | 完成证据 |
| --- | --- | --- |
| 1. 固定迁移基线 | 盘点两个应用的现有功能、入口、默认配置、协议、数据位置、平台权限和发布目标。识别未提交工作；在对应功能迁移时保留这些改动。核查 apps/ 草稿中的端口选择、权限、同步竞态和启动失败恢复。 | 能从每项现有功能追踪到新入口、测试或明确的待办。 |
| 2. 共用终端与协议 | 接通输入、原始输出、resize、会话增删改名、切换、分组、网格、历史与重连。保证快照与实时流交接时的顺序，支持 UTF-8 跨帧和高吞吐。恢复快捷键、剪贴板、字号、主题、焦点与移动端 HHKB、候选词和命令栏。 | 使用真实 daemon 的隔离会话验证输入回显、尺寸、历史、断线恢复；自动测试覆盖中文选词、滚轮、替代屏和协议边界。 |
| 3. Horizon 桌面和原生宿主 | 打包 daemon 与对应平台 helper，迁移启动、复用、退出、托盘、设置、配对审批、密钥读取和文件权限。macOS 接通 SMAppService、签名、LaunchDaemon 和 bookmark；Linux 保留 Unix PTY，Windows 保留 ConPTY。沿用既有 LAN 暴露设置和 VPN 启用策略。 | 从安装包启动，创建本地 shell；验证保存的设置、实际 helper 状态、旧会话处置与重复启动。分别记录已构建和已运行的平台。 |
| 4. Voyager 桌面与 Web | 迁移 LAN、Wormhole 配对与身份、控制连接、直连协商、隧道内 PTY、切换及回退；恢复设备管理、标签分组、设置与本地持久化。Web 使用其可用的传输方式。 | 使用配置的测试端点验证 LAN 和 WAN，覆盖首配、授权拒绝、重连、VPN 路径切换、会话切换和旧版本互通。 |
| 5. 手机和电视 | 迁移 iOS Network Extension、App Group、授权和配置，迁移 Android VpnService、前台服务和权限回调；保留 tunnel FFI。核查 macOS Voyager 实际 helper 路径。tvOS 的工具链与遥控器焦点支持另行验证。 | iOS/Android 启动并能输入中文，前后台切换后可恢复；真机记录 VPN 实际连通证据。tvOS 需要独立的构建入口和遥控器交互验收。 |
| 6. 默认入口和发布 | 按产品和平台切换开发命令、CI、应用标识、资源、签名、安装包、Web 镜像和升级流程。保留应用数据及可恢复的安装包。明确标注没有本机运行条件的项目。 | 从干净依赖构建，各入口产物可识别；本机可验证项目实际运行，通过的目标切换默认入口。发布生产版本沿用项目已有授权流程。 |

## 实现约束

- 验证复用的原生组件确实收到调用。把可执行文件复制进安装包只完成分发，还要打通授权、状态、启动、停止和错误回传。
- 沿用原来的配对、加密、密钥存储与访问控制。通过受限的 Tauri 命令暴露具体操作，前端只加载应用资源。保留用户数据，避免在日志和 URL 历史中记录令牌。
- 对已有真实会话做只读检查，输入和重连测试使用隔离的测试会话和数据目录。旧入口退役后继续验证 Tauri 发布流程。
- 执行记录写明改动、产物、验证命令、失败原因与仍缺的原生集成；有待办的平台继续标为迁移中。

## 迁移入口

从仓库根目录执行。桌面产物使用本机架构。macOS 可加 `-- --installer` 生成 DMG，两个产品的产物保存在 `apps/shell/src-tauri/target/release/installers/`。

```sh
npm ci
npm run horizon -- --installer
npm run voyager -- --installer
npm run build
npm run web
docker build -f apps/voyager/web/Dockerfile -t blackhole-voyager-validation .
```

Android 使用 SDK 36、NDK 28.2、Gradle 8.14 和 Rust 的 Android 目标。iOS 使用 Rust 的 iOS 目标、Xcode 和 XcodeGen。请从 `apps/shell/src-tauri/gen/apple/project.yml` 重新生成 Xcode 工程，以保留 VoyagerTunnel 目标。

```sh
npm run android
npm run ios
```

公开仓库的 GitHub Actions 在 PR 中构建两套前端，并运行 Rust、终端和本地传输测试。`internal/.github/workflows/tauri-validation.yml` 是手动触发的打包验收流程，选择待验收的 Blackhole 引用。它构建 Web 镜像，并生成 macOS、Linux、Windows、iOS 模拟器和 Android 调试候选产物。正式发布工作流使用同一个公开源码提交构建所有产物，并沿用现有下载文件名和签名配置。

## 原生入口与数据

| 能力 | 迁移位置与行为 |
| --- | --- |
| PTY、ConPTY、组与历史 | 由现有 Horizon daemon 管理。同一份会话目录、组和历史继续使用。Tauri 窗口直接使用 WebSocket。 |
| 终端输入、中文和滚轮 | 共享 xterm.js 使用平台 IME。HHKB 从现有字典生成候选词。备用屏可以上报应用请求的鼠标事件，未开启鼠标跟踪时滚轮不会向 shell 发箭头。 |
| LAN、Wormhole 与批准 | Horizon 继续读取 `~/.blackhole/horizon/settings.json`，并保留 LAN 暴露配置和默认值。配对批准、拒绝和设备移除走 daemon 的本机接口。批准绑定当前请求 ID。 |
| daemon 生命周期 | 从已验证的本机端口复用运行实例。应用退出时保留会话。应用启动过的实例可以从设置确认后重启，由 daemon 先保存历史。选用旧版或独立实例时，Tauri 不接管其退出。 |
| macOS 文件授权和托盘 | Horizon 保留原安全书签和书签 JSON。新目录由系统目录选择器授权，通过 daemon 的用户专用 Unix socket 启动终端。关闭主窗口会隐藏窗口，托盘和 Dock 可重新打开。 |
| Voyager 设置与设备身份 | 启动时读取当前存储的连接和外观设置。配对凭据按 Wormhole 来源保存，原生版使用应用数据目录，Web 版使用当前浏览器来源。 |
| macOS WireGuard | Horizon 使用原 LaunchDaemon/helper 路径和 SMAppService。Voyager 从包内启动现有 Swift VPN runtime 和原 helper。终端数据切换要求收到 WireGuard 隧道内的 Horizon 标识，控制连接保留用于回退。 |
| iOS 和 Android WireGuard | iOS 应用和嵌入的 VoyagerTunnel 使用现有标识、App Group、扩展和 Rust 静态库。Android 使用现有 VpnService、前台服务、JNI 和系统同意回调。 |
| 移动构建 | 当前提供 iOS 和 Android 入口。tvOS 待独立验收。 |

Android Tauri 包的 `versionCode` 沿用日期递增，必须高于旧 Android 包的 `20261012`。iOS App Store 脚本支持单独指定营销版本与构建编号。

新客户端在 `session_list.terminalStream` 声明版本 2 时使用原始字节回放。原协议的二进制头仍由版本、消息类型、会话 ID 长度和会话 ID 构成。类型 6 的内容包含大端 64 位绝对偏移。类型 7 包含 16 字节请求 ID、大端 64 位绝对偏移、重置标志和原始历史。客户端按偏移消除重叠并在缺口时重同步。旧版客户端继续使用类型 2 和 `session_sync` JSON。

## 验证

### 当前目录的验收命令

```sh
cargo test --locked --manifest-path apps/horizon/daemon/Cargo.toml --bin horizon-daemon
cargo test --locked --manifest-path services/wormhole/Cargo.toml
cargo build --locked --manifest-path apps/horizon/daemon/Cargo.toml --bin horizon-daemon
cargo build --locked --manifest-path services/wormhole/Cargo.toml
HORIZON_DAEMON_BINARY="$PWD/apps/horizon/daemon/target/debug/horizon-daemon" \
  WORMHOLE_BINARY="$PWD/services/wormhole/target/debug/wormhole" npm test
```

### 目录重组前的验证基线

以下记录对应目录搬迁前的应用与服务，用于比较行为。

- Horizon daemon 69 项、Wormhole 8 项 Rust 测试通过。真实 daemon/relay 的隔离测试覆盖 PTY 回显和尺寸、分组改名、128 KiB 连续输出、原始历史、重连、关闭会话、首配拒绝、批准和记住设备。
- Chromium 在构建后的 Voyager Web 中验证了实际 shell 回显、HHKB 拼音候选提交、IME 中文输入和备用屏滚轮。已从干净的 npm 依赖构建 Web 产物，本地 Nginx 镜像返回了同一份产物。
- Apple Silicon 的 Horizon 和 Voyager `.app` 和未签名 DMG 已生成。Horizon 从只读挂载的 DMG 双启动，两个窗口复用同一个隔离 daemon。Voyager 在隔离目录中建立 LAN 连接。Voyager 包内 Swift VPN bridge 已执行准备密钥和状态请求。
- iPhone 17 隔离模拟器启动 Voyager 并与测试 Horizon 建立 LAN WebSocket。未签名归档内有 `VoyagerTunnel.appex`。模拟器测试不证明真机签名、VPN 授权、隧道连通或中文输入。
- Android arm64 debug APK 已在独立 Android 36 模拟器安装、启动并实际连通本机测试 Horizon。最终 APK 包含 `libtunnel.so` 和 JNI 库，复验了原生 WireGuard 公钥生成及终端中文回显。使用合成对端通过系统 VPN 同意回调、前台服务启动、状态和停止测试。
- iOS 13 兼容性及 App Store 签名仍需验证。当前模拟器用 Xcode 26.2 运行，链接日志包含旧构建缓存的最低版本警告。
- Windows 已尝试 ConPTY 源码交叉编译。换用 clang-cl 后，构建在 ring 依赖处因缺少 Windows SDK/CRT 头文件中断。Linux 和 Windows 的安装及运行仍需平台验收。
- Horizon 连接二维码和桌面分屏编辑已接入。界面逐屏对照、运行截图、安装包和原生视觉欠项见 [界面验收](ui-verification.md)。触屏长按重排和电视遥控专用焦点交互仍待处理。
- 正式发布还需签名与公证、macOS 特权 helper 的授权和数据面验证、iOS/Android 真机 VPN 与前后台回归、电视遥控体验及旧版升级回归。现有用户会话和设置继续由 Tauri 读取。

### 当前工作区的复核

- 使用新目录运行 20 项 JavaScript 单测并构建 Horizon、Voyager 前端。静态 HTML 和 CSS 在目录重组的独立审查中与基线一致。
- 重新生成了 Horizon 和 Voyager 的 macOS `.app`。
- 修复后的 Apple 脚本生成 `packages/tunnel/target/BlackholeWG.xcframework`，包含 iOS、iOS 模拟器和双架构 macOS 的静态库与头文件。
- 4 项需要监听本地端口的 JavaScript 集成测试、Docker 镜像构建和完整安装包验收仍需在有对应运行环境的验证流程中执行。
