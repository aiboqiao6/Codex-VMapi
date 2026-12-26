#!/bin/bash
# macOS launcher for a dedicated, mount-free Lima VM.
set -euo pipefail
cd "$(dirname "$0")"
action=${1:-start}
usage() { echo '用法: bash start.sh [start|stop|status|logs|password]'; }
fail() { echo "$*" >&2; exit 1; }
case "$action" in
  start|stop|status|logs|password) ;;
  --help|-h) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
[[ $# -le 1 ]] || { usage >&2; exit 2; }
show=no
if [[ -t 1 ]]; then show=yes; fi
if [[ "$action" = password && "$show" = no ]]; then fail "请在交互式终端查看初始密码"; fi

prepare_lima() {
  export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
  export LIMA_HOME="$HOME/.codex-vmapi/lima"
  unset LIMA_INSTANCE LIMA_SHELLENV_ALLOW SSH
  [[ ! -L "$HOME/.codex-vmapi" && ! -L "$LIMA_HOME" && ! -L "$LIMA_HOME/codex-vmapi" ]] ||
    fail "独立实例路径不能使用符号链接"
  local tools="$HOME/.codex-vmapi/lima-2.2.0" cpu sha tmp
  lima="$tools/bin/limactl"
  if [[ ! -x "$lima" ]] && command -v limactl >/dev/null && limactl --version | grep -Eq ' [2-9][.]'; then
    lima=$(command -v limactl)
  fi
  if [[ "$action" != start ]]; then
    [[ -x "$lima" && -f "$LIMA_HOME/codex-vmapi/lima.yaml" ]] || fail "尚未安装 Codex-VMapi"
  elif [[ ! -x "$lima" ]]; then
    cpu=$(uname -m)
    case "$cpu" in
      arm64) sha=bbdef91774885a0d05f7b048c4eb89ae2bcf3a0c252ae7ca7934e63df76d93c3 ;;
      x86_64) sha=0d6f99c19f6e4bc3c92730c4c29d929e6927f0cb0a0ba1a84383367135a8ff31 ;;
      *) fail "不支持此 Mac 架构" ;;
    esac
    mkdir -p -m 700 "$LIMA_HOME"
    tmp=$(mktemp -d "$HOME/.codex-vmapi/download.XXXXXXXX")
    echo "正在下载 Lima 2.2.0…"
    curl -fLsS --retry 3 --proto '=https' "https://github.com/lima-vm/lima/releases/download/v2.2.0/lima-2.2.0-Darwin-$cpu.tar.gz" -o "$tmp/lima.tar.gz"
    (cd "$tmp" && echo "$sha  lima.tar.gz" | shasum -a 256 -c -)
    mkdir "$tmp/tools"
    tar -xzf "$tmp/lima.tar.gz" -C "$tmp/tools"
    [[ -x "$tmp/tools/bin/limactl" && ! -e "$tools" ]] || fail "Lima 安装目录异常"
    mv "$tmp/tools" "$tools"
    unlink "$tmp/lima.tar.gz"
    rmdir "$tmp"
  fi
  if [[ "$action" = start ]]; then
    mkdir -p -m 700 "$LIMA_HOME"
    if [[ ! -f "$LIMA_HOME/codex-vmapi/lima.yaml" ]]; then
      nc -z 127.0.0.1 8791 2>/dev/null && fail "本机端口 8791 已被占用"
      "$lima" start --tty=false --name=codex-vmapi deploy/standalone.yaml
    elif [[ "$("$lima" list codex-vmapi --format '{{.Status}}')" != Running ]]; then
      nc -z 127.0.0.1 8791 2>/dev/null && fail "本机端口 8791 已被占用"
      "$lima" start --tty=false codex-vmapi
    fi
  fi
  host=("$lima" shell --workdir=/ codex-vmapi sudo -n)
}

[[ "$(uname -s)" = Darwin ]] || fail "仅支持 macOS 和 Windows 11。Windows 请运行 start.cmd"
prepare_lima
run_host() {
  "${host[@]}" /bin/bash -c "$(cat scripts/host/standalone.sh)" codex-vmapi "$action" "$show" lima
}
if [[ "$action" = start ]]; then
  bash scripts/host/source-bundle.sh | run_host
  for i in {1..30}; do
    if curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8791/health |
      grep -Eq '"deployment_id"[[:space:]]*:[[:space:]]*"codex-vmapi"'; then break; fi
    [[ $i != 30 ]] || fail "虚拟机已启动，本机端口 8791 转发未就绪"
    sleep 1
  done
  echo "控制台 http://127.0.0.1:8791/console    用户名 admin"
else
  run_host </dev/null
  if [[ "$action" = stop ]]; then "$lima" stop codex-vmapi; fi
fi
