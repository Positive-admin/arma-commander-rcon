import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: unknown;
    __ARMA_TAURI_FETCH_PATCHED__?: boolean;
  }
}

const VALID_UPDATE_CHANNELS = new Set([
  'arma:update-available',
  'arma:update-not-available',
  'arma:download-progress',
  'arma:update-downloaded',
  'arma:update-error',
]);

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function headersToPlainObject(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k] = v;
    });
  } else if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      out[k] = v;
    }
  } else {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined && v !== null) {
        out[k] = String(v);
      }
    }
  }
  return out;
}

interface NativeHttpResponsePayload {
  status: number;
  statusText: string;
  headers: [string, string][];
  bodyText?: string | null;
  bodyBase64?: string | null;
}

/**
 * Routes cross-origin HTTP(S) `window.fetch` calls through Tauri 2's native Rust `reqwest`
 * command (`arma_native_http_fetch`). This completely eliminates WebView2 CORS failures
 * (`Origin: http://tauri.localhost` rejected by older v1.0.x Control Servers) and allows
 * Arma Commander 2.0 to talk to ANY server version immediately.
 *
 * CRITICAL: Tauri 2 on Windows executes `invoke()` itself via `window.fetch('http://ipc.localhost/...')`.
 * We MUST ALWAYS bypass `ipc.localhost`, `tauri.localhost`, `asset.localhost`, and `*.localhost`
 * straight to `originalFetch` to prevent infinite recursion.
 */
function installNativeFetchProxy(): void {
  if (typeof window === 'undefined' || window.__ARMA_TAURI_FETCH_PATCHED__) return;
  const originalFetch = window.fetch.bind(window);
  window.__ARMA_TAURI_FETCH_PATCHED__ = true;

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;

    // Keep Tauri internal IPC (`http://ipc.localhost/...`), local app assets, and non-HTTP schemes on native WebView2 fetch
    if (!/^https?:\/\//i.test(rawUrl)) {
      return originalFetch(input, init);
    }

    try {
      const parsed = new URL(rawUrl);
      const hostLower = parsed.hostname.toLowerCase();
      if (
        hostLower === 'ipc.localhost' ||
        hostLower === 'tauri.localhost' ||
        hostLower === 'asset.localhost' ||
        hostLower.endsWith('.localhost') ||
        parsed.origin === window.location.origin
      ) {
        return originalFetch(input, init);
      }
    } catch {
      return originalFetch(input, init);
    }

    if (init?.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const method = (
      init?.method ||
      (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET') ||
      'GET'
    ).toUpperCase();

    const mergedHeaders: Record<string, string> = {};
    if (typeof input !== 'string' && !(input instanceof URL)) {
      Object.assign(mergedHeaders, headersToPlainObject(input.headers));
    }
    Object.assign(mergedHeaders, headersToPlainObject(init?.headers));

    let bodyText: string | null = null;
    let bodyBase64: string | null = null;

    const rawBody = init?.body;
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof FormData !== 'undefined' && rawBody instanceof FormData) {
        // Encode multipart/form-data cleanly using browser's native Response serializer
        const multipartResp = new Response(rawBody);
        const ct = multipartResp.headers.get('content-type');
        if (ct) {
          delete mergedHeaders['Content-Type'];
          delete mergedHeaders['content-type'];
          mergedHeaders['Content-Type'] = ct;
        }
        const ab = await multipartResp.arrayBuffer();
        bodyBase64 = uint8ToBase64(new Uint8Array(ab));
      } else if (typeof rawBody === 'string') {
        bodyText = rawBody;
      } else if (rawBody instanceof URLSearchParams) {
        bodyText = rawBody.toString();
      } else if (rawBody instanceof Uint8Array) {
        bodyBase64 = uint8ToBase64(rawBody);
      } else if (rawBody instanceof ArrayBuffer) {
        bodyBase64 = uint8ToBase64(new Uint8Array(rawBody));
      } else if (typeof Blob !== 'undefined' && rawBody instanceof Blob) {
        const ab = await rawBody.arrayBuffer();
        bodyBase64 = uint8ToBase64(new Uint8Array(ab));
      } else {
        bodyText = String(rawBody);
      }
    }

    const isLongTransfer =
      /\/api\/updates\/upload|\/api\/cloud-backup|\/api\/mysql\/mutate/i.test(rawUrl) &&
      (Boolean(bodyBase64) || /exportDatabaseSqlDump|batchImportDossiers|optimizeDatabaseTables/i.test(bodyText || ''));

    const invokePromise = invoke<NativeHttpResponsePayload>('arma_native_http_fetch', {
      req: {
        url: rawUrl,
        method,
        headers: mergedHeaders,
        bodyText,
        bodyBase64,
        timeoutMs: isLongTransfer ? 180000 : 30000,
      },
    }).catch((err: unknown) => {
      if (err instanceof Error) throw err;
      throw new Error(typeof err === 'string' && err.trim() ? err : 'Ошибка HTTP-запроса');
    });

    const signal = init?.signal;
    const nativeResp = await (signal
      ? new Promise<NativeHttpResponsePayload>((resolve, reject) => {
          if (signal.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
            return;
          }
          const onAbort = () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          invokePromise.then(
            (val) => {
              signal.removeEventListener('abort', onAbort);
              resolve(val);
            },
            (err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            }
          );
        })
      : invokePromise);

    const respHeaders = new Headers();
    for (const [k, v] of nativeResp.headers || []) {
      try {
        respHeaders.append(k, v);
      } catch {
        // ignore forbidden header names
      }
    }

    const status = nativeResp.status || 200;
    const isNullBodyStatus = status === 204 || status === 205 || status === 304;
    let respBody: BodyInit | null = null;
    if (!isNullBodyStatus) {
      if (typeof nativeResp.bodyText === 'string') {
        respBody = nativeResp.bodyText;
      } else if (nativeResp.bodyBase64) {
        respBody = base64ToUint8(nativeResp.bodyBase64).buffer as ArrayBuffer;
      } else {
        respBody = '';
      }
    }
    return new Response(respBody, {
      status,
      statusText: nativeResp.statusText || '',
      headers: respHeaders,
    });
  };
}

/**
 * Installs a drop-in compatibility bridge on `window.electronAPI` backed by
 * Tauri 2 native Rust commands (`src-tauri/src/lib.rs`) so 100% of existing
 * UI components (tray, Windows registry autostart, updater, external links,
 * memory trim, client isolation) work identically without Electron.
 */
export function installTauriDesktopBridge(): void {
  if (!isTauriRuntime()) return;
  installNativeFetchProxy();

  const win = window as Window & { electronAPI?: any };
  if (win.electronAPI && win.electronAPI.isTauriBridge) return;

  const appVersion =
    typeof __APP_VERSION__ !== 'undefined' ? String(__APP_VERSION__) : '2.0.0';

  const isAndroidUa =
    typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent || '');

  win.electronAPI = {
    isElectron: true,
    isTauriBridge: true,
    isMobile: isAndroidUa,
    runtime: isAndroidUa ? 'tauri-2-android' : 'tauri-2-rust',
    platform: isAndroidUa ? 'android' : 'win32',
    version: appVersion,
    electronVersion: isAndroidUa ? 'Tauri 2 (Android WebView + Rust)' : 'Tauri 2 (WebView2 + Rust)',

    getAppVersion: () => invoke<string>('arma_get_app_version'),
    getAppMode: () => invoke('arma_get_app_mode'),

    setMinimizeToTray: (enabled: boolean) =>
      invoke('arma_set_minimize_to_tray', { enabled: Boolean(enabled) }),
    getMinimizeToTray: () => invoke('arma_get_minimize_to_tray'),
    hideToTrayNow: () => invoke('arma_hide_to_tray_now'),
    trimMemory: () => invoke('arma_trim_memory'),

    setAutoStart: (enabled: boolean) =>
      invoke('arma_set_auto_start', { enabled: Boolean(enabled) }),
    getAutoStart: () => invoke('arma_get_auto_start'),
    getLaunchSettings: () => invoke('arma_get_launch_settings'),
    setLaunchSettings: (settings: unknown) =>
      invoke('arma_set_launch_settings', { payload: (settings as Record<string, unknown>) || {} }),

    getUserRole: () => invoke<string>('arma_get_user_role'),
    updateUserRole: (newRole: string) =>
      invoke('arma_update_user_role', { newRole: String(newRole || 'admin') }),

    getUpdaterCapabilities: () => invoke('arma_get_updater_capabilities'),
    setUpdateUrl: (url: string) =>
      invoke('arma_set_update_url', { updateUrl: String(url || '') }),
    checkForUpdates: (url?: string, fallbackUrl?: string) =>
      invoke('arma_check_for_updates', {
        updateUrl: url || null,
        fallbackUrl: fallbackUrl || null,
      }),
    downloadUpdate: (url?: string, fallbackUrl?: string) =>
      invoke('arma_download_update', {
        updateUrl: url || null,
        fallbackUrl: fallbackUrl || null,
      }),
    installUpdate: () => invoke('arma_install_update'),

    onUpdateEvent: (() => {
      const activeUnlisteners = new Map<string, () => void>();
      return (channel: string, callback: (...args: any[]) => void) => {
        if (!VALID_UPDATE_CHANNELS.has(channel) || typeof callback !== 'function') {
          return () => {};
        }
        const prevUnlisten = activeUnlisteners.get(channel);
        if (prevUnlisten) {
          try { prevUnlisten(); } catch {}
          activeUnlisteners.delete(channel);
        }
        let cancelled = false;
        void listen(channel, (event) => {
          if (!cancelled) callback(event.payload);
        }).then((unlisten) => {
          if (cancelled) {
            try { unlisten(); } catch {}
          } else {
            activeUnlisteners.set(channel, unlisten);
          }
        });
        return () => {
          cancelled = true;
          const fn = activeUnlisteners.get(channel);
          if (fn) {
            try { fn(); } catch {}
            activeUnlisteners.delete(channel);
          }
        };
      };
    })(),

    openExternalUrl: (url: string) =>
      invoke('arma_open_external_url', { url: String(url || 'https://github.com/') }),
    restartApp: () => invoke('arma_restart_app'),

    executeRconCommand: () => invoke('arma_rcon_command'),
    connectAndQueryServer: () => invoke('arma_rcon_connect_and_query'),
    peekRconLiveEvents: () => invoke('arma_rcon_peek_events'),
    onLiveRconEvent: () => () => {},
  };
}
