import * as SecureStore from 'expo-secure-store';
import { ServerConfig } from '../types/server';

const CONFIG_KEY = 's_server_config';
const TOKEN_KEY = 's_server_token';

export async function getConfig(): Promise<ServerConfig | null> {
  const raw = await SecureStore.getItemAsync(CONFIG_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function saveConfig(config: ServerConfig): Promise<void> {
  await SecureStore.setItemAsync(CONFIG_KEY, JSON.stringify(config));
}

export async function getToken(): Promise<string | null> {
  return SecureStore.getItemAsync(TOKEN_KEY);
}

export async function saveToken(token: string): Promise<void> {
  await SecureStore.setItemAsync(TOKEN_KEY, token);
}

export async function clearToken(): Promise<void> {
  await SecureStore.deleteItemAsync(TOKEN_KEY);
}

export async function clearAll(): Promise<void> {
  await SecureStore.deleteItemAsync(CONFIG_KEY);
  await SecureStore.deleteItemAsync(TOKEN_KEY);
}

export function buildUrl(config: ServerConfig, path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `http://${config.host}:${config.port}${cleanPath}`;
}

/**
 * Login by POSTing the 6-digit code.
 *
 * Sends `Accept: application/json` so S-Server 0.1.2+ returns:
 *   { "ok": true, "token": "...", "next": "/" }
 * On S-Server 0.1.1 (which ignores the Accept header), falls back to
 * detecting success from the followed-redirect HTML body.
 *
 * Also treats HTTP 405 from /__login as "server has --no-auth" and succeeds.
 */
export async function login(
  config: ServerConfig,
  code: string
): Promise<{ ok: boolean; token?: string | null; error?: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', buildUrl(config, '/__login'));
    xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.timeout = 10000;

    xhr.onload = () => {
      const body = xhr.responseText || '';

      // --no-auth server: /__login isn't handled, POST gets 405
      if (xhr.status === 405) {
        resolve({ ok: true, token: null });
        return;
      }

      // 0.1.2+ JSON response
      if ((xhr.getResponseHeader('content-type') || '').includes('application/json')) {
        try {
          const data = JSON.parse(body);
          if (data.ok) {
            if (data.token) saveToken(data.token);
            resolve({ ok: true, token: data.token || null });
          } else {
            resolve({ ok: false, error: data.error || 'Login failed' });
          }
          return;
        } catch {
          // fall through to HTML handling
        }
      }

      // 0.1.1 fallback: redirect followed to listing or login page
      if (body.includes('Too many attempts')) {
        resolve({ ok: false, error: 'Too many attempts — wait 60s' });
        return;
      }
      if (body.includes('Sign in — S-Server') || body.includes('Incorrect code')) {
        resolve({ ok: false, error: 'Login rejected — check the 6-digit code' });
        return;
      }
      if (xhr.status === 200 && body.includes('Index of')) {
        resolve({ ok: true, token: null });
        return;
      }
      if (xhr.status === 301 || xhr.status === 302 || xhr.status === 303) {
        resolve({ ok: true, token: null });
        return;
      }
      resolve({ ok: false, error: `Unexpected response (HTTP ${xhr.status})` });
    };

    xhr.onerror = () =>
      resolve({ ok: false, error: 'Network error — check IP and port' });
    xhr.ontimeout = () =>
      resolve({ ok: false, error: 'Connection timed out' });

    xhr.send(`code=${encodeURIComponent(code)}`);
  });
}

/**
 * Auth headers for direct media requests (expo-image, expo-video, fetch).
 * Returns empty object when no token is stored (0.1.1 / --no-auth).
 */
export async function getAuthHeaders(): Promise<Record<string, string>> {
  const token = await getToken();
  if (!token) return {};
  return {
    Cookie: `s_auth=${token}`,
    Authorization: `Bearer ${token}`,
  };
}

export async function fetchListingHtml(
  config: ServerConfig,
  path: string = '/'
): Promise<string> {
  const headers = await getAuthHeaders();
  const response = await fetch(buildUrl(config, path), {
    credentials: 'include',
    headers,
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error('Session invalid — please reconnect');
  }

  const html = await response.text();
  if (html.includes('Sign in — S-Server')) {
    throw new Error('Session expired — please reconnect');
  }
  return html;
}

export async function logout(config: ServerConfig): Promise<void> {
  try {
    const headers = await getAuthHeaders();
    await fetch(buildUrl(config, '/__logout'), {
      method: 'POST',
      credentials: 'include',
      headers,
    });
  } catch {
    // ignore — local cleanup still happens
  }
}