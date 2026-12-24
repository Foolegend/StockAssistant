#!/usr/bin/env bash
# 开启/关闭 StockAssistant 的外网访问（Tailscale Funnel）
#
# 用法：
#   bash scripts/remote-access.sh            # 开启（默认）
#   bash scripts/remote-access.sh status     # 查看状态
#   bash scripts/remote-access.sh stop       # 关闭
#   bash scripts/remote-access.sh start 8015
#
# 未安装 Tailscale 时，交互式终端会询问是否自动安装；
# 设置 INVEST_TAILSCALE_AUTO_INSTALL=1 可自动同意，
# 设置为 0 可跳过询问。Linux 安装官方包需要 sudo 权限。
#
# 手机端无需安装 Tailscale，直接在 App「服务器连接」中填写输出的
# HTTPS 地址和配对令牌即可。

set -euo pipefail

ACTION="${1:-start}"
PORT="${2:-8015}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="$ROOT/stock-server/data"
URL_FILE="$DATA_DIR/public-url.txt"
OS="$(uname -s)"

find_tailscale() {
    if command -v tailscale >/dev/null 2>&1; then
        command -v tailscale
        return 0
    fi
    local candidate
    for candidate in \
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale" \
        "/usr/local/bin/tailscale" \
        "/opt/homebrew/bin/tailscale" \
        "/usr/bin/tailscale"; do
        if [[ -x "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

confirm_auto_install() {
    local flag="${INVEST_TAILSCALE_AUTO_INSTALL:-}"
    flag="${flag,,}"
    flag="${flag//[[:space:]]/}"
    if [[ "$flag" =~ ^(0|false|no)$ ]]; then
        return 1
    fi
    if [[ "$flag" =~ ^(1|true|yes)$ ]]; then
        return 0
    fi
    if [[ ! -t 0 ]]; then
        return 1
    fi
    local answer=""
    read -r -p "未检测到 Tailscale，是否自动安装？[Y/n] " answer || answer=""
    [[ -z "$answer" || "${answer,,}" =~ ^(y|yes|是|1)$ ]]
}

download_to_stdout() {
    local url="$1"
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --connect-timeout 10 --max-time 60 "$url"
    elif command -v wget >/dev/null 2>&1; then
        wget -qO- --timeout=60 "$url"
    else
        return 1
    fi
}

# 直接从官方软件源 pkgs.tailscale.com 安装，避免依赖时常不可达的 tailscale.com/install.sh
install_tailscale_apt() {
    local sudo_cmd="$1"
    local distro="${ID:-}"
    local codename="${VERSION_CODENAME:-}"
    case "$distro" in
        ubuntu|debian) ;;
        *) return 1 ;;
    esac
    [[ -n "$codename" ]] || return 1
    local repo_url="https://pkgs.tailscale.com/stable/$distro"
    local key_url="$repo_url/$codename.noarmor.gpg"
    local list_url="$repo_url/$codename.tailscale-keyring.list"
    echo "📦 正在安装 Tailscale（官方源 $repo_url）..."
    if ! download_to_stdout "$key_url" | $sudo_cmd tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null; then
        echo "⚠️  无法从官方源下载密钥：$key_url" >&2
        return 1
    fi
    if ! download_to_stdout "$list_url" | $sudo_cmd tee /etc/apt/sources.list.d/tailscale.list >/dev/null; then
        echo "⚠️  无法从官方源下载软件源配置：$list_url" >&2
        return 1
    fi
    $sudo_cmd apt-get update && $sudo_cmd apt-get install -y tailscale
}

install_tailscale() {
    confirm_auto_install || return 1
    case "$OS" in
        Linux)
            local sudo_cmd=""
            if [[ "$(id -u)" -ne 0 ]]; then
                if command -v sudo >/dev/null 2>&1; then
                    sudo_cmd="sudo"
                else
                    echo "需要 root 权限安装 Tailscale，请以 sudo 重新运行。" >&2
                    return 1
                fi
            fi
            if [[ -r /etc/os-release ]]; then
                # shellcheck disable=SC1091
                . /etc/os-release
            fi
            local installed=false
            if command -v apt-get >/dev/null 2>&1 && install_tailscale_apt "$sudo_cmd"; then
                installed=true
            fi
            if [[ "$installed" != true ]]; then
                if command -v curl >/dev/null 2>&1; then
                    echo "📦 正在安装 Tailscale（官方脚本，需要管理员权限）..."
                    if curl -fsSL --connect-timeout 10 --max-time 60 https://tailscale.com/install.sh | $sudo_cmd sh; then
                        installed=true
                    fi
                elif command -v wget >/dev/null 2>&1; then
                    echo "📦 正在安装 Tailscale（官方脚本，需要管理员权限）..."
                    if wget -qO- --timeout=60 https://tailscale.com/install.sh | $sudo_cmd sh; then
                        installed=true
                    fi
                else
                    echo "缺少 curl/wget，无法自动安装；请参考 https://tailscale.com/download/linux" >&2
                    return 1
                fi
            fi
            if [[ "$installed" != true ]]; then
                echo "自动安装 Tailscale 失败，请参考 https://tailscale.com/download/linux 手动安装。" >&2
                return 1
            fi
            ;;
        Darwin)
            if command -v brew >/dev/null 2>&1; then
                echo "📦 正在通过 Homebrew 安装 Tailscale ..."
                brew install --cask tailscale || brew install tailscale || {
                    echo "Homebrew 安装失败，请手动安装：https://tailscale.com/download/mac" >&2
                    return 1
                }
            else
                echo "未找到 Homebrew，请手动安装：https://tailscale.com/download/mac" >&2
                return 1
            fi
            ;;
        *)
            echo "当前系统（$OS）不支持自动安装，请参考 https://tailscale.com/download" >&2
            return 1
            ;;
    esac
    local i=""
    for i in $(seq 1 15); do
        if find_tailscale >/dev/null 2>&1; then
            return 0
        fi
        sleep 1
    done
    echo "Tailscale 已安装但尚未找到 CLI，请完成安装/登录后重试。" >&2
    return 1
}

TS="$(find_tailscale || true)"
if [[ -z "$TS" && "$ACTION" == "start" ]]; then
    if install_tailscale; then
        TS="$(find_tailscale || true)"
    fi
fi
if [[ -z "$TS" ]]; then
    echo "未找到 Tailscale CLI。"
    echo "请先安装并登录 Tailscale：https://tailscale.com/download"
    echo "（macOS 也可 brew install --cask tailscale；Linux 见官方安装文档）"
    exit 1
fi

# Linux 非 root 且未配置 operator 时，tailscale 命令通常需要 sudo
TS_RUN=("$TS")
if [[ "$OS" == "Linux" && "$(id -u)" -ne 0 ]] && command -v sudo >/dev/null 2>&1; then
    if ! "$TS" status >/dev/null 2>&1; then
        TS_RUN=(sudo "$TS")
    fi
fi

run_ts() {
    "${TS_RUN[@]}" "$@"
}

case "$ACTION" in
    status)
        run_ts funnel status || true
        if [[ -f "$URL_FILE" ]]; then
            echo "已记录外网地址：$(tr -d '\r\n' < "$URL_FILE")"
        else
            echo "尚未记录外网地址。"
        fi
        exit 0
        ;;
    stop)
        run_ts funnel reset || true
        rm -f "$URL_FILE"
        echo "✅ 已关闭 Tailscale Funnel（外网访问）"
        exit 0
        ;;
    start) ;;
    *)
        echo "用法：$0 [start|status|stop] [port]" >&2
        exit 1
        ;;
esac

# 确认 Tailscale 已登录运行
STATE="$(run_ts status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null || true)"
if [[ "$STATE" != "Running" ]]; then
    echo "⚠️  Tailscale 尚未登录/运行，正在执行 tailscale up ..."
    if ! run_ts up; then
        echo "❌ tailscale up 失败，请先登录 Tailscale 客户端后重试。" >&2
        exit 1
    fi
    STATE="$(run_ts status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("BackendState",""))' 2>/dev/null || true)"
fi

echo "▶️  开启 Tailscale Funnel -> http://127.0.0.1:$PORT ..."
if ! run_ts funnel --bg "$PORT"; then
    echo "❌ 开启 Funnel 失败。请确认："
    echo "   1) Tailscale 客户端已登录（tailscale up）"
    echo "   2) 管理后台已启用 HTTPS 与 Funnel（命令行会给出启用链接）"
    echo "   3) 后端已在本机运行（默认端口 8015）"
    exit 1
fi

URL="$(run_ts status --json 2>/dev/null | python3 -c '
import json, sys
data = json.load(sys.stdin)
name = ((data.get("Self") or {}).get("DNSName") or "").rstrip(".")
print("https://" + name if name else "")
' 2>/dev/null || true)"
if [[ -z "$URL" ]]; then
    URL="$(run_ts funnel status 2>/dev/null | grep -oE 'https://[^[:space:]]+' | head -n1 | sed 's:/*$::' || true)"
fi
if [[ -z "$URL" ]]; then
    echo "❌ 无法获取 Tailscale 外网地址，请运行 tailscale status 查看状态。" >&2
    exit 1
fi

mkdir -p "$DATA_DIR"
printf '%s\n' "$URL" > "$URL_FILE"

echo
echo "✅ 外网访问已开启：$URL"
echo "   电脑浏览器顶部「连接」中会显示该外网地址。"
echo "   手机 App「服务器连接」填写该地址 + 配对令牌即可（手机无需安装 Tailscale）。"
echo "   配对令牌：stock-server/data/terminal-token.txt"
echo "   关闭外网访问：bash scripts/remote-access.sh stop"
