import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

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
      '  export ANDROID_HOME="$HOME/Android/Sdk"',
      '  export PATH="$ANDROID_HOME/platform-tools:$PATH"',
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
].filter(Boolean);
const javacName = process.platform === 'win32' ? 'javac.exe' : 'javac';
const javaHome = jdkCandidates.find((candidate) =>
  existsSync(join(candidate, 'bin', javacName)),
);
if (!javaHome) {
  console.error(
    [
      '未找到完整 JDK（需要 javac）。',
      '请安装 JDK 21，并设置 JAVA_HOME，例如：',
      '  export JAVA_HOME="$HOME/.local/share/jdk21"',
      '  export PATH="$JAVA_HOME/bin:$PATH"',
    ].join('\n'),
  );
  process.exit(1);
}

const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
const result = spawnSync(gradlew, ['assembleDebug'], {
  cwd: androidDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    JAVA_HOME: javaHome,
    PATH: `${join(javaHome, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
  },
});
if (result.status === 0) {
  console.log(
    `\nDebug APK: ${join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')}`,
  );
}
process.exit(result.status ?? 1);
