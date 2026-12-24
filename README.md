# 📈 StockAssistant AI

集成金融分析技能（Skills）与 MCP 工具的智能投研助手。

- **后端**：Bun 编写的 PTY + WebSocket 服务，把交互式 StockAssistant CLI 会话暴露给浏览器
- **前端**：Angular + xterm.js，提供结构化分析视图与原始终端；支持手机 PWA 与 Android App
- **扩展**：仓库根目录的 `.stock/`（Agent / Skill / Command / MCP / Hook）

## ✨ 功能

- **分析视图**：把 CLI 会话转写渲染成「提问 → 思考 → 工具调用 → 结论」的证据链并实时更新
- **原始终端**：基于 xterm.js，完整展示 CLI 的 Ink 界面
- **离线语音输入**：浏览器录音，本地 SenseVoice 模型转写（首次自动下载模型）
- **定时任务**：每日定时执行分析，支持 Webhook / Telegram 完成通知
- **工作流**：Markdown + YAML 或 JS/TS 定义多步骤/并行流程（[语法](docs/WORKFLOWS.md)）
- **多端访问**：同一局域网内的手机浏览器 PWA，或打包为 Android APK 并支持应用内更新
- **外网访问**：通过 Tailscale Funnel 在本机暴露 HTTPS 地址，手机 App 在外网也能直连（见 [docs/REMOTE.md](docs/REMOTE.md)）

## 🚀 快速开始

**前置条件**

- **Bun 1.4+**（后端运行时；启动脚本可自动安装）
- **Node.js LTS + npm**（前端构建；Angular CLI 要求特定版本，启动脚本会自动准备兼容版本）
- **Python 3.12+**（可选：行情抓取与文档处理技能脚本）

**一键启动**

```powershell
# Windows
.\start_all.ps1
```

```bash
# Linux / macOS
bash ./start_all.sh
```

启动时会选择访问方式（`1` 仅电脑本机 / `2` 仅手机局域网 / `3` 两者都可，默认 `3`），也可用 `INVEST_CONNECTION_MODE=local|lan|both` 跳过菜单。

- 前端：`http://localhost:4200`（默认进入分析视图）
- 后端健康检查：`http://127.0.0.1:8015/health`
- 手机访问：`http://电脑IP:8015`

**首次配置**

```powershell
Copy-Item stock-server\.env.example stock-server\.env
```

至少填写 `INVEST_ANTHROPIC_BASE_URL`、`INVEST_ANTHROPIC_AUTH_TOKEN`（或 `INVEST_ANTHROPIC_API_KEY`）、`INVEST_ANTHROPIC_MODEL`。完整配置项见 [docs/REFERENCE.md](docs/REFERENCE.md)。

技能脚本依赖（可选）：

```bash
python -m venv .venv
.venv/Scripts/python -m pip install -r stock-server/requirements-skills.txt   # Windows
.venv/bin/python     -m pip install -r stock-server/requirements-skills.txt   # Linux / macOS
```

**分别启动（可选）**

```powershell
cd stock-server && .\start_server.ps1    # Linux/macOS: ./start_server.sh
cd stock-ui     && .\start_ui.ps1        # Linux/macOS: ./start_ui.sh
```

不使用浏览器时可直接运行 CLI：`cd stock-server && bun run start`。

## 📱 手机 / PWA / Android App

- **PWA（局域网）**：先 `cd stock-ui && npm run build`，再以访问方式 `2` 或 `3` 启动后端；手机浏览器打开 `http://电脑IP:8015`，在「连接」中填入后端地址与配对令牌，然后选择「添加到主屏幕 / 安装应用」。令牌在 `stock-server/data/terminal-token.txt` 或电脑浏览器顶部「连接」中查看。局域网 HTTP 仅作网页使用；完整 PWA 需要 HTTPS（可用 Tailscale/VPN）。
- **Android App**：执行 `cd stock-ui && npm run cap:build:android` 生成 APK（输出 `out/apk/StockAssistant-debug.apk`），首次安装后 App 会检测服务端新版本并提示下载更新。环境要求、构建命令、手机安装与自动更新说明见 [docs/ANDROID.md](docs/ANDROID.md)。
- **外网访问**：运行 `.\scripts\remote-access.ps1`（Linux/macOS：`bash scripts/remote-access.sh`），未安装 Tailscale 时会提示自动安装（Windows winget / Linux 官方脚本 / macOS Homebrew），随后获得 HTTPS 外网地址；在 App「服务器连接」填入该地址和配对令牌即可，详见 [docs/REMOTE.md](docs/REMOTE.md)。

## 🧩 扩展（.stock）

仅扫描仓库根目录的 `.stock/`，修改后刷新页面或点“重连”生效：

- `.stock/agents/`：Agent 定义（正文注入系统提示）
- `.stock/skills/<name>/SKILL.md`：技能定义（按需读取）
- `.stock/commands/`：斜杠命令
- `.stock/mcp-configs/mcp-servers.json`：MCP 注册（内置 `quant-tools`、`market-data`）
- `.stock/workflows/`：工作流定义（见 [docs/WORKFLOWS.md](docs/WORKFLOWS.md)）
- `.stock/hooks/hooks.json`：Hook

技能与命令的 frontmatter 示例、协议/接口和完整目录结构见 [docs/REFERENCE.md](docs/REFERENCE.md)。

## ⚙️ 常用配置

| 变量 | 说明 |
| --- | --- |
| `INVEST_ANTHROPIC_BASE_URL` | Anthropic Messages API 兼容端点 |
| `INVEST_ANTHROPIC_AUTH_TOKEN` / `INVEST_ANTHROPIC_API_KEY` | 访问凭据 |
| `INVEST_ANTHROPIC_MODEL` | 默认模型 |
| `INVEST_TERMINAL_HOST` / `INVEST_TERMINAL_PORT` | 监听地址与端口（默认 `127.0.0.1:8015`；手机访问设为 `0.0.0.0`） |
| `INVEST_TERMINAL_TOKEN` | 配对令牌（未设置时自动生成到 `stock-server/data/terminal-token.txt`） |
| `INVEST_TERMINAL_DB` | 会话 SQLite 路径 |
| `INVEST_SPEECH_MODEL` | 离线语音模型目录 |

其余配置项（模型映射、语音语言、定时任务与通知等）见 [docs/REFERENCE.md](docs/REFERENCE.md)。

## 🔌 协议与接口

- WebSocket：`ws://127.0.0.1:8015/terminal/ws?session=<id>&cols=<列>&rows=<行>`；客户端发送 `{"type":"input","data":"..."}` / `{"type":"resize","cols":N,"rows":N}`，服务端返回回放缓冲与原始 ANSI 输出
- HTTP 接口（会话、转写、扩展清单、语音、偏好、定时任务、APK 更新等）完整列表见 [docs/REFERENCE.md](docs/REFERENCE.md)

## 📁 目录结构

- `stock-server/`：PTY + WebSocket 服务、CLI 引擎、扩展扫描、语音推理
- `stock-ui/`：Angular 前端（分析视图、原始终端、移动端适配）
- `stock-ui/android/`：Capacitor Android 工程
- `.stock/`：Agent / Skill / Command / Workflow / Hook / MCP 扩展
- `docs/`：Android 构建、工作流与参考文档
- `out/`：生成的图表、文件与 APK（不纳入 Git）
- `start_all.*`：一键启动前后端

## ⚠️ 说明与限制

- **终端等于命令执行权限**：服务默认只监听 `127.0.0.1`，CLI 使用 `--dangerously-skip-permissions`，不要直接暴露公网，只应在可信局域网或 VPN 内使用。
- 会话元数据与输出持久化到 SQLite；后端重启后会话仍在侧栏，CLI 进程会在重新进入时用 `--resume` 恢复上下文。
- 除 `/health` 与本机 `/auth/token` 外，所有接口都需要配对令牌。
- `.stock` 与 `stock-ui/` 的改动：前者刷新/重连生效，后者需重新构建前端或 APK。
- 更多架构、协议、扩展和限制说明见 [docs/REFERENCE.md](docs/REFERENCE.md)。
