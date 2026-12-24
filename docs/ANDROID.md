# 📦 Android App（Capacitor）

`stock-ui` 已集成 Capacitor Android 工程（[capacitor.config.ts](../stock-ui/capacitor.config.ts)、[android/](../stock-ui/android/)），可以把同一套前端打包成 APK。

## 环境要求

- Node.js 24+（Capacitor CLI 要求；仓库启动脚本自动准备的 Node 26 可用：`export PATH="$HOME/.local/share/stockassistant-node/v26.13.1/bin:$PATH"`）
- JDK 21（需要完整 JDK，包含 `javac`；设置 `JAVA_HOME`）
- Android SDK：平台 `android-37.0` + build-tools `37.0.0`（工程 `compileSdk = 37`）
  - 用 Android SDK Command-line Tools 安装：
    ```bash
    sdkmanager "platforms;android-37.0" "build-tools;37.0.0"
    ```
  - 或安装 Android Studio 后用其 SDK Manager 安装对应版本

## 命令行打 Debug APK（推荐）

Windows PowerShell：

```powershell
cd stock-ui
npm install
$env:ANDROID_HOME = "D:\Android\android-sdk"
$env:JAVA_HOME = "D:\Program Files\java\jdk-21.0.8"   # 以本机实际 JDK 21 目录为准
npm run cap:build:android
```

Windows Git Bash：

```bash
cd stock-ui
npm install
ANDROID_HOME="D:/Android/android-sdk" \
JAVA_HOME="D:/Program Files/java/jdk-21.0.8" \
npm run cap:build:android
```

Linux / macOS：

```bash
cd stock-ui
npm install
export ANDROID_HOME="$HOME/Android/Sdk"
export JAVA_HOME="$HOME/.local/share/jdk21"
npm run cap:build:android
```

`npm run cap:build:android` 已包含 `npm run build && npx cap sync android`，所以上面不再单独列 `cap:sync`；需要单独同步前端资源时再执行 `npm run cap:sync`。

输出文件：`stock-ui/android/app/build/outputs/apk/debug/app-debug.apk`（约 5 MB）。  
`npm run cap:build:android` 还会自动生成递增的 `versionCode` / `versionName`，并把构建结果发布到：

- `out/apk/StockAssistant-debug.apk`（供 App 下载更新 / 浏览器下载）
- `out/apk/StockAssistant-update.json`（供后端 `/app/update` 返回版本信息）

也可以 `npm run cap:open` 用 Android Studio 打开工程，再通过 `Build > Build Bundle(s) / APK(s) > Build APK(s)` 构建（Android Studio 构建不会自动递增版本号，也不写更新元数据，正式发布更新请用命令行脚本）。

## 构建常见问题

| 现象 | 处理 |
|------|------|
| `未找到 Android SDK` | 设置 `ANDROID_HOME`（Windows 也支持自动探测 `%LOCALAPPDATA%\Android\Sdk`） |
| `未找到完整 JDK（需要 javac）` | 安装 JDK 21，并把 `JAVA_HOME` 指向 JDK 21；不要用 JDK 8/17，也不要指向只有 JRE 的目录 |
| Gradle 下载失败 / `zip END header not found` | Gradle wrapper 下载被截断；删除 `~/.gradle/wrapper/dists/gradle-9.8.2-bin/*/gradle-9.8.2-bin.zip` 后重试，或手动把完整的 `gradle-9.8.2-bin.zip` 放入 wrapper 对应 hash 目录 |
| Windows 下 `gradlew.bat` 无法执行 | 构建脚本已用 shell 兼容 Windows；若仍失败，在 `stock-ui/android` 目录手动执行 `gradlew.bat assembleDebug`（先设置 `JAVA_HOME`/`ANDROID_HOME`） |
| 改了前端代码后 App 没变化 | 重新执行 `npm run cap:sync` 再打包 |

## 安装到手机

1. **启动电脑后端并开放局域网**：`bash start_all.sh`（Windows 用 `.\start_all.ps1`）启动时选择 `2`（仅手机/局域网）或 `3`（两者都可），记下打印的局域网地址，例如 `http://192.168.0.119:8015`。
2. **获取 APK**（任选一种）：
   - **USB 调试安装**：手机开启 USB 调试并连电脑，执行 `adb install -r stock-ui/android/app/build/outputs/apk/debug/app-debug.apk`。
   - **通过后端下载**：把 APK 复制到 `out/apk/StockAssistant-debug.apk`，手机浏览器打开
     `http://电脑IP:8015/files/out/apk/StockAssistant-debug.apk?token=<配对令牌>`
     （令牌在 `stock-server/data/terminal-token.txt`，或在电脑浏览器顶部「连接」中复制）。
   - 也可以用数据线、微信/QQ 文件传输等方式把 APK 传到手机。
3. **手机上安装**：打开 APK，按提示允许「安装未知应用」后安装。
4. **连接后端**：首次打开 App 会弹出「服务器连接」，填写电脑局域网地址（如 `http://192.168.0.119:8015`）和配对令牌；电脑和手机需在同一 Wi-Fi，若连不上检查电脑防火墙是否允许 8015 端口。需要在外网访问时见 [REMOTE.md](REMOTE.md)（Tailscale Funnel）。

## 应用内自动更新

1. 在电脑上重新执行 `npm run cap:build:android`。脚本会自动提升版本号并更新 `out/apk/StockAssistant-debug.apk` 与 `out/apk/StockAssistant-update.json`（后端无需重启，每次请求实时读取元数据）。
2. 手机上重新打开 App（或杀掉后台后重开）。App 会在连上后端后请求 `GET /app/update`，发现服务端 `versionCode` 更大时弹出「发现新版本」。
3. 点击「立即下载并安装」，App 会通过系统 DownloadManager 下载 APK，下载完成后自动拉起系统安装界面，点击「安装」即可覆盖升级。
4. 首次更新时 Android 会跳转到「安装未知应用」设置页：打开允许后返回 App，再点一次「立即下载并安装」即可。
5. 更新要求新旧 APK 使用同一签名。构建脚本默认优先使用固定签名：`~/.stockassistant/android/stockassistant.keystore`，凭据在同目录的 `keystore.properties`（均在仓库外，不会提交到 git）。签名私钥不会自动同步到其他机器，需要在其他机器上手动放置同一份文件（整个目录复制到相同的 `~/.stockassistant/android/` 路径，Windows 为 `%USERPROFILE%\.stockassistant\android\`）：
   ```bash
   scp -r ~/.stockassistant/android user@other-machine:~/.stockassistant/
   ```
   `keystore.properties` 里的 `storeFile` 使用相对路径，因此目录放到相同位置即可生效。注意妥善备份，丢失私钥后已安装的 App 将无法再覆盖升级。若换机器时未放置该目录，会回退到默认 debug 签名，此时与之前固定签名的包无法覆盖安装。首次切换到固定签名前安装的旧版需要先卸载一次。自动更新只对 Android App 生效，浏览器 PWA 仍走页面刷新 / Service Worker。

## 说明

- Android 工程已开启 `http` scheme 与明文 HTTP（用于局域网后端）、已声明 `RECORD_AUDIO` 权限（语音输入）、`REQUEST_INSTALL_PACKAGES` 权限（应用内更新）与 `ACCESS_LOCAL_NETWORK` 权限（Android 17+ 访问局域网地址），并替换了应用图标与启动页
- 已适配 edge-to-edge 安全区域：`MainActivity` 用 `WindowInsetsCompat` 原生给根视图加系统栏 padding（`SystemBars.insetsHandling = disable` 避免重复处理），同时 CSS 使用 `env/var(--safe-area-inset-*)` 兜底，手机顶部菜单按钮、侧栏和输入区不会被状态栏/手势栏遮挡
- WebView 资源在 `npm run cap:sync` 时自动复制；`android/app/src/main/assets/public` 和 `capacitor.config.json` 已在 `.gitignore`
- Debug APK 优先使用固定签名 keystore（`~/.stockassistant/android/keystore.properties` 配置），仅用于自用测试；未配置时回退默认 debug 签名。正式分发需配置签名 keystore 后执行 `assembleRelease`
- 要求 Android 8.0+（`minSdk 26`）；App 需要能访问电脑上的后端服务
