# Shared access-mode selection for StockAssistant Linux/macOS start scripts.
# Requires bash. Source this file, then call `resolve_access_mode`.
#
# Exports / sets:
#   ACCESS_MODE          local | lan | both
#   ACCESS_LAN_IP        detected LAN IPv4 (may be empty)
#   ACCESS_BACKEND_HOST  127.0.0.1 | <lan-ip> | 0.0.0.0
#   ACCESS_UI_HOST       127.0.0.1 | <lan-ip> | 0.0.0.0
#
# Non-interactive override:
#   INVEST_CONNECTION_MODE=local|lan|both (or 1|2|3)

detect_lan_ip() {
    local ip=""
    if [[ -n "${INVEST_LAN_IP:-}" ]]; then
        printf '%s' "$INVEST_LAN_IP"
        return 0
    fi
    if command -v ip >/dev/null 2>&1; then
        ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
    fi
    if [[ -z "$ip" ]] && command -v hostname >/dev/null 2>&1; then
        ip="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.' | grep -v '^127\.' | head -n1 || true)"
    fi
    if [[ -z "$ip" ]] && command -v ipconfig >/dev/null 2>&1; then
        ip="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
    fi
    printf '%s' "$ip"
}

normalize_access_mode() {
    local value="${1,,}"
    value="${value//[[:space:]]/}"
    case "$value" in
        1|local|localhost|pc|desktop|computer|本机|电脑) printf 'local' ;;
        2|lan|mobile|phone|wifi|局域网|手机) printf 'lan' ;;
        3|both|all|any|0.0.0.0|都|全部|两者) printf 'both' ;;
        *) printf '' ;;
    esac
}

resolve_access_mode() {
    local requested="${INVEST_CONNECTION_MODE:-}"
    local explicit_host="${INVEST_TERMINAL_HOST:-${INVEST_SERVER_HOST:-}}"
    local mode="" lan_ip="" choice=""

    if [[ -z "$requested" && -n "$explicit_host" ]]; then
        case "$explicit_host" in
            127.0.0.1|localhost|::1) requested="local" ;;
            0.0.0.0|::|'*') requested="both" ;;
            *) requested="lan" ;;
        esac
    fi
    mode="$(normalize_access_mode "$requested")"

    if [[ -z "$mode" ]]; then
        if [[ -t 0 ]]; then
            echo "请选择访问方式："
            echo "  1) 仅电脑本机访问（127.0.0.1，最安全）"
            echo "  2) 仅手机/局域网访问（绑定当前局域网 IP）"
            echo "  3) 电脑和手机都可访问（0.0.0.0，推荐手机使用）"
            read -r -p "请输入 1/2/3（直接回车默认 3）: " choice || choice=""
            choice="${choice:-3}"
            mode="$(normalize_access_mode "$choice")"
            if [[ -z "$mode" ]]; then
                echo "⚠️  无效选择，使用默认选项 3（两者都可访问）" >&2
                mode="both"
            fi
        else
            # Non-interactive launches keep the safest default.
            mode="local"
        fi
    fi

    lan_ip="$(detect_lan_ip)"
    ACCESS_LAN_IP="$lan_ip"
    case "$mode" in
        local)
            ACCESS_MODE="local"
            ACCESS_BACKEND_HOST="127.0.0.1"
            ACCESS_UI_HOST="127.0.0.1"
            ;;
        lan)
            ACCESS_MODE="lan"
            if [[ -n "$explicit_host" && "$explicit_host" != "127.0.0.1" && "$explicit_host" != "localhost" && "$explicit_host" != "0.0.0.0" && "$explicit_host" != "::" ]]; then
                ACCESS_BACKEND_HOST="$explicit_host"
            elif [[ -n "$lan_ip" ]]; then
                ACCESS_BACKEND_HOST="$lan_ip"
            else
                echo "⚠️  未检测到局域网 IP，改用 0.0.0.0（电脑和手机都可访问）" >&2
                ACCESS_MODE="both"
                ACCESS_BACKEND_HOST="0.0.0.0"
                ACCESS_UI_HOST="0.0.0.0"
                ACCESS_LAN_IP=""
                export ACCESS_MODE ACCESS_LAN_IP ACCESS_BACKEND_HOST ACCESS_UI_HOST
                export INVEST_CONNECTION_MODE="$ACCESS_MODE"
                return 0
            fi
            if [[ -n "${INVEST_UI_HOST:-}" ]]; then
                ACCESS_UI_HOST="$INVEST_UI_HOST"
            else
                ACCESS_UI_HOST="$lan_ip"
                [[ -n "$ACCESS_UI_HOST" ]] || ACCESS_UI_HOST="$ACCESS_BACKEND_HOST"
            fi
            ;;
        both|*)
            ACCESS_MODE="both"
            ACCESS_BACKEND_HOST="0.0.0.0"
            ACCESS_UI_HOST="0.0.0.0"
            ;;
    esac

    export ACCESS_MODE ACCESS_LAN_IP ACCESS_BACKEND_HOST ACCESS_UI_HOST
    export INVEST_CONNECTION_MODE="$ACCESS_MODE"
    export INVEST_LAN_IP="$ACCESS_LAN_IP"
    return 0
}
