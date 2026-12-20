/**
 * Server connection settings for the web UI / mobile PWA.
 *
 * Defaults to the backend on the same hostname (port 8015). Users can override
 * the base URL and pairing token from the "连接" dialog; both are persisted in
 * localStorage.
 */

const SERVER_URL_KEY = 'stock-assistant-server-url';
const TOKEN_KEY = 'stock-assistant-auth-token';
const DEFAULT_PORT = 8015;

export interface ServerConfig {
  baseUrl: string;
  token: string;
}

function isLocalHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

function normalizeBaseUrl(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) {
    value = `http://${value}`;
  }
  return value.replace(/\/+$/, '');
}

export function isNativePlatform(): boolean {
  if (typeof window === 'undefined') return false;
  const capacitor = (
    window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean };
    }
  ).Capacitor;
  try {
    return capacitor?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}

function defaultBaseUrl(): string {
  if (typeof window === 'undefined') {
    return `http://127.0.0.1:${DEFAULT_PORT}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'https:' : 'http:';
  const { hostname, port } = window.location;
  if (isLocalHostname(hostname)) {
    return `${protocol}//127.0.0.1:${DEFAULT_PORT}`;
  }
  // Angular dev server (port 4200) proxies nothing; point at the backend port.
  // When served by the backend itself or a reverse proxy, reuse the same origin.
  if (port === '4200') {
    return `${protocol}//${hostname}:${DEFAULT_PORT}`;
  }
  return window.location.origin;
}

export function getServerConfig(): ServerConfig {
  let baseUrl = '';
  let token = '';
  try {
    baseUrl = localStorage.getItem(SERVER_URL_KEY) ?? '';
    token = localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    // localStorage may be unavailable in private mode; fall back to defaults.
  }
  const normalized = normalizeBaseUrl(baseUrl);
  return {
    // Native Android/iOS builds have no meaningful default host; the user
    // chooses the backend address in the connection dialog.
    baseUrl: normalized || (isNativePlatform() ? '' : defaultBaseUrl()),
    token: token.trim(),
  };
}

export function getApiBaseUrl(): string {
  return getServerConfig().baseUrl;
}

export function getAuthToken(): string {
  return getServerConfig().token;
}

export function setServerConfig(baseUrl: string, token: string): void {
  try {
    const normalized = normalizeBaseUrl(baseUrl);
    if (normalized) {
      localStorage.setItem(SERVER_URL_KEY, normalized);
    } else {
      localStorage.removeItem(SERVER_URL_KEY);
    }
    const trimmed = token.trim();
    if (trimmed) {
      localStorage.setItem(TOKEN_KEY, trimmed);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Ignore storage failures; the current page reload will just lose input.
  }
}

export function clearServerConfig(): void {
  try {
    localStorage.removeItem(SERVER_URL_KEY);
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Ignore.
  }
}

export function isLocalPage(): boolean {
  if (isNativePlatform()) return false;
  return (
    typeof window !== 'undefined' &&
    isLocalHostname(window.location.hostname)
  );
}

export function withAuthQuery(url: string): string {
  const token = getAuthToken();
  if (!token) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}

export function authHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  const token = getAuthToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const base = getApiBaseUrl();
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/** fetch with the backend base URL and pairing token attached. */
export function apiFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = authHeaders(init.headers);
  return fetch(apiUrl(path), { ...init, headers });
}

export function buildWsUrl(
  path: string,
  params: Record<string, string | number> = {},
): string {
  let base: URL;
  try {
    base = new URL(
      getApiBaseUrl() ||
        defaultBaseUrl() ||
        `http://127.0.0.1:${DEFAULT_PORT}`,
    );
  } catch {
    base = new URL(`http://127.0.0.1:${DEFAULT_PORT}`);
  }
  const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    query.set(key, String(value));
  }
  const token = getAuthToken();
  if (token) query.set('token', token);
  const suffix = query.toString();
  return `${protocol}//${base.host}${path}${suffix ? `?${suffix}` : ''}`;
}

/**
 * On the local desktop page, fetch the pairing token from the loopback-only
 * /auth/token endpoint so the existing desktop experience needs no manual
 * setup. Mobile clients must enter the token in the connection dialog.
 */
export async function ensureServerAuth(): Promise<boolean> {
  if (getAuthToken()) return true;
  if (isNativePlatform() || !isLocalPage()) return false;
  try {
    const response = await fetch(`${getApiBaseUrl()}/auth/token`);
    if (!response.ok) return false;
    const body = (await response.json()) as { token?: unknown };
    if (typeof body.token === 'string' && body.token.trim()) {
      setServerConfig(getApiBaseUrl(), body.token.trim());
      return true;
    }
  } catch {
    // Backend unavailable; API calls will surface the connection error.
  }
  return false;
}
