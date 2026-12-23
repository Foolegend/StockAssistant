# 📈 StockAssistant AI

StockAssistant 是一款集成多种金融分析技能（Skills）和 MCP（Model Context Protocol）工具的智能股票分析助手。

当前架构：**后端是 Bun 编写的 PTY + WebSocket 服务，把 StockAssistant CLI 的交互式命令行窗口直接暴露给浏览器；前端用 Angular + xterm.js 内嵌该终端。**

> 原来的 HTTP/SSE 适配层（`stock-server/server/`）已移除。现在一个 WebSocket 连接对应一个 CLI 进程，终端输出原样送到前端；CLI 的 Ink 界面、工具调用、MCP、技能都在真实 PTY 中运行。

## 🛠️ 项目架构

### 1. 后端（stock-server）

- **PTY + WebSocket 会话服务**：[terminal/server.ts](stock-server/terminal/server.ts)
  - `Bun.serve` 监听 `127.0.0.1:8015`
  - 每个**会话**拥有一个 `Bun.Terminal`（PTY）和一个 CLI 进程；WebSocket 只是附着/分离，断开连接不会终止 CLI
  - 会话带输出缓冲区，重新附着时会先回放，再继续实时输出
  - 会话元数据与输出持久化到 SQLite（默认 `stock-server/data/terminal-sessions.db`），重启后仍在侧栏
  - 重新附着时优先用 CLI 的 `--resume` 恢复上下文；没有 CLI 会话文件时用同一 ID 新建
  - `GET /health` 返回 `{"ok":true}`
- **CLI 引擎**：`src/entrypoints/cli.tsx`，以**交互模式**运行（不再使用 `-p` headless）
- **启动参数注入**：[terminal/wiring.ts](stock-server/terminal/wiring.ts)
  - `.stock/agents`、`.stock/skills`、`.stock/commands` → `--append-system-prompt`
  - `.stock/mcp-configs/mcp-servers.json` → `--mcp-config`（绝对路径）
  - `.stock/hooks/hooks.json` → `--settings`（替换 `${STOCK_PLUGIN_ROOT}`）
  - `.env` 中的 `INVEST_*` 由 `compat/preload.ts` 映射为 `ANTHROPIC_*` / `STOCK_*`
  - `--dangerously-skip-permissions`（仅限本机可信环境）
- **扩展扫描**：[lib/catalog.ts](stock-server/lib/catalog.ts)，每次新建终端连接时重新扫描 `.stock`

### 2. 前端（stock-ui）

- **分析视图（默认）**：[transcript.component.ts](stock-ui/src/app/transcript/transcript.component.ts)，把 CLI 自己的会话转写（`~/.stock/projects/*/<id>.jsonl`）渲染成「用户提问 → 思考 → 工具调用（IN/OUT）→ 最终结论」的证据链，通过 SSE 实时更新；底部自带输入框，输入经 WebSocket 写回 CLI 的 REPL；输入框旁有「语音」按钮，可在浏览器录音后由本机离线转写为文字并填入输入框（见下方「离线语音输入」）。`AskUserQuestion` 与终端里的权限确认框（`.stock/`、`.git/` 等安全路径即使在 bypass 模式下也会询问）都可以直接在分析视图里回答，回答以按键形式写回 PTY；也可一键切到原始终端处理
- **原始终端（顶栏切换）**：[terminal.component.ts](stock-ui/src/app/terminal/terminal.component.ts)，基于 **xterm.js**，展示 CLI 的 Ink 界面原貌
- 默认路由 `/` 重定向到 `/terminal`
- WebSocket 连接：`ws://127.0.0.1:8015/terminal/ws?session=<id>&cols=...&rows=...`（加 `&echo=0` 可跳过缓冲区回放）
- 左侧会话栏来自服务端 `GET /sessions`：新建、切换、删除、导出都对应真实 PTY 会话
- 切换会话会重连并回放该会话的输出；未选中的会话继续在服务端运行
- 支持窗口自适应（FitAddon + ResizeObserver）、断线自动重连
- 原聊天页保留在 `/chat`，但其 HTTP/SSE 后端已随 `server/` 一起移除，仅作参考

## 🔌 终端协议

WebSocket 地址：

```text
ws://127.0.0.1:8015/terminal/ws?session=<会话ID>&cols=<列数>&rows=<行数>
```

客户端 → 服务端（JSON 文本帧）：

```json
{ "type": "input", "data": "..." }
{ "type": "resize", "cols": 120, "rows": 40 }
```

服务端 → 客户端：会话缓冲区回放 + 原始 ANSI 终端输出。非 JSON 文本帧会按原始输入处理。

HTTP 接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查 |
| GET | `/sessions` | 会话列表（按最后活动时间倒序） |
| POST | `/sessions` | 新建会话并启动 CLI |
| PATCH | `/sessions/{id}` | 重命名会话（请求体 `{"title": "..."}`） |
| DELETE | `/sessions/{id}` | 删除会话并终止 CLI |
| DELETE | `/sessions` | 删除全部会话 |
| GET | `/sessions/{id}/output` | 导出该会话终端输出（纯文本） |
| GET | `/sessions/export` | 导出全部会话（Markdown） |
| GET | `/sessions/{id}/transcript` | 会话的完整结构化转写（轮次 / 思考 / 工具调用 / 结论） |
| GET | `/sessions/{id}/transcript/stream` | 同上，但以 SSE 推送，转写变化即下发 |
| GET | `/catalog` | 扩展清单：`.stock` 下的 agent / 技能 / 命令 / MCP / hook |
| GET | `/app/update` | Android App 最新更新元数据（versionCode / versionName / APK 地址，需配对令牌） |
| GET | `/speech/status` | 离线语音识别是否可用（模型与依赖检查） |
| POST | `/speech/transcribe` | 请求体为 16-bit 单声道 WAV，返回本地转写文本 `{"text": "..."}` |
| GET | `/agent/preferences` | 长期偏好列表 |
| POST | `/agent/preferences` | 新增偏好（`content`、`category`） |
| PATCH | `/agent/preferences/{id}` | 修改内容、分类或启用状态 |
| DELETE | `/agent/preferences/{id}` | 删除偏好 |
| GET | `/agent/scheduled-tasks` | 定时任务列表（含运行状态） |
| POST | `/agent/scheduled-tasks` | 新增定时任务（`title`、`prompt`、`time`=HH:MM、`enabled`） |
| PATCH | `/agent/scheduled-tasks/{id}` | 修改任务名称、提示词、时间或启用状态 |
| DELETE | `/agent/scheduled-tasks/{id}` | 删除定时任务 |
| POST | `/agent/scheduled-tasks/{id}/run` | 立即运行一次（异步执行） |
| GET | `/agent/scheduled-tasks/{id}/runs` | 最近运行记录 |

WebSocket 必须带 `session=<id>`；未知或已删除的会话会以关闭码 `4404` / `4001` 结束，缺少会话 ID 返回 `4400`。

## 🧩 扩展（.stock）

仅扫描 `.stock`，不读取全局配置或仓库外的扩展目录。

- `.stock/agents/**/*.md`：Agent 定义；正文注入系统提示。
- `.stock/skills/**/SKILL.md`：技能定义；技能清单写入系统提示，模型按需用 `Read` 打开对应 `SKILL.md`。
- `.stock/commands/**/*.md`：斜杠命令定义；命令清单写入系统提示。
- `.stock/mcp-configs/mcp-servers.json`：MCP server 注册；通过 `--strict-mcp-config` 注入。内置两个本地 MCP：
  - `quant-tools`：纯本地确定性计算（代码标准化、技术指标、仓位/止损、估值、组合风险指标），不联网
  - `market-data`：复用现有技能脚本的行情与技术指标（`get_stock_data`）及 A 股市场全景快照（`get_market_brief`），需要联网
- `.stock/hooks/hooks.json`：Hook 定义；通过 `--settings` 注入。

技能与命令文件使用 YAML frontmatter：

```markdown
---
name: /stock-report
description: 生成单只股票的快速研究报告
argument-hint: <股票代码或公司名称>
arguments: [symbol]
when_to_use: 当用户希望一次获得行情、技术面和结论摘要时
agent: investment-analyst
skills: [stock-analysis]
mcp_server_ids: [quant-tools]
user-invocable: true
enabled: true
---

针对 $ARGUMENTS 生成结构化研究简报。
```

扩展在**每次新建终端连接时**重新扫描；修改文件后，刷新页面或点“重连”即可生效。

`.stock/skills` 与 `.stock/commands` 都会被 CLI 注册成真正的斜杠命令（`/stock-analysis`、`/stock-report` 等），结构化视图的输入框和原始终端里都能直接用。输入 `/` 会弹出补全菜单。

> ⚠️ CLI 通过 ripgrep 查找 `.stock/commands` 和 `.stock/agents`，而本仓库是源码快照，**没有内置 ripgrep 二进制**。因此 `terminal/wiring.ts` 会强制注入 `STOCK_USE_NATIVE_FILE_SEARCH=1`，让 CLI 改用 Node 原生文件遍历。去掉这个变量会导致命令和 agent **静默加载为 0**（技能不受影响，因为技能目录用的是另一套遍历逻辑）。

## 🚀 快速启动

### 前置条件

- **Bun 1.4+**（后端运行时）：<https://bun.sh>
  —— 未安装也没关系：Linux / macOS 的 `start_server.sh` 会自动把 Bun 下载安装到 `~/.bun`（免 root，国内走 npmmirror 镜像），Windows 的 `start_server.ps1` 会用 `npm install -g bun` 自动安装。
- **Node.js LTS + npm**（前端构建）
  —— Angular CLI 对 Node 版本有要求（见 `@angular/cli` 的 `engines.node`，当前为 `^22.22.3 || ^24.15.0 || >=26.0.0`，**奇数版本如 25.x 不被支持**）。版本不满足时启动脚本会自动下载一个兼容版本并优先使用它，无需手动升级：Linux / macOS 安装到 `~/.local/share/stockassistant-node`，Windows 安装到 `%LOCALAPPDATA%\stockassistant-node`（均可用 `STOCK_NODE_HOME` 覆盖）。
- **Python 3.12+**（可选：行情抓取与文档处理技能脚本）
- 首次安装依赖（启动脚本会自动执行，也可手动）：

  ```bash
  cd stock-server && bun install
  cd ../stock-ui && npm install
  ```

### 一键启动前后端

Windows：

```powershell
.\start_all.ps1
```

Linux / macOS：

```bash
bash ./start_all.sh
```

启动时会提示选择访问方式（仅电脑本机 / 仅手机局域网 / 两者都可访问，默认两者都可访问），然后启动后端并等待就绪，再启动前端。也可以设置 `INVEST_CONNECTION_MODE=local|lan|both` 跳过菜单。

- 前端：`http://localhost:4200`（默认进入终端页；手机访问方式下脚本会打印局域网地址）
- 终端页：`http://localhost:4200/terminal`
- 后端健康检查：`http://127.0.0.1:8015/health`
- 手机/PWA 访问说明见「手机访问 / PWA」章节

首次进入终端时，CLI 会显示主题选择和安全提示；按提示操作即可。

### 分别启动（可选）

后端：

```powershell
cd stock-server
.\start_server.ps1
# Linux / macOS: ./start_server.sh
```

前端：

```powershell
cd stock-ui
.\start_ui.ps1
# Linux / macOS: ./start_ui.sh
```

不经过浏览器、直接使用 CLI：

```bash
cd stock-server
bun run start
```

## ⚙️ 配置说明

首次配置时，将模板复制为 `stock-server/.env`：

```powershell
Copy-Item stock-server\.env.example stock-server\.env
```

`.env` 不纳入 Git，只提交 `.env.example`。主要配置项：

| 变量 | 说明 |
| --- | --- |
| `INVEST_ANTHROPIC_BASE_URL` | Anthropic Messages API 兼容端点 |
| `INVEST_ANTHROPIC_AUTH_TOKEN` / `INVEST_ANTHROPIC_API_KEY` | 访问凭据 |
| `INVEST_ANTHROPIC_MODEL` | 默认模型 |
| `INVEST_ANTHROPIC_DEFAULT_SONNET_MODEL` 等 | 模型映射 |
| `INVEST_STOCK_PROVIDER_MANAGED_BY_HOST=1` | 忽略全局 CLI 的模型路由配置 |
| `INVEST_TERMINAL_HOST` / `INVEST_TERMINAL_PORT` | 终端服务监听地址与端口（默认 `127.0.0.1:8015`；手机访问时设为 `0.0.0.0`） |
| `INVEST_TERMINAL_DB` | 终端会话 SQLite 路径（默认 `stock-server/data/terminal-sessions.db`） |
| `INVEST_TERMINAL_TOKEN` | 配对令牌；未设置时自动生成并保存到 `stock-server/data/terminal-token.txt` |
| `INVEST_TERMINAL_TOKEN_FILE` | 配对令牌文件路径（默认 `stock-server/data/terminal-token.txt`） |
| `INVEST_SPEECH_MODEL` | 离线语音模型目录（默认 `stock-server/models/sense-voice-zh-en-ja-ko-yue-2024-07-17`，相对路径基于仓库根目录） |
| `INVEST_SPEECH_LANGUAGE` | SenseVoice 识别语言，默认 `auto`（可选 `zh`、`en` 等） |

技能脚本的 Python 依赖：

```bash
python -m venv .venv
.venv/Scripts/python -m pip install -r stock-server/requirements-skills.txt   # Windows
.venv/bin/python     -m pip install -r stock-server/requirements-skills.txt   # Linux / macOS
```

终端启动 CLI 时会把 `.venv` 放在子进程 `PATH` 最前面，技能脚本里的 `python` 会使用它。

## 📱 手机访问 / PWA

前端已支持移动端响应式布局、侧栏抽屉、服务器连接配置和 PWA manifest；后端可以直接托管构建后的前端（`stock-ui/dist/stock-ui/browser`）。

**步骤（同一局域网）**

1. 构建前端（生产模式）：

   ```bash
   cd stock-ui && npm run build
   ```

2. 启动后端或一键启动脚本（会提示选择访问方式）：

   ```bash
   cd ..
   bash stock-server/start_server.sh
   # 或者一键启动前后端：bash start_all.sh
   ```

   启动菜单支持：
   - `1` 仅电脑本机访问（`127.0.0.1`，最安全）
   - `2` 仅手机/局域网访问（绑定当前局域网 IP）
   - `3` 电脑和手机都可访问（`0.0.0.0`，默认）

   非交互场景可用环境变量跳过菜单：`INVEST_CONNECTION_MODE=local|lan|both`（也兼容旧的 `INVEST_TERMINAL_HOST=0.0.0.0`）。

3. 手机浏览器打开 `http://电脑IP:8015`（Windows/macOS/Linux 具体 IP 用手机与电脑同 Wi-Fi 互通即可；若同时启动了前端开发服务器，也可访问 `http://电脑IP:4200`）。
   - 电脑本机浏览器会自动读取配对令牌，无需手动配置。
   - 手机首次打开会弹出「服务器连接」：点击顶部「连接」，填入电脑局域网地址和配对令牌。
   - 配对令牌保存在 `stock-server/data/terminal-token.txt`，或在电脑浏览器顶部「连接」中查看/复制；也可用环境变量 `INVEST_TERMINAL_TOKEN` 固定。
   - 连接成功后可在浏览器菜单选择「添加到主屏幕 / 安装应用」。完整 PWA 安装（Service Worker）在非 localhost 环境需要 HTTPS；局域网 HTTP 可正常作为网页使用，远程访问建议走 Tailscale/VPN 或 HTTPS 反向代理。

**安全说明**

- 除 `/health` 和本机可访问的 `/auth/token` 外，所有 HTTP、SSE、WebSocket 接口都需要配对令牌（`Authorization: Bearer <token>`、`X-Auth-Token` 或 `?token=`）。
- 不要把 `INVEST_TERMINAL_HOST=0.0.0.0` 直接暴露到公网；CLI 使用 `--dangerously-skip-permissions`，只应在可信局域网或 VPN 内使用。

## 📦 Android App（Capacitor）

`stock-ui` 已集成 Capacitor Android 工程（[capacitor.config.ts](stock-ui/capacitor.config.ts)、[android/](stock-ui/android/)），可以把同一套前端打包成 APK。

**环境要求**

- Node.js 24+（Capacitor CLI 要求；仓库启动脚本自动准备的 Node 26 可用：`export PATH="$HOME/.local/share/stockassistant-node/v26.13.1/bin:$PATH"`）
- JDK 21（需要完整 JDK，包含 `javac`；设置 `JAVA_HOME`）
- Android SDK：平台 `android-37.0` + build-tools `37.0.0`（工程 `compileSdk = 37`）
  - 用 Android SDK Command-line Tools 安装：
    ```bash
    sdkmanager "platforms;android-37.0" "build-tools;37.0.0"
    ```
  - 或安装 Android Studio 后用其 SDK Manager 安装对应版本

**命令行打 Debug APK（推荐）**

Windows PowerShell：

```powershell
cd stock-ui
npm install
npm run cap:sync
$env:ANDROID_HOME = "D:\Android\android-sdk"
$env:JAVA_HOME = "D:\Program Files\java\jdk-21"
npm run cap:build:android
```

Linux / macOS：

```bash
cd stock-ui
npm install
npm run cap:sync
export ANDROID_HOME="$HOME/Android/Sdk"
export JAVA_HOME="$HOME/.local/share/jdk21"
npm run cap:build:android
```

输出文件：`stock-ui/android/app/build/outputs/apk/debug/app-debug.apk`（约 5 MB）。  
`npm run cap:build:android` 还会自动生成递增的 `versionCode` / `versionName`，并把构建结果发布到：

- `out/apk/StockAssistant-debug.apk`（供 App 下载更新 / 浏览器下载）
- `out/apk/StockAssistant-update.json`（供后端 `/app/update` 返回版本信息）

也可以 `npm run cap:open` 用 Android Studio 打开工程，再通过 `Build > Build Bundle(s) / APK(s) > Build APK(s)` 构建（Android Studio 构建不会自动递增版本号，也不写更新元数据，正式发布更新请用命令行脚本）。

**构建常见问题**

| 现象 | 处理 |
|------|------|
| `未找到 Android SDK` | 设置 `ANDROID_HOME`（Windows 也支持自动探测 `%LOCALAPPDATA%\Android\Sdk`） |
| `未找到完整 JDK（需要 javac）` | 安装 JDK 21，并把 `JAVA_HOME` 指向 JDK 21；不要用 JDK 8/17，也不要指向只有 JRE 的目录 |
| Gradle 下载失败 / `zip END header not found` | Gradle wrapper 下载被截断；删除 `~/.gradle/wrapper/dists/gradle-9.8.2-bin/*/gradle-9.8.2-bin.zip` 后重试，或手动把完整的 `gradle-9.8.2-bin.zip` 放入 wrapper 对应 hash 目录 |
| Windows 下 `gradlew.bat` 无法执行 | 构建脚本已用 shell 兼容 Windows；若仍失败，在 `stock-ui/android` 目录手动执行 `gradlew.bat assembleDebug`（先设置 `JAVA_HOME`/`ANDROID_HOME`） |
| 改了前端代码后 App 没变化 | 重新执行 `npm run cap:sync` 再打包 |

**安装到手机**

1. **启动电脑后端并开放局域网**：`bash start_all.sh`（Windows 用 `.\start_all.ps1`）启动时选择 `2`（仅手机/局域网）或 `3`（两者都可），记下打印的局域网地址，例如 `http://192.168.0.119:8015`。
2. **获取 APK**（任选一种）：
   - **USB 调试安装**：手机开启 USB 调试并连电脑，执行 `adb install -r stock-ui/android/app/build/outputs/apk/debug/app-debug.apk`。
   - **通过后端下载**：把 APK 复制到 `out/apk/StockAssistant-debug.apk`，手机浏览器打开
     `http://电脑IP:8015/files/out/apk/StockAssistant-debug.apk?token=<配对令牌>`
     （令牌在 `stock-server/data/terminal-token.txt`，或在电脑浏览器顶部「连接」中复制）。
   - 也可以用数据线、微信/QQ 文件传输等方式把 APK 传到手机。
3. **手机上安装**：打开 APK，按提示允许「安装未知应用」后安装。
4. **连接后端**：首次打开 App 会弹出「服务器连接」，填写电脑局域网地址（如 `http://192.168.0.119:8015`）和配对令牌；电脑和手机需在同一 Wi-Fi，若连不上检查电脑防火墙是否允许 8015 端口。也可使用 Tailscale HTTPS 地址远程访问。

**应用内自动更新**

1. 在电脑上重新执行 `npm run cap:build:android`。脚本会自动提升版本号并更新 `out/apk/StockAssistant-debug.apk` 与 `out/apk/StockAssistant-update.json`（后端无需重启，每次请求实时读取元数据）。
2. 手机上重新打开 App（或杀掉后台后重开）。App 会在连上后端后请求 `GET /app/update`，发现服务端 `versionCode` 更大时弹出「发现新版本」。
3. 点击「立即下载并安装」，App 会通过系统 DownloadManager 下载 APK，下载完成后自动拉起系统安装界面，点击「安装」即可覆盖升级。
4. 首次更新时 Android 会跳转到「安装未知应用」设置页：打开允许后返回 App，再点一次「立即下载并安装」即可。
5. 更新要求新旧 APK 使用同一签名（同一台电脑的 `~/.android/debug.keystore`）；换电脑打包会导致签名不一致，需要先卸载旧版再安装。自动更新只对 Android App 生效，浏览器 PWA 仍走页面刷新 / Service Worker。

**说明**

- Android 工程已开启 `http` scheme 与明文 HTTP（用于局域网后端）、已声明 `RECORD_AUDIO` 权限（语音输入）与 `REQUEST_INSTALL_PACKAGES` 权限（应用内更新），并替换了应用图标与启动页
- 已适配 edge-to-edge 安全区域（`SystemBars.insetsHandling = css`），手机顶部菜单按钮、侧栏和输入区不会被状态栏/手势栏遮挡
- WebView 资源在 `npm run cap:sync` 时自动复制；`android/app/src/main/assets/public` 和 `capacitor.config.json` 已在 `.gitignore`
- Debug APK 使用默认 debug 签名，仅用于自用测试；正式分发需配置签名 keystore 后执行 `assembleRelease`
- 要求 Android 8.0+（`minSdk 26`）；App 需要能访问电脑上的后端服务

## 🎤 离线语音输入

分析视图输入框右侧的「语音」按钮支持本地离线语音输入：点击开始录音（录满 60 秒自动结束），再次点击结束并转写，识别结果会追加到输入框，可编辑后再发送。浏览器只负责录音并编码为 16 kHz 单声道 WAV（几十 KB），POST 到本机 `/speech/transcribe`；音频和文本都不经过外网。

识别在 **Bun 后端进程内**完成：通过 `sherpa-onnx-node` 加载 **SenseVoice-Small** int8 ONNX 模型（C++ ONNX Runtime，Windows 预编译二进制），模型不会加载到浏览器里，也不需要 Python。模型在首次转写时才加载并常驻内存（首次约 1 秒，之后通常 0.2 秒左右）。依赖已写入 `stock-server/package.json`，`start_all.*` / `start_server.*` 检测到缺少 `sherpa-onnx-node` 时会自动执行 `bun install`。

**模型不进代码库**：`stock-server/models/` 已写入 `.gitignore`，克隆仓库时不包含模型文件。第一次点击「语音」并结束录音时，后端会自动下载所需模型（约 240 MB，来自 hf-mirror.com），按钮上实时显示下载进度，下载完成后自动转写并缓存；之后的所有识别都完全离线。下载中断时部分文件会保留在 `.part` 中，下次使用会自动重试。

模型默认位于 `stock-server/models/sense-voice-zh-en-ja-ko-yue-2024-07-17`（含 `model.int8.onnx`、`tokens.txt`），可用 `INVEST_SPEECH_MODEL` 覆盖。`GET /speech/status` 返回当前模型路径、是否需要下载及下载进度（`ready` / `needs_download` / `downloading` / `progress`）。

## ⏰ 定时任务

顶部横栏「定时任务」可创建每日任务：填写名称、每日运行时间（本机时区 `HH:MM`）和执行提示词即可。启用后，后端调度器会在每天该时间自动以 headless 模式（`--print --output-format json`）运行一次 CLI，把分析结果保存为一条新的会话（标题形如 `任务名称 · MM-DD`），可在左侧栏打开查看完整过程与结论，也可以在任务面板中「立即运行」或查看最近一次错误。

- 任务与运行记录保存在同一 SQLite 数据库（`scheduled_tasks` / `scheduled_task_runs` 表）。
- 后端未运行期间错过的任务，会在下次启动后补跑一次。
- 自动任务运行时会提示模型不要使用 `AskUserQuestion` 等待交互；单次运行默认超时 30 分钟，可用 `INVEST_TASK_TIMEOUT_MS` 调整。
- 自动任务使用当前长期偏好，并沿用 `.stock` 中的技能、命令、Agent 与 MCP 配置。
- 定时任务运行完成后可通过「定时任务 → 完成通知」或 `.env` 推送提醒（App 关闭时也能收到）：
  - Webhook（每行一个）：企业微信群机器人、钉钉机器人、飞书机器人、Server酱、ntfy、通用 JSON Webhook 自动识别格式
  - Telegram Bot Token + Chat ID
  - 相关环境变量：`INVEST_NOTIFY_WEBHOOKS`、`INVEST_NOTIFY_TELEGRAM_BOT_TOKEN`、`INVEST_NOTIFY_TELEGRAM_CHAT_ID`
  - 前端提供「保存通知设置」「发送测试通知」，后端接口：`GET/PATCH /agent/notifications/config`、`POST /agent/notifications/test`

## 🧭 工作流（Workflows）

推荐用 Markdown + YAML frontmatter（`.stock/workflows/<name>.md`）定义工作流，不需要写代码；也支持纯 YAML（`.yaml` / `.yml`）和高级 JS/TS 脚本（`.js` / `.mjs` / `.cjs` / `.ts`）。

### Markdown 写法（推荐）

最简单的单 Agent 工作流：frontmatter 写元信息，正文就是提示词。

```md
---
name: daily-market-check
description: 每日市场异动检查
argument-hint: "<指数或板块>"
agent: investment-analyst
---
针对 {{args}} 检查今日异动，给出关注要点与主要风险。
```

多步骤/并行工作流用 `steps`，Markdown 正文作为最终输出模板：

```md
---
name: stock-quick-report
description: 并行生成单只股票的技术面与基本面快速简报
argument-hint: "<股票代码或名称>"
agent: investment-analyst
steps:
  - parallel:
      - id: technical
        description: 技术面分析
        prompt: "针对 {{args}} 做技术面与趋势分析"
      - id: fundamental
        description: 基本面分析
        prompt: "针对 {{args}} 做基本面与估值分析"
---
# {{args}} 快速简报

## 技术面
{{technical}}

## 基本面
{{fundamental}}
```

字段说明：

- frontmatter：`name`、`description`、`argument-hint`、`agent`、`model`、`max-turns`、`allowed-tools`
- step：`id`（可省略，自动 `step1`/`step2`…）、`prompt`（必填）、`description`、`agent`、`model`、`max_turns`、`allowed_tools`、`schema`
- `parallel: [ ... ]` 并发执行一组步骤；按顺序写多个 step 则依次执行
- 模板变量：`{{args}}`、`{{argv}}`、`{{workflowName}}`、`{{runId}}`，以及任意 step 的 `id`（也可写 `{{steps.id}}`）
- 纯 YAML 文件直接写上述字段（没有 Markdown 正文）；`schema` 可用于让某个 step 返回结构化结果

### JS/TS 脚本（高级）

脚本默认导出 async 函数，接收上下文对象：

```js
export const meta = { description: '并行分析一只股票' };

export default async function workflow(ctx) {
  ctx.log(`分析 ${ctx.args}`);
  const [technical, fundamental] = await ctx.parallel([
    () => ctx.agent({ prompt: `分析 ${ctx.args} 的技术面` }),
    () => ctx.agent({
      prompt: `分析 ${ctx.args} 的基本面`,
      subagent_type: 'investment-analyst',
    }),
  ]);
  return `## 技术面\n${technical}\n\n## 基本面\n${fundamental}`;
}
```

上下文 API：`ctx.args` / `ctx.argv`、`ctx.agent(options)`（支持 `prompt`、`description`、`agentType`/`subagent_type`、`model`、`maxTurns`、`schema`、`allowedTools`）、`ctx.parallel(tasks, concurrency?)`、`ctx.log(message)`、`ctx.signal`。

每个工作流会自动注册为 `local_workflow` 后台任务，可在「后台任务」面板查看各 Agent 状态、跳过/重试/停止；也可以直接在对话中调用 `Workflow({ name, args })`，或用 `/workflows` 查看列表、`/<name> 参数` 通过斜杠命令触发。仓库内置示例：`.stock/workflows/stock-quick-report.md`。

## 📁 目录结构

- `stock-server/`
  - `terminal/`：PTY + WebSocket 服务与 CLI 参数注入（含 `speech.ts`：Bun 进程内 SenseVoice 推理、首次使用自动下载模型）
  - `lib/`：`.stock` 扩展扫描（catalog / frontmatter）
  - `src/`：StockAssistant CLI 与分析引擎
  - `compat/`：运行时兼容层（环境变量映射、构建宏、原生包 stub）
  - `.env` / `.env.example`：模型配置
  - `start_server.*`：后端启动脚本
- `.stock/`：Agent、Skill、Command、Hook、MCP 扩展定义（仓库根目录，CLI 原生加载）
- `stock-ui/`
  - `src/app/terminal/`：xterm.js 终端页
  - `src/app/stock-chat/`：旧聊天页（后端已移除，仅作参考）
- `start_all.*`：一键启动前后端
- `.tmp/`：本地临时文件（已忽略）

## 📝 说明与限制

- **终端等于命令执行权限**：服务只监听 `127.0.0.1`，不要暴露到公网；`--dangerously-skip-permissions` 会跳过权限确认。
- 一个服务端会话对应一个 CLI 进程；关闭页面只断开连接，会话保留，可从左侧栏重新进入。
- 会话元数据与终端输出持久化到 SQLite；重启后端后会话仍在侧栏。CLI 进程本身不会跨重启存活，重新进入时会重建进程，并在 CLI 会话文件存在时用 `--resume` 恢复上下文。
- `.stock` 的斜杠命令不会注册为 CLI 原生命令；技能通过系统提示 + 按需读取 `SKILL.md` 生效。
- `.stock` 中的技能脚本使用仓库根目录的 `.venv`（终端会把 `.venv` 加入 CLI 子进程 `PATH`）；`quant_tools_server.py` 为纯标准库实现，`market_data_server.py` 复用技能脚本的行情依赖并需要联网。
- 分析引擎需要一个兼容 Anthropic Messages API 的端点；模型是否输出 `thinking` 取决于模型本身。
- 长期偏好在会话创建（CLI 启动）时注入系统提示词；修改偏好后，已运行的会话需新建会话才会应用。
- 后台任务（后台 Bash、后台 Agent、Dream 等）、`Monitor` 流式监控与简化版 `Workflow` 工作流默认启用；后端启动 CLI 时会忽略外部 `STOCK_DISABLE_BACKGROUND_TASKS` 设置。可用 `CC_FEATURE_MONITOR_TOOL=0` / `CC_FEATURE_WORKFLOW_SCRIPTS=0` 单独关闭对应特性。
- 定时任务由后端进程内的调度器执行，后端需保持运行；任务以 headless 模式运行，不占用常驻终端会话。
- 原聊天页 `/chat` 的 `/agent/chat/*` 等接口已随 `server/` 删除，页面仅作历史参考；当前仅保留 `/agent/preferences` 用于长期偏好管理。
