import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  apiFetch,
  apiUrl,
  getApiBaseUrl,
  getAuthToken,
  isNativePlatform,
  withAuthQuery,
} from './server-config';

interface AppVersionInfo {
  versionCode: number;
  versionName: string;
}

interface AppUpdaterPlugin {
  getInfo(): Promise<AppVersionInfo>;
  installUpdate(options: {
    url: string;
    versionName?: string;
  }): Promise<{ downloadId?: number }>;
}

export interface PendingAppUpdate {
  versionCode: number;
  versionName: string;
  currentVersionName: string;
  downloadUrl: string;
  size?: number;
  builtAt?: string;
}

const AppUpdater = registerPlugin<AppUpdaterPlugin>('AppUpdater');

function isUpdaterAvailable(): boolean {
  try {
    return isNativePlatform() && Capacitor.isPluginAvailable('AppUpdater');
  } catch {
    return false;
  }
}

/** Reads the Android package version through the native AppUpdater plugin. */
export async function getNativeAppInfo(): Promise<AppVersionInfo | null> {
  if (!isUpdaterAvailable()) return null;
  try {
    const info = await AppUpdater.getInfo();
    return {
      versionCode: Number(info?.versionCode ?? 0),
      versionName: String(info?.versionName ?? ''),
    };
  } catch {
    return null;
  }
}

/**
 * Asks the configured backend for the latest APK metadata and returns an
 * update descriptor when the server has a newer versionCode.
 */
export async function checkForAppUpdate(): Promise<PendingAppUpdate | null> {
  if (!isUpdaterAvailable()) return null;
  if (!getApiBaseUrl() || !getAuthToken()) return null;

  const current = await getNativeAppInfo();
  if (!current) return null;

  let response: Response;
  try {
    response = await apiFetch('/app/update');
  } catch {
    return null;
  }
  if (!response.ok) return null;

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const record = payload as Record<string, unknown> | null;
  if (!record) return null;
  const versionCode = Number(record['versionCode']);
  const apkUrl = typeof record['apkUrl'] === 'string' ? record['apkUrl'] : '';
  if (!Number.isFinite(versionCode) || !apkUrl) return null;
  if (versionCode <= current.versionCode) return null;

  const size = Number(record['size']);
  return {
    versionCode,
    versionName:
      typeof record['versionName'] === 'string'
        ? record['versionName']
        : String(versionCode),
    currentVersionName: current.versionName || String(current.versionCode),
    downloadUrl: withAuthQuery(apiUrl(apkUrl)),
    size: Number.isFinite(size) && size > 0 ? size : undefined,
    builtAt:
      typeof record['builtAt'] === 'string' ? record['builtAt'] : undefined,
  };
}

/** Starts downloading the APK with Android DownloadManager and opens the installer. */
export async function installNativeUpdate(
  downloadUrl: string,
  versionName: string,
): Promise<void> {
  if (!isUpdaterAvailable()) {
    throw new Error('当前环境不支持应用内更新');
  }
  await AppUpdater.installUpdate({ url: downloadUrl, versionName });
}
