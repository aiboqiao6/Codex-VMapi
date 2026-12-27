<p align="center"><img src="web/public/images/favicon_256.png" width="96" height="96" alt="Codex-VMapi"></p>
<h1 align="center">Codex-VMapi</h1>
<p align="center"><strong>面向个人使用的 Codex 隔离网关与管理控制台</strong></p>
<p align="center">
  <a href="#快速启动"><img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%2011-0078D4?style=flat-square&amp;labelColor=555555" alt="Platform: macOS | Windows 11"></a>
  <a href="#源码导览"><img src="https://img.shields.io/badge/Language-JS%20%2B%20TS%20%2B%20Go-00599C?style=flat-square&amp;labelColor=555555&amp;logo=javascript&amp;logoColor=white" alt="Language: JS + TS + Go"></a>
  <a href="web/package.json"><img src="https://img.shields.io/badge/Framework-React%2019-38C753?style=flat-square&amp;labelColor=555555&amp;logo=react&amp;logoColor=61DAFB" alt="Framework: React 19"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/Release-1.0.6-F5A623?style=flat-square&amp;labelColor=555555" alt="Release: 1.0.6"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/Community-LINUX%20DO-FBBF24?style=flat-square&amp;labelColor=555555" alt="友情链接 · LINUX DO 社区"></a>
</p>
<p align="center">
  <a href="#项目特点">项目特点</a> ·
  <a href="#账号调度与保护">调度与保护</a> ·
  <a href="#快速启动">快速启动</a> ·
  <a href="#接入第一个账号">账号接入</a> ·
  <a href="#添加账号通行密钥">Passkey</a> ·
  <a href="#在线更新">在线更新</a>
</p>

## 项目特点

| 功能 | 工作方式 | 使用体验 |
| :--- | :--- | :--- |
| **账号环境隔离** | 每个账号独占一个 Docker 容器和独立的 `HOME`、`CODEX_HOME`。网关在本地生成并保存主机名、machine-id、MAC 和设备 UUID。可按账号限制 CPU、内存和网络出口。 | 每个账号的设备资料、登录凭据和会话分别保存。重启容器会复用原有资料。 |
| **独立浏览器** | 在账号容器内运行 **Chrome 或 Firefox**，每个账号分别保存浏览器配置、Cookie 和站点数据。浏览器与该账号的 Codex 客户端使用同一代理出口。 | 从控制台直接打开对应账号的桌面。多个账号可以同时保持登录，无需切换本机浏览器配置。 |
| **官方推理** | 网关将请求交给账号容器内的官方 Codex CLI，通过 `codex app-server` 管理会话、流式输出和工具调用。模型推理由 OpenAI 服务端完成。 | 浏览器用于登录授权。授权完成后，即使关闭浏览器，也能继续使用该账号推理。 |
| **Passkey 管理器** | 容器内的 KeePassXC 通过 KeePassXC-Browser 扩展与独立浏览器连接。每个账号可以使用自己的加密密钥库（`.kdbx`）。 | 可在支持 Passkey 的网站为账号添加、保存和使用通行密钥。密钥库由你创建并解锁。 |
| 多账号调度 | 根据额度和并发状态分配请求，同一会话优先沿用原账号。 | 在一个接口下管理多个账号，保留多轮对话上下文。 |
| API 接入 | 仅支持 OpenAI / Codex 账号，默认使用 Responses 接口，支持 SSE 和 WebSocket 流式响应。可在路由设置中启用 Chat Completions 转换。 | 可直接接入兼容的编程工具和聊天客户端。 |
| 用量统计 | 总览汇总近一小时的请求、错误和 Token 用量，包含缓存读取与写入。 | 可在统计页按账号和模型查看用量变化。 |
| 在线更新 | 从配置的 Git 仓库检查版本，安装前校验文件并备份。 | 通过控制台更新网关，保留账号目录和数据库。 |

**隔离边界**  账号之间不共享浏览器配置、密钥库或 Codex 登录目录。各容器共享 Linux 内核和管理控制台，宿主机管理员仍能访问容器文件。

## 账号调度与保护

以下策略以[发布包默认配置](src/config/routing.json)为准。管理员可以按账号调整并发、工作时段和调度优先级。

### 账号调度

新请求先筛选授权有效、代理可用、支持目标模型且允许调度的账号，再结合空闲时长、代理负载、剩余额度和近期响应表现分配。多轮对话优先沿用原账号，原账号繁忙时可短暂等待，或在上下文能安全续接时切换到其他账号。

### 登录与额度保护

在 **设置 → 额度保护** 中调整下列参数。保存后用于后续调度，不中断进行中的请求。

- **登录保护**　新登录或重新登录后，账号默认暂停接收常规请求 **3 小时**。若此前授权失效，保护期结束后还需复测和人工评审。
- **额度保护**　默认在 5 小时额度用量达到 **70%** 时，系统记下重置时间，从重置时起暂停调度 **5 小时**。例如，本轮在 14:00 重置，保护期就是 14:00 至 19:00。当前窗口的调度上限另算，默认 5 小时为 **95%**、每周为 **100%**，有可用额外点数时可放宽周限额。
- **临近上限**　默认距 5 小时上限还有 **5 个百分点** 时，每次派发前重新读取额度，单账号并发降至 **1**。预留量设为 0 可关闭这项保护。额度缓存、后台同步间隔和额外点数有效期可单独调整。
- **429 限流**　账号默认至少冷却 **60 秒**。上游返回的重试时间或已耗尽窗口的重置时间更晚时，按更晚的时间恢复。
- **速刷模式**　开启后优先分配请求，并放宽工作时段、登录冷却和本地额度阈值。维护中、授权失效、已确认降智或仍受上游限流的账号仍会暂停调度。

### 上游模型超载处理

账号测试默认开启。上游明确报告过载（`serverOverloaded`）时，系统会暂停该账号的常规调度，运行默认的绘图测试，并将结果交给管理员评审。单次网络超时或限流不会直接判定为降智。

评审正常后解除质量限制。确认降智后，账号进入冷却，默认 **48 小时后复测**，复测结果仍需人工确认。测试本身遇到过载时，默认 **60 分钟后重试**。定时会话仅在降智冷却期间生效，可按账号调整或关闭。测试和定时会话都会消耗模型额度。

## 快速启动

下载源码包并完整解压，按平台双击启动文件。脚本自动下载系统镜像、安装依赖、构建账号镜像并生成密钥，无需预装 Docker、Node.js 或手写配置文件。首次启动需要联网，后续启动会复用原有环境和账号数据。

| 平台 | 启动方式 | 环境要求 |
| :--- | :--- | :--- |
| macOS（Apple 芯片或 Intel） | 双击 `start.command` | 需要支持 Apple 虚拟化。脚本自动准备 Lima 和独立虚拟机。 |
| Windows 11（x64 或 ARM64） | 双击 `start.cmd` | 需要开启硬件虚拟化。脚本创建专属 WSL 2 发行版，关闭 Windows 磁盘自动挂载和程序互操作。 |

Windows 首次安装 WSL 2 时需要管理员授权。安装完成后，按系统提示重启电脑，再次双击 `start.cmd`。已安装 WSL 的电脑请使用支持 systemd 的新版 WSL 2。专属发行版有独立文件系统，与其他 WSL 2 发行版共享内核。

看到控制台地址后，打开 [http://127.0.0.1:8791/console](http://127.0.0.1:8791/console)，使用 `admin` 和终端显示的初始密码登录。建议登录后立即修改密码。

| 常用操作 | macOS 终端 | Windows PowerShell |
| :--- | :--- | :--- |
| 启动或再次启动 | `bash start.sh` | `.\start.cmd start` |
| 查看运行状态 | `bash start.sh status` | `.\start.cmd status` |
| 查看日志，按 Ctrl+C 退出 | `bash start.sh logs` | `.\start.cmd logs` |
| 查看初始密码（不会重置密码） | `bash start.sh password` | `.\start.cmd password` |
| 停止服务、账号容器和专属实例 | `bash start.sh stop` | `.\start.cmd stop` |

## 接入第一个账号

启动后，需要自己的可用代理和具备 Codex 使用权限的账号。

1. 在 **代理池 → 添加代理** 中导入代理，确认可以连接。
2. 打开 **账号 → 创建容器**，选择 Chrome 或 Firefox，绑定代理并确认创建。
3. 进入该账号的 **浏览器** 页面，点击 **登录 Codex**，在弹出的独立窗口中完成官方授权。看到 **已保存新凭据** 后即可关闭浏览器。
4. 确认账号在线并允许调度，进入 **密钥 → 生成**。在客户端填写刚生成的 API Key，将 Base URL 设为 `http://127.0.0.1:8791/v1`，选择账号可用的模型即可开始对话。

可在控制台的 **设置** 页面调整[账号测试与复测策略](#上游模型超载处理)。

## 添加账号通行密钥

Passkey 用于登录网站。上一步生成的 API Key 用于客户端调用网关。两者分别管理。

1. 在目标账号的 **浏览器** 页面点击 **打开 Docker 窗口**。在窗口内切换到 **KeePassXC**，创建密钥库，设置独立的主密码，将 `.kdbx` 文件保存在该账号的主目录 `/home/kincli/` 中。
2. 保持密钥库解锁，点击浏览器工具栏里的 **KeePassXC-Browser** 扩展，选择连接，在 KeePassXC 中确认配对。如果 Firefox 未能在构建时下载扩展，首次打开时会通过账号代理向 Mozilla 扩展商店请求安装。确认扩展已连接后再继续。
3. 在同一浏览器登录目标网站，进入账号安全设置，选择 **添加通行密钥**。例如，支持该功能的 ChatGPT 账号可在 **设置 → 安全 → 通行密钥** 中添加。核对域名和账号后，在 KeePassXC 中确认保存。
4. 下次登录时，解锁对应账号的密钥库，选择使用通行密钥并确认。是否提供该选项取决于网站和账号设置。

**删除账号前请备份密钥库，并保留其他登录或恢复方式。** 主密码请另行保管。不要把密钥库、账号数据、代理配置或任何密钥提交到代码仓库。

## 在线更新

更新默认关闭。管理员配置可信的更新仓库后，可在控制台选择 **检查更新 → 确认安装**。等当前请求结束后，先停止再启动服务，使新版本生效。更新范围为网关和控制台，浏览器镜像与官方 CLI 单独维护。

[查看更新源配置、打包与开发验证步骤](docs/maintenance.md)

## 源码导览

| 模块 | 代码入口 |
| --- | --- |
| 环境隔离 | [容器挂载与权限](src/lib/vm/codex-account-container.mjs) · [代理与地区设置](src/lib/browser/proxy-environment.mjs) · [出站网络规则](src/lib/browser/browser-network.mjs) |
| 账号设备资料 | [本地生成](src/lib/identity/container-hardware.mjs) · [保存与复用](src/lib/identity/slot-computer.mjs) · [硬件配置管理](src/lib/vm/docker-hardware.mjs) |
| 独立浏览器 | [容器准备与校验](src/lib/browser/docker-browser.mjs) · [浏览器与登录进程](scripts/browser-environment.py) · [控制台窗口](web/src/features/vm/docker-browser-panel.tsx) |
| 官方推理 | [客户端发行包校验](src/lib/transport/codex-native-release.mjs) · [启动官方客户端](src/lib/transport/codex-app-server-rpc.mjs) · [会话与工具调用](src/lib/transport/codex-app-server-host.mjs) |
| Passkey 管理器 | [扩展与浏览器策略](scripts/host/standalone.py) · [KeePassXC 运行环境](deploy/standalone.Dockerfile) |
| 网关与管理 | [HTTP 与 WebSocket 入口](src/server.mjs) · [控制台前端](web/src) · [在线更新](scripts/host/online-update.py) |

## 来源与许可

Codex-VMapi 基于 [dofastted/vm2api](https://github.com/dofastted/vm2api) 的宿主机衍生代码独立维护，与上游及 OpenAI 无官方关联。macOS 和 Windows 11 独立版使用仓库内的设备资料生成器和 Codex 桥接器，无需下载上游的闭源组件。Codex CLI、Chrome、Firefox、KeePassXC 和代理核心等第三方软件仍按各自许可证提供。

Copyright (c) 2026 vm2api contributors。保留原版 [vm2api License](LICENSE) 和[前端 MIT 许可](web/LICENSE)。上游许可限制商业使用，完整条款以原许可英文文本为准。

**本项目不得用于搭建或运营中转站、对外分发、转售或其他盈利用途。请遵守所用服务的条款。**
