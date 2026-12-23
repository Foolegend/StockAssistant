import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const root = process.cwd();
const androidDir = join(root, 'android');
if (!existsSync(androidDir)) {
  console.error('未找到 android 平台目录，请先在 stock-ui 执行：npx cap add android');
  process.exit(1);
}

const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
const sdkCandidates = [
  process.env.ANDROID_HOME,
  process.env.ANDROID_SDK_ROOT,
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
  join(home, 'Android', 'Sdk'),
  join(home, 'Library', 'Android', 'sdk'),
  '/opt/android-sdk',
  '/usr/lib/android-sdk',
].filter(Boolean);
const sdk = sdkCandidates.find((candidate) =>
  existsSync(candidate),
);
if (!sdk) {
  console.error(
    [
      '未找到 Android SDK。',
      '请安装 Android Studio（或 Android SDK Command-line Tools），然后：',
      '  Linux/macOS: export ANDROID_HOME="$HOME/Android/Sdk"',
      '  Windows PowerShell: $env:ANDROID_HOME = "D:\\Android\\android-sdk"',
      '或直接运行 npm run cap:open 在 Android Studio 中打开 android 工程并构建 APK。',
    ].join('\n'),
  );
  process.exit(1);
}

const jdkCandidates = [
  process.env.JAVA_HOME,
  join(home, '.local', 'share', 'jdk21'),
  join(home, '.jdks'),
  '/usr/lib/jvm/java-21-openjdk-amd64',
  '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
  process.env.ProgramFiles && join(process.env.ProgramFiles, 'Android', 'Android Studio', 'jbr'),
].filter(Boolean);
const javacName = process.platform === 'win32' ? 'javac.exe' : 'javac';
const javaHome = jdkCandidates.find((candidate) =>
  existsSync(join(candidate, 'bin', javacName)),
);
if (!javaHome) {
  console.error(
    [
      '未找到完整 JDK（需要 javac，Java 21）。',
      '请安装 JDK 21，并设置 JAVA_HOME，例如：',
      '  Linux/macOS: export JAVA_HOME="$HOME/.local/share/jdk21"',
      '  Windows PowerShell: $env:JAVA_HOME = "D:\\Program Files\\java\\jdk-21"',
    ].join('\n'),
  );
  process.exit(1);
}

const gradlew = process.platform === 'win32'
  ? join(androidDir, 'gradlew.bat')
  : join(androidDir, 'gradlew');

// Every command-line build gets a monotonically increasing versionCode
// (seconds since 2020-01-01) so the installed app can detect a newer APK.
const now = new Date();
const versionCode = Math.floor(
  (now.getTime() - Date.UTC(2020, 0, 1)) / 1000,
);
const pad = (value) => String(value).padStart(2, '0');
const versionName = `1.0.${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
  now.getDate(),
)}.${pad(now.getHours())}${pad(now.getMinutes())}`;

const result = spawnSync(
  gradlew,
  [
    'assembleDebug',
    `-PstockVersionCode=${versionCode}`,
    `-PstockVersionName=${versionName}`,
  ],
  {
    cwd: androidDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      JAVA_HOME: javaHome,
      PATH: `${join(javaHome, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      ANDROID_HOME: sdk,
      ANDROID_SDK_ROOT: sdk,
    },
  },
);
if (result.error) {
  console.error(`Gradle 启动失败: ${result.error.message}`);
}
if (result.status === 0) {
  const apkPath = join(
    androidDir,
    'app',
    'build',
    'outputs',
    'apk',
    'debug',
    'app-debug.apk',
  );
  const repoRoot = resolve(root, '..');
  const outApkDir = join(repoRoot, 'out', 'apk');
  const publishedApk = join(outApkDir, 'StockAssistant-debug.apk');
  const metaPath = join(outApkDir, 'StockAssistant-update.json');
  mkdirSync(outApkDir, { recursive: true });
  copyFileSync(apkPath, publishedApk);
  const bytes = readFileSync(publishedApk);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const meta = {
    versionCode,
    versionName,
    apkPath: 'out/apk/StockAssistant-debug.apk',
    size: statSync(publishedApk).size,
    sha256,
    builtAt: now.toISOString(),
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  console.log(`\nDebug APK: ${apkPath}`);
  console.log(`已发布更新包: ${publishedApk}`);
  console.log(`更新元数据: ${metaPath}`);
  console.log(`版本: ${versionName} (versionCode=${versionCode})`);
}
process.exit(result.status ?? 1);
