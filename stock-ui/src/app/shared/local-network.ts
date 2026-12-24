import { Capacitor, registerPlugin } from '@capacitor/core';
import { isNativePlatform } from './server-config';

interface LocalNetworkPlugin {
  requestPermission(): Promise<{ granted?: boolean }>;
}

const LocalNetwork = registerPlugin<LocalNetworkPlugin>('LocalNetwork');

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

/** 判断地址是否属于局域网/私有网段（Android 17+ 访问这些地址需要权限）。 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopback(host)) return false;
  if (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return true;
  }
  if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return true;
  if (!host.includes('.')) return true;
  return /\.(local|lan|home\.arpa)$/.test(host);
}

function needsLocalNetworkPermission(baseUrl: string): boolean {
  try {
    return isPrivateHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Android 17+ 访问局域网地址前需要 ACCESS_LOCAL_NETWORK 运行时权限；
 * 外网地址（如 Tailscale Funnel）或非 Android 环境直接放行。
 */
export async function ensureLocalNetworkPermission(
  baseUrl: string,
): Promise<boolean> {
  if (!isNativePlatform()) return true;
  if (!needsLocalNetworkPermission(baseUrl)) return true;
  try {
    if (!Capacitor.isPluginAvailable('LocalNetwork')) return true;
    const result = await LocalNetwork.requestPermission();
    return result?.granted !== false;
  } catch {
    // 旧版 APK 无此插件时不影响正常流程。
    return true;
  }
}
