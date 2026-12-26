#!/bin/bash
# Guest-only bootstrap for the desktop launchers. Only the first install consumes a source archive.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export DEBIAN_FRONTEND=noninteractive DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_DEFAULT_PLATFORM NODE_OPTIONS
root=/opt/codex-vmapi
unit=codex-vmapi.service
service=/etc/systemd/system/$unit
action=$1
show=$2
fail() { echo "$*" >&2; exit 1; }
case "${3:-}" in
  lima) [[ -d /run/lima-guestagent || -e /usr/local/bin/lima-guestagent || -d /mnt/lima-cidata ]] || fail "未检测到 Lima" ;;
  wsl) [[ "${WSL_DISTRO_NAME:-}" = Codex-VMapi ]] || fail "请使用 Codex-VMapi 专属发行版" ;;
  *) fail "请使用 macOS 或 Windows 启动脚本" ;;
esac
[[ $EUID = 0 && -d /run/systemd/system && -r /etc/os-release ]] || fail "隔离环境需要 systemd 和管理员权限"
. /etc/os-release
[[ "$ID:$VERSION_ID" = ubuntu:24.04 ]] || fail "隔离环境需要 Ubuntu 24.04"
[[ ! -L "$root" && ! -L "$service" ]] || fail "拒绝覆盖符号链接"
exec 9>/run/codex-vmapi.lock
flock -n 9 || fail "另一个管理命令正在运行"
umask 022

download() {
  # Downloads are large. A failed image build should not force a second download.
  local cache=/var/cache/codex-vmapi
  install -d -m 700 "$cache"
  if [[ -f "$cache/$3" ]] && echo "$3  $cache/$3" | sha256sum -c --status; then
    cp "$cache/$3" "$2"
    echo "$2 校验通过，使用缓存"
    return
  fi
  curl --proto '=https' --fail --location --silent --show-error --retry 3 --connect-timeout 30 "$1" -o "$2"
  echo "$3  $2" | sha256sum -c -
  cp "$2" "$cache/$3"
}

install_gateway() {
  [[ ! -e "$service" && "$(systemctl show -p LoadState --value "$unit")" = not-found ]] ||
    fail "发现同名系统服务，已停止安装"
  local cpu node_sha codex_sha arch image firefox chrome tag
  local version sha computer_sha=a64970838469da0e3b86831212e8f6b0806e3433a65dd062f6556252403c2bb9
  local deps=(python3 ca-certificates curl git iptables iproute2 xz-utils tzdata zstd openssh-client openssl)
  case "$(uname -m)" in
    aarch64)
      cpu=arm64
      node_sha=0294e8b915ab75f92c7513d2fcb830ae06e10684e6c603e99a87dbf8835389c1
      codex_sha=5fda5aafa3b0f43462508a58bd711dc4c0847d7918d898ef2f976fce2022715a
      deps+=(libc6-amd64-cross qemu-user) ;;
    x86_64)
      cpu=x64
      node_sha=9749e988f437343b7fa832c69ded82a312e41a03116d766797ac14f6f9eee578
      codex_sha=574e1162676303e8df246a8a7a781788a2bbfe878d832333478a52af7c775fda ;;
    *) fail "仅支持 x86_64 和 ARM64" ;;
  esac
  mkdir -p /opt
  stage=$(mktemp -d /opt/.codex-vmapi.XXXXXXXX)
  trap 'if [[ -n "${stage:-}" ]]; then echo "安装未完成，临时文件保留在 $stage" >&2; fi' EXIT
  cd "$stage"
  tar --no-same-owner -xf -
  cat >/dev/null
  exec </dev/null
  [[ -f src/server.mjs && -f web/LICENSE && -f deploy/standalone.Dockerfile ]] || fail "安装包不完整"
  mkdir -m 700 .runtime
  mkdir bin node
  version=$(cat VERSION)
  [[ "$version" =~ ^[0-9]+[.][0-9]+[.][0-9]+$ ]] || fail "无效的发行版本"
  tag="codex-vmapi/account:$version"
  echo "正在准备系统依赖和本机 Docker…"
  apt-get update
  deps+=(docker.io docker-buildx)
  apt-get install -y --no-install-recommends "${deps[@]}"
  systemctl is-active --quiet docker.service || systemctl start docker.service
  docker info >/dev/null
  if docker image inspect "$tag" >/dev/null 2>&1; then
    tag="codex-vmapi/account:$version-${stage##*.}"
  fi
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",8791))' || fail "端口 8791 已被占用"
  echo "正在校验 Node.js、代理核心与客户端…"
  download "https://nodejs.org/dist/v22.23.1/node-v22.23.1-linux-$cpu.tar.xz" node.tar.xz "$node_sha"
  tar -xJf node.tar.xz --strip-components=1 -C node
  unlink node.tar.xz
  export PATH="$stage/node/bin:$PATH"
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  if [[ ! -f web/dist/index.html ]]; then
    npm exec --yes --package=pnpm@10.24.0 -- pnpm -C web install --frozen-lockfile
    npm --prefix web run build
  fi
  node scripts/fetch-proxy-core.mjs
  download https://github.com/dofastted/vm2api/releases/download/payload-2026.10.24-cli-303-sdk/kin-computer \
    bin/kin-computer.bin "$computer_sha"
  chmod 755 bin/kin-computer.bin
  if [[ "$cpu" = arm64 ]]; then
    printf '%s\n' '#!/bin/sh' 'exec /usr/bin/qemu-x86_64 -L /usr/x86_64-linux-gnu /opt/codex-vmapi/bin/kin-computer.bin "$@"' > bin/kin-computer
    chmod 755 bin/kin-computer
  else
    ln -s kin-computer.bin bin/kin-computer
  fi
  download "https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-$(uname -m)-unknown-linux-musl.tar.zst" cli.tar.zst "$codex_sha"
  python3 -B scripts/host/standalone.py official cli.tar.zst "$codex_sha"
  unlink cli.tar.zst
  echo "正在准备 KeePassXC 通行密钥管理器…"
  mkdir -p passkeys/firefox
  curl --proto '=https' -fsSL --retry 3 --max-filesize 33554432 \
    'https://clients2.google.com/service/update2/crx?response=redirect&prodversion=150.0.0.0&acceptformat=crx3&x=id%3Doboonakemofpalcgghocfoadofidjkkk%26uc' \
    -o passkeys/keepassxc.crx
  if curl --proto '=https' -fsSL --retry 2 --max-time 60 --max-filesize 33554432 \
    'https://addons.mozilla.org/firefox/downloads/file/5078406/keepassxc_browser-1.10.4.1.xpi' \
    -o passkeys/firefox.partial; then
    mv passkeys/firefox.partial passkeys/firefox/keepassxc-browser.xpi
  fi
  python3 -B scripts/host/standalone.py passkeys passkeys
  echo "正在构建账号镜像（Chrome、Firefox、Codex CLI）…"
  tar -cf - deploy/standalone.Dockerfile passkeys/{*.json,extensions,firefox} node_modules bin/official-codex/*/package \
    scripts/{browser-environment.py,browser-login-runner.mjs,official-browser.py,official-extension-server.py,firefox-browser.py} \
    src/lib/browser/browser-proxy.mjs src/lib/transport/{codex-app-server-*.mjs,codex-native-server.mjs} |
    DOCKER_BUILDKIT=1 docker build -f deploy/standalone.Dockerfile -t "$tag" --iidfile "$stage/.runtime/image-id" -
  image=$(cat .runtime/image-id)
  [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || fail "镜像构建失败"
  arch=$(docker run --rm --network none "$image" node -p process.arch)
  [[ "$arch" = "$cpu" ]] || fail "镜像架构不符"
  firefox=$(docker run --rm --network none "$image" /opt/browser/firefox/firefox --version)
  chrome=$(docker run --rm --network none "$image" /opt/browser/chrome/chrome --version)
  docker run --rm --network none "$image" /opt/official-codex/bin/codex --version
  python3 -B scripts/host/standalone.py configure "$image" "$arch" "$firefox" "$chrome"
  chmod 644 deploy/browser-policies/*.json
  printf 'codex-vmapi\n' > .runtime/standalone
  touch .runtime/first-login
  mv -Tn "$stage" "$root"
  [[ ! -d "$stage" ]] || fail "目标目录已存在，拒绝覆盖"
  stage=
  cd "$root"
  for sha in "$node_sha" "$codex_sha" "$computer_sha"; do
    unlink "/var/cache/codex-vmapi/$sha" || echo "无法清理安装缓存 $sha" >&2
  done
}

if [[ "$action" = start ]]; then
  if [[ ! -e "$root" ]]; then install_gateway; else cat >/dev/null; fi
fi
[[ -f "$root/.runtime/standalone" && "$(cat "$root/.runtime/standalone")" = codex-vmapi ]] ||
  fail "找不到独立安装，拒绝操作其他目录或服务"
cd "$root"
[[ -f .runtime/host-secrets.json ]] || fail "密钥缺失，请恢复备份"
if [[ ! -e "$service" && "$action" = start ]]; then
  [[ "$(systemctl show -p LoadState --value "$unit")" = not-found ]] || fail "已存在其他同名服务"
  install -m 644 "deploy/$unit" "$service"
  systemctl daemon-reload
fi
cmp -s "deploy/$unit" "$service" || fail "系统服务与独立安装不匹配"
password() {
  python3 -c 'import json; print("admin 初始密码",json.load(open(".runtime/host-secrets.json"))["KIN_ADMIN_PASSWORD"])'
}
case "$action" in
  status) systemctl --no-pager status "$unit" ;;
  logs) flock -u 9; exec journalctl -u "$unit" -n 100 --no-pager -f ;;
  password) [[ "$show" = yes ]] && password ;;
  stop)
    if systemctl is-active --quiet "$unit"; then
      touch .runtime/stop-accounts.request
      systemctl stop "$unit"
      [[ ! -f .runtime/stop-accounts.request ]] || fail "部分账号未停止，请检查日志"
    fi ;;
  start)
    systemctl enable --now "$unit"
    for i in {1..60}; do
      if systemctl is-active --quiet "$unit" &&
        curl --noproxy '*' -fsS --max-time 2 http://127.0.0.1:8791/health 2>/dev/null |
        python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("status")=="ok" and d.get("capabilities",{}).get("deployment_id")=="codex-vmapi" else 1)' 2>/dev/null; then
        if [[ -f .runtime/first-login && "$show" = yes ]]; then
          password
          unlink .runtime/first-login
        fi
        exit 0
      fi
      sleep 1
    done
    fail "网关健康检查失败，请运行 bash start.sh logs 或 start.cmd logs" ;;
  *) exit 2 ;;
esac
