import {
  getActiveAdminSessionToken,
  getClientServerBaseUrl,
} from './clientServerConfig';

export type VibrationPatternId =
  | 'short'
  | 'double'
  | 'triple'
  | 'long'
  | 'tactical_pulse'
  | 'urgent_burst'
  | 'heartbeat'
  | 'sos';

export type VibrationIntensity = 'light' | 'medium' | 'strong';

export type AndroidAlertEventKey =
  | 'playerReport'
  | 'serverOffline'
  | 'watchlistMatch'
  | 'adminChatMessage'
  | 'playerBanned'
  | 'playerUnbanned'
  | 'playerKicked'
  | 'moderationAlert'
  | 'playerCommentAdded'
  | 'playerJoinLeave';

export interface AndroidEventRule {
  shade: boolean;
  vibrate: boolean;
  pattern: VibrationPatternId;
}

export interface MobileAlertSettings {
  backgroundServiceEnabled: boolean;
  shadeEnabled: boolean;
  shadeOnlyWhenBackground: boolean;
  shadeHeadsUp: boolean;
  vibrationEnabled: boolean;
  vibrationIntensity: VibrationIntensity;
  defaultVibrationPattern: VibrationPatternId;
  quietHoursEnabled: boolean;
  quietStart: string; // HH:MM
  quietEnd: string;   // HH:MM
  quietAllowCritical: boolean;
  events: Record<AndroidAlertEventKey, AndroidEventRule>;
}

export interface AndroidNativeStatus {
  available: boolean;
  isServiceRunning: boolean;
  isSseConnected: boolean;
  notificationsGranted: boolean;
  ignoringBatteryOptimizations: boolean;
  androidSdkInt: number;
  lastEventSummary: string;
}

interface ArmaAndroidNativeInterface {
  isAvailable(): boolean;
  getStatusJson(): string;
  updateConfig(configJson: string): boolean;
  startBackgroundService(): boolean;
  stopBackgroundService(): boolean;
  requestNotificationPermission(): boolean;
  requestIgnoreBatteryOptimizations(): boolean;
  openSystemNotificationSettings(): boolean;
  vibrate(patternId: string, intensity: string): boolean;
  showNotification(
    eventKey: string,
    title: string,
    body: string,
    patternId: string,
    vibrateNow: boolean,
    intensity: string,
    headsUp: boolean
  ): boolean;
}

declare global {
  interface Window {
    ArmaAndroidNative?: ArmaAndroidNativeInterface;
  }
}

export const VIBRATION_PATTERNS: {
  id: VibrationPatternId;
  label: string;
  hint: string;
  webTimings: number[];
}[] = [
  { id: 'short', label: 'Короткий', hint: '1 лёгкий импульс', webTimings: [75] },
  { id: 'double', label: 'Двойной', hint: '2 чётких импульса', webTimings: [95, 75, 95] },
  { id: 'triple', label: 'Тройной', hint: '3 быстрых импульса', webTimings: [85, 65, 85, 65, 115] },
  { id: 'long', label: 'Длинный', hint: '1 продолжительный', webTimings: [360] },
  { id: 'tactical_pulse', label: 'Тактический', hint: '2 коротких + длинный', webTimings: [65, 55, 65, 55, 190] },
  { id: 'urgent_burst', label: 'Тревога', hint: 'Серия сильных толчков', webTimings: [170, 75, 170, 75, 270] },
  { id: 'heartbeat', label: 'Пульс', hint: 'Двойной ритм сердца', webTimings: [95, 90, 170, 210, 95, 90, 170] },
  { id: 'sos', label: 'SOS (Авария)', hint: 'Сигнал бедствия', webTimings: [100, 70, 100, 70, 100, 140, 250, 80, 250, 80, 250] },
];

export const ANDROID_ALERT_EVENTS: {
  key: AndroidAlertEventKey;
  label: string;
  description: string;
  critical?: boolean;
  adminEventKey?: string;
}[] = [
  {
    key: 'playerReport',
    label: 'Жалобы игроков (!report)',
    description: 'Запросы помощи и жалобы в игровом чате',
    critical: true,
  },
  {
    key: 'serverOffline',
    label: 'Падение / подъём сервера',
    description: 'Подтверждённый оффлайн или восстановление сервера',
    critical: true,
  },
  {
    key: 'watchlistMatch',
    label: 'Watchlist чата (слова)',
    description: 'Упоминание ключевых слов или вашего ника в чате',
    critical: true,
  },
  {
    key: 'adminChatMessage',
    label: 'Чат админов и ЛС',
    description: 'Новые сообщения в командном чате и личке админов',
    adminEventKey: 'adminChatMessage',
  },
  {
    key: 'playerBanned',
    label: 'Выдача бана',
    description: 'Блокировка игрока администратором',
    adminEventKey: 'playerBanned',
  },
  {
    key: 'moderationAlert',
    label: 'BattlEye модерация / FPS',
    description: 'Автокик, срабатывание фильтра или просадка FPS',
  },
  {
    key: 'playerKicked',
    label: 'Кик игрока',
    description: 'Принудительное отключение игрока с сервера',
    adminEventKey: 'playerKicked',
  },
  {
    key: 'playerUnbanned',
    label: 'Снятие бана',
    description: 'Разбан игрока администратором',
    adminEventKey: 'playerUnbanned',
  },
  {
    key: 'playerCommentAdded',
    label: 'Новые заметки (досье)',
    description: 'Добавление комментария в досье игрока',
    adminEventKey: 'playerCommentAdded',
  },
  {
    key: 'playerJoinLeave',
    label: 'Вход / выход игроков',
    description: 'Подключение и отключение игроков на серверах',
    adminEventKey: 'playerJoinLeave',
  },
];

export const DEFAULT_MOBILE_ALERT_SETTINGS: MobileAlertSettings = {
  backgroundServiceEnabled: true,
  shadeEnabled: true,
  shadeOnlyWhenBackground: false,
  shadeHeadsUp: true,
  vibrationEnabled: true,
  vibrationIntensity: 'medium',
  defaultVibrationPattern: 'double',
  quietHoursEnabled: false,
  quietStart: '23:00',
  quietEnd: '08:00',
  quietAllowCritical: true,
  events: {
    playerReport: { shade: true, vibrate: true, pattern: 'urgent_burst' },
    serverOffline: { shade: true, vibrate: true, pattern: 'sos' },
    watchlistMatch: { shade: true, vibrate: true, pattern: 'double' },
    adminChatMessage: { shade: true, vibrate: true, pattern: 'tactical_pulse' },
    playerBanned: { shade: true, vibrate: true, pattern: 'triple' },
    playerUnbanned: { shade: false, vibrate: false, pattern: 'short' },
    playerKicked: { shade: false, vibrate: false, pattern: 'short' },
    moderationAlert: { shade: true, vibrate: true, pattern: 'double' },
    playerCommentAdded: { shade: false, vibrate: false, pattern: 'short' },
    playerJoinLeave: { shade: false, vibrate: false, pattern: 'short' },
  },
};

function storageKeyForAdmin(adminId?: string | null): string {
  const safeId = String(adminId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `arma_mobile_alert_settings_v1_${safeId}`;
}

export function loadMobileAlertSettings(adminId?: string | null): MobileAlertSettings {
  try {
    const raw =
      localStorage.getItem(storageKeyForAdmin(adminId)) ||
      localStorage.getItem(storageKeyForAdmin('default'));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const mergedEvents = { ...DEFAULT_MOBILE_ALERT_SETTINGS.events };
        if (parsed.events && typeof parsed.events === 'object') {
          for (const key of Object.keys(mergedEvents) as AndroidAlertEventKey[]) {
            if (parsed.events[key] && typeof parsed.events[key] === 'object') {
              mergedEvents[key] = {
                ...mergedEvents[key],
                ...parsed.events[key],
              };
            }
          }
        }
        return {
          ...DEFAULT_MOBILE_ALERT_SETTINGS,
          ...parsed,
          events: mergedEvents,
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return {
    ...DEFAULT_MOBILE_ALERT_SETTINGS,
    events: { ...DEFAULT_MOBILE_ALERT_SETTINGS.events },
  };
}

export function saveMobileAlertSettings(
  settings: MobileAlertSettings,
  adminId?: string | null
): void {
  try {
    const raw = JSON.stringify(settings);
    localStorage.setItem(storageKeyForAdmin(adminId), raw);
    localStorage.setItem(storageKeyForAdmin('default'), raw);
  } catch {
    // ignore storage errors
  }
}

export function isAndroidNativeBridgeAvailable(): boolean {
  try {
    return Boolean(
      typeof window !== 'undefined' &&
        window.ArmaAndroidNative &&
        typeof window.ArmaAndroidNative.isAvailable === 'function' &&
        window.ArmaAndroidNative.isAvailable()
    );
  } catch {
    return false;
  }
}

export function getAndroidNativeStatus(): AndroidNativeStatus {
  const fallback: AndroidNativeStatus = {
    available: false,
    isServiceRunning: false,
    isSseConnected: false,
    notificationsGranted:
      typeof window !== 'undefined' && 'Notification' in window
        ? Notification.permission === 'granted'
        : false,
    ignoringBatteryOptimizations: false,
    androidSdkInt: 0,
    lastEventSummary: '',
  };
  if (!isAndroidNativeBridgeAvailable()) return fallback;
  try {
    const parsed = JSON.parse(window.ArmaAndroidNative!.getStatusJson() || '{}');
    return {
      available: true,
      isServiceRunning: Boolean(parsed.isServiceRunning),
      isSseConnected: Boolean(parsed.isSseConnected),
      notificationsGranted: Boolean(parsed.notificationsGranted),
      ignoringBatteryOptimizations: Boolean(parsed.ignoringBatteryOptimizations),
      androidSdkInt: Number(parsed.androidSdkInt) || 0,
      lastEventSummary: String(parsed.lastEventSummary || ''),
    };
  } catch {
    return fallback;
  }
}

export function syncConfigToAndroidNative(params: {
  mobileAlerts: MobileAlertSettings;
  masterEnabled: boolean;
  onlyOtherAdmins: boolean;
  adminNickname: string;
  watchlistEnabled: boolean;
  watchlistKeywords: string[];
}): boolean {
  if (!isAndroidNativeBridgeAvailable()) return false;
  try {
    let serverUrl = getClientServerBaseUrl();
    if (!serverUrl && typeof window !== 'undefined') {
      const origin = window.location.origin || '';
      const isInternalTauri =
        origin.includes('tauri.localhost') ||
        origin.includes('ipc.localhost') ||
        origin.includes('asset.localhost');
      if (!isInternalTauri && (origin.startsWith('http://') || origin.startsWith('https://'))) {
        serverUrl = origin;
      }
    }
    if (serverUrl && /tauri\.localhost|ipc\.localhost|asset\.localhost/i.test(serverUrl)) {
      serverUrl = '';
    }
    const authToken = getActiveAdminSessionToken();
    const payload = {
      serverUrl: String(serverUrl || '').trim().replace(/\/+$/, ''),
      authToken: String(authToken || '').trim(),
      adminNickname: String(params.adminNickname || '').trim(),
      backgroundServiceEnabled: Boolean(params.mobileAlerts.backgroundServiceEnabled),
      masterEnabled: Boolean(params.masterEnabled),
      shadeEnabled: Boolean(params.mobileAlerts.shadeEnabled),
      shadeOnlyWhenBackground: Boolean(params.mobileAlerts.shadeOnlyWhenBackground),
      shadeHeadsUp: Boolean(params.mobileAlerts.shadeHeadsUp),
      vibrationEnabled: Boolean(params.mobileAlerts.vibrationEnabled),
      vibrationIntensity: params.mobileAlerts.vibrationIntensity || 'medium',
      defaultVibrationPattern: params.mobileAlerts.defaultVibrationPattern || 'double',
      onlyOtherAdmins: Boolean(params.onlyOtherAdmins),
      quietHoursEnabled: Boolean(params.mobileAlerts.quietHoursEnabled),
      quietStart: params.mobileAlerts.quietStart || '23:00',
      quietEnd: params.mobileAlerts.quietEnd || '08:00',
      quietAllowCritical: Boolean(params.mobileAlerts.quietAllowCritical),
      watchlistEnabled: Boolean(params.watchlistEnabled),
      watchlistKeywords: Array.isArray(params.watchlistKeywords) ? params.watchlistKeywords : [],
      events: params.mobileAlerts.events,
    };
    return Boolean(window.ArmaAndroidNative!.updateConfig(JSON.stringify(payload)));
  } catch {
    return false;
  }
}

export function stopAndroidBackgroundService(): void {
  if (!isAndroidNativeBridgeAvailable()) return;
  try {
    window.ArmaAndroidNative!.stopBackgroundService();
  } catch {
    // ignore
  }
}

export function requestAndroidNotificationPermission(): void {
  if (isAndroidNativeBridgeAvailable()) {
    try {
      window.ArmaAndroidNative!.requestNotificationPermission();
      return;
    } catch {
      // fallback below
    }
  }
  if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

export function requestAndroidIgnoreBatteryOptimizations(): void {
  if (!isAndroidNativeBridgeAvailable()) return;
  try {
    window.ArmaAndroidNative!.requestIgnoreBatteryOptimizations();
  } catch {
    // ignore
  }
}

export function openAndroidSystemNotificationSettings(): void {
  if (!isAndroidNativeBridgeAvailable()) return;
  try {
    window.ArmaAndroidNative!.openSystemNotificationSettings();
  } catch {
    // ignore
  }
}

function getWebTimingsForPattern(
  patternId: VibrationPatternId,
  intensity: VibrationIntensity
): number[] {
  const found = VIBRATION_PATTERNS.find((p) => p.id === patternId) || VIBRATION_PATTERNS[1];
  const scale = intensity === 'light' ? 0.72 : intensity === 'strong' ? 1.28 : 1.0;
  return found.webTimings.map((ms, idx) =>
    idx % 2 === 0 ? Math.max(30, Math.round(ms * scale)) : ms
  );
}

export function triggerAndroidVibration(
  patternId: VibrationPatternId = 'double',
  intensity: VibrationIntensity = 'medium'
): boolean {
  try {
    if (isAndroidNativeBridgeAvailable()) {
      return Boolean(window.ArmaAndroidNative!.vibrate(patternId, intensity));
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      return navigator.vibrate(getWebTimingsForPattern(patternId, intensity));
    }
  } catch {
    // ignore
  }
  return false;
}

function isInQuietHours(settings: MobileAlertSettings): boolean {
  if (!settings.quietHoursEnabled) return false;
  const parse = (s: string): number | null => {
    const parts = String(s || '').split(':');
    if (parts.length !== 2) return null;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
      return null;
    }
    return h * 60 + m;
  };
  const start = parse(settings.quietStart);
  const end = parse(settings.quietEnd);
  if (start === null || end === null || start === end) return false;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

export function triggerAndroidShadeAlert(params: {
  eventKey: AndroidAlertEventKey;
  title: string;
  body: string;
  settings: MobileAlertSettings;
  isCritical?: boolean;
  forceTest?: boolean;
}): void {
  const { eventKey, title, body, settings, isCritical = false, forceTest = false } = params;
  const rule = settings.events[eventKey] || {
    shade: true,
    vibrate: true,
    pattern: settings.defaultVibrationPattern,
  };

  if (!forceTest) {
    if (!rule.shade && !rule.vibrate) return;
    if (isInQuietHours(settings) && !(settings.quietAllowCritical && isCritical)) return;
  }

  const pattern = rule.pattern || settings.defaultVibrationPattern || 'double';
  const intensity = settings.vibrationIntensity || 'medium';
  const isDocHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const shouldShowShade =
    forceTest || (settings.shadeEnabled && rule.shade && (!settings.shadeOnlyWhenBackground || isDocHidden));
  const shouldVibrate = forceTest || (settings.vibrationEnabled && rule.vibrate);

  if (!shouldShowShade && !shouldVibrate) return;

  // On Android APK, when ArmaBackgroundService is actively connected to SSE,
  // it already fires native shade+vibration for live SSE events; here we only fire
  // on explicit forceTest OR when background service isn't active (e.g., WebView-only / manual fallback).
  if (isAndroidNativeBridgeAvailable()) {
    const st = getAndroidNativeStatus();
    if (!forceTest && st.isServiceRunning && st.isSseConnected) {
      return;
    }
    try {
      if (shouldShowShade) {
        window.ArmaAndroidNative!.showNotification(
          eventKey,
          title,
          body,
          pattern,
          shouldVibrate,
          intensity,
          Boolean(settings.shadeHeadsUp)
        );
      } else if (shouldVibrate) {
        window.ArmaAndroidNative!.vibrate(pattern, intensity);
      }
      return;
    } catch {
      // fallback below
    }
  }

  // Fallback for mobile browser / desktop preview
  if (shouldVibrate) {
    triggerAndroidVibration(pattern, intensity);
  }
  if (shouldShowShade && typeof window !== 'undefined' && 'Notification' in window) {
    try {
      if (Notification.permission === 'granted') {
        new Notification(title, { body });
      }
    } catch {
      // ignore
    }
  }
}
