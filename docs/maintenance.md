# 部署与维护

[返回项目首页](../README.md)

两个平台都在隔离环境内运行 `codex-vmapi.service`，工作目录为 `/opt/codex-vmapi`。以下维护命令均在该环境内执行。

**Windows 11** 使用专属 WSL 2 发行版 `Codex-VMapi`，数据保存在 `%LOCALAPPDATA%\Codex-VMapi`。启动脚本会核对安装目录、发行版 ID 和 WSL 版本。请勿手动注销发行版，注销会删除其中的数据。启动后可在 PowerShell 进入该环境。

```powershell
wsl.exe --distribution Codex-VMapi --user root --cd /
```

**macOS** 使用独立 Lima 实例 `codex-vmapi`，数据保存在 `~/.codex-vmapi/lima`。启动后可在终端进入该环境。

```bash
export LIMA_HOME="$HOME/.codex-vmapi/lima"
export PATH="$HOME/.codex-vmapi/lima-2.2.0/bin:/opt/homebrew/bin:$PATH"
limactl shell --workdir=/ codex-vmapi
```

首次安装会下载并校验 Node.js、Codex CLI 和代理核心，使用 Docker 构建浏览器镜像。源码缺少 `web/dist` 时会自动编译前端。重复启动复用已安装的文件，修改下载目录不会覆盖服务。管理命令只操作带有独立安装标记的部署。

账号的设备资料由 Node.js 在本地生成，沿用 `vms/<账号 ID>/kvm/fingerprint/` 目录和原有只读挂载。升级后旧账号继续使用原值，旧的 `kin-computer` 可执行文件和 `KIN_COMPUTER_BIN` 设置不再生效。`system/etc/kin-computer` 是挂载用的数据文件。新账号使用虚拟设备信息，控制台中的设备资料与 Docker 实际资源配额分开管理。如已有资料损坏，请从该账号的备份恢复，程序不会自动覆盖。

重建前请停止账号容器并备份密钥库。**保留原数据** 会保留官方账号的浏览器目录、密钥库、登录信息和设备资料。**重建新特征** 会清空账号目录并生成新的设备资料，账号保持停止状态，等待重新登录。通过接口调用 `POST /api/panel/vms/:id/reset` 时，请明确传入 `{"mode":"keep"}` 或 `{"mode":"traits"}`，分别对应上述两种操作。省略或传错模式将返回 400。

备份时请停止写入，同时保护 `.runtime/`、`data/`、`vms/` 和 `src/config/routing.json`。账号主目录对应 `vms/<账号 ID>/cli-home/`。密钥库以加密文件形式保存，请分开保管主密码与备份。丢失数据库密钥可能导致已加密的数据无法恢复。

## 在线更新

**默认关闭**。本版不会回退到原版 vm2api 更新源。需要 Python 3.9+、Git 及由自己控制的私有更新仓库。仓库写入者可以更换网关代码，务必限制写权限。校验和可检查文件完整性，不能代替对发布者的信任。

1. 在运行网关的隔离环境中，将可信仓库地址写入 `/opt/codex-vmapi/.runtime/update-repo`，文件只放一行，例如 `ssh://git@git.example.org/me/codex-vmapi-releases.git`。支持 SSH、HTTPS 以及本地测试用的 `file://`。给服务账户配置只读凭据及 SSH 主机校验，勿在地址中嵌入密码。
2. 在管理员侧栏点击 **检查更新**，核对目标版本后点击 **确认安装**。也可在隔离环境中运行 `sudo python3 /opt/codex-vmapi/scripts/host/online-update.py --check`，核对返回的 `latest` 和 `revision`，再把 `--check` 换成 `--install <版本号> <Git对象ID>`。待机预览禁止安装。
3. 安装会重新核对版本与标签指向，检查依赖锁、许可证、文件路径和 SHA-256，备份后按文件替换。仅适用于后端依赖不变的升级。文件替换出错时尝试回滚，备份清单位于 `.runtime/file-update-backups/`。账号、数据库和路由配置保留，适配器变更会同步本机客户端校验记录。
4. 等在途请求结束后重启网关，刷新控制台核对运行版本。安装不会自动重启服务或账号容器。

### 准备更新包

修改 [VERSION](../VERSION) 为更高的三段数字版本并更新 [CHANGELOG.md](../CHANGELOG.md)，在干净的源码目录执行 `npm run release:pack`。输出目录 `release/` 必须不存在，已有包请先归档。把生成的 `release.json`、`release.tar` 放在私有更新仓库的根目录，按 `codex-vmapi-v主版本.次版本.修订号` 标记对应提交，例如 `codex-vmapi-v1.0.3`。更新器只识别该前缀的正式标签，拒绝降级。

## 本地预览

预览使用临时数据库，只监听本机回环地址。可以浏览控制台，推理和管理写入均已禁用。

准备 Node.js 22.16+、npm 和 pnpm 10，在本目录执行以下命令。

```bash
npm ci
pnpm -C web install --frozen-lockfile
npm run build:web
npm run preview
```

打开 [本地控制台](http://127.0.0.1:8790/console)，使用账号 `admin` 和终端显示的临时密码登录。按 Ctrl+C 退出。端口冲突时可用 `VMAPI_PREVIEW_PORT=8792 npm run preview`。

## 验证

在 Windows 11 中可直接运行以下启动器测试。它使用临时目录测试打包、二进制传输和实例归属，并模拟 WSL 管理命令，不启动或停止真实发行版。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test\deploy\windows.test.ps1
```

在 macOS 开发环境安装依赖后，可按模块运行测试。

```bash
# 账号隔离、浏览器和官方客户端适配
node --test test/unit/codex-account-container.test.mjs test/unit/docker-browser.test.mjs test/unit/codex-app-server-host.test.mjs

# 启动配置、在线更新与前端
npm run test:vmapi
npm run test:web

# 构建前端后验证临时预览与登录
npm run build:web
node --test test/e2e/preview.e2e.test.mjs
```
