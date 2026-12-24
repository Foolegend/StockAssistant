# 🌍 外网访问（Tailscale Funnel）

默认情况下 StockAssistant 只在本机 / 局域网可用。需要在外网（手机流量、其他 Wi-Fi）通过 App 访问本机后端时，推荐使用 **Tailscale Funnel**：在电脑上建立 HTTPS 外网地址，转发到本机 `127.0.0.1:8015`。手机端不需要安装 Tailscale，App 里填写外网地址和配对令牌即可。

> 外网地址等价于把本机终端暴露到公网（虽然接口仍校验配对令牌）。请妥善保管配对令牌，不要在 HTTPS 之外的通道远程访问。

## 1. 在电脑上安装并登录 Tailscale

- Windows：`winget install Tailscale.Tailscale`，或从 <https://tailscale.com/download/windows> 安装
- macOS：从 <https://tailscale.com/download/mac> 安装，或 `brew install tailscale`
- Linux：按 <https://tailscale.com/download/linux> 安装

安装后在客户端登录，或命令行执行：

```bash
tailscale up
```

> **自动安装**：如果跳过这一步直接运行下一步，`remote-access` 脚本检测不到 Tailscale 时会在交互式终端询问是否自动安装：
> - Windows：通过 `winget install Tailscale.Tailscale` 安装（可能弹出管理员授权）
> - Linux：执行 Tailscale 官方安装脚本（需要 sudo）
> - macOS：通过 Homebrew 安装（`brew install --cask tailscale`）
>
> 安装完成后脚本仍会继续执行 `tailscale up` 登录与开启 Funnel。设置 `INVEST_TAILSCALE_AUTO_INSTALL=1` 可自动同意安装，设置为 `0` 可跳过询问。

首次使用 Funnel 需要在 Tailscale 管理后台启用 **HTTPS** 与 **Funnel**（命令行首次执行 `tailscale funnel` 时也会给出启用提示/链接）。

## 2. 开启外网访问

先按平时方式启动后端（`.\start_all.ps1` 或 `bash ./start_all.sh`），然后任选一种方式：

**方式 A：单独运行远程访问脚本**

Windows：

```powershell
.\scripts\remote-access.ps1
```

Linux / macOS：

```bash
bash scripts/remote-access.sh
```

脚本会执行 `tailscale funnel --bg 8015`，并把获得的外网地址写入 `stock-server/data/public-url.txt`，输出类似：

```text
✅ 外网访问已开启：https://your-pc.tailxxxx.ts.net
```

**方式 B：随一键启动自动开启**

`start_all` 在后端就绪后会询问「是否开启外网访问（Tailscale Funnel）？[y/N]」，输入 `y` 即会开始，未安装 Tailscale 时继续提示自动安装。也可以跳过询问：

Windows PowerShell：

```powershell
$env:INVEST_REMOTE_ACCESS = "1"   # 设为 "0" 跳过询问且不开启
.\start_all.ps1
```

Linux / macOS：

```bash
INVEST_REMOTE_ACCESS=1 bash ./start_all.sh   # 设为 0 跳过询问且不开启
```

后端会在每次 `/auth/token` 请求时读取外网地址，无需重启。

## 3. 在 App 中连接

1. 在电脑浏览器打开 StockAssistant，点击顶部「连接」，在弹窗中可以看到：
   - **外网地址（Tailscale Funnel）** 及其「复制」按钮
   - 当前配对令牌（或从 `stock-server/data/terminal-token.txt` 读取）
2. 在手机 App 的「服务器连接」中填写：
   - 服务器地址：`https://your-pc.tailxxxx.ts.net`
   - 配对令牌：上面复制的令牌
3. 保存后，手机在外网（移动网络、其他 Wi-Fi）也可以直接访问后端。

也可以通过浏览器在电脑/手机打开该 HTTPS 地址使用 PWA。

## 4. 查看与关闭

```powershell
.\scripts\remote-access.ps1 status   # 查看 Funnel 状态与已记录的外网地址
.\scripts\remote-access.ps1 stop     # 关闭外网访问（tailscale funnel reset）
```

Linux / macOS 对应 `bash scripts/remote-access.sh status|stop`。

## 5. 常见问题

| 现象 | 处理 |
|------|------|
| `未找到 Tailscale CLI` | 交互式运行 `remote-access` 脚本并按提示自动安装，或手动安装后重新打开终端 |
| Linux 自动安装提示需要密码/权限 | 运行脚本时允许 sudo 提权；或先手动执行官方安装脚本 |
| `tailscale up` 卡住/失败 | 打开 Tailscale 客户端登录账号后再试 |
| Funnel 开启失败，提示未启用 HTTPS/Funnel | 在 Tailscale 管理后台开启 HTTPS 与 Funnel 后重试 |
| 手机无法访问外网地址 | 先在电脑上执行 `.\scripts\remote-access.ps1 status`，确认 Funnel 正常；再在手机浏览器打开该 HTTPS 地址验证 |
| 端口/监听 | Funnel 转发到本机 `127.0.0.1:8015`，后端可保持默认的仅本机/局域网监听；若改了 `INVEST_SERVER_PORT`，运行脚本时传 `-Port <端口>`（bash：`bash scripts/remote-access.sh start <端口>`） |

## 6. 使用其他隧道（可选）

服务端也支持通过环境变量指定任意公网 HTTPS 地址（Cloudflare Tunnel、frp、自建反代等）：

```powershell
$env:INVEST_PUBLIC_URL = "https://stock.example.com"
.\start_all.ps1
```

```bash
export INVEST_PUBLIC_URL="https://stock.example.com"
bash ./start_all.sh
```

也可以直接写入 `stock-server/data/public-url.txt`（后端每次请求实时读取）。

配置后，电脑端「连接」弹窗同样会展示该外网地址供手机 App 复制使用；其余应用内更新、令牌校验等机制不变。
