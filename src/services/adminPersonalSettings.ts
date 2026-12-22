/**
 * PER-ADMINISTRATOR PERSONAL UI SETTINGS ISOLATION MODULE
 *
 * Ensures that EVERY administrator's personal visual, layout, font, theme,
 * pipette color overrides, sound, notification, and tab-order settings are:
 *   1. Strictly scoped by `adminKey` (`admin.id || admin.login`) in localStorage
 *      so different admins on the same PC NEVER overwrite each other.
 *   2. Persisted individually to the server (`PUT /api/admin/personal-prefs`)
 *      under `admin_ui_prefs:<adminId>` so each admin keeps their own personal
 *      workspace across PCs and updates without affecting any other administrator.
 */

export interface AdminPersonalUiPreferences {
  version: number;
  updatedAt: string;
  // Theme, colors & animations
  uiTheme?: any;
  objectOverrides?: any[];
  textSizes?: any;
  buttonColorTheme?: string;
  customButtonHex?: string;
  contourGlowColor?: string;
  customContourHex?: string;
  activeHighlightColor?: string;
  customActiveHex?: string;
  uiAnimationsEnabled?: boolean;
  animationType?: string;
  animationSpeed?: string;
  animationIntensity?: string;
  // Scale, fonts, sounds & notifications
  uiScaleMode?: string;
  compactTableDensity?: boolean;
  topInfoBarMode?: 'full' | 'compact' | 'hidden';
  logFontFamily?: 'mono' | 'sans' | 'consolas';
  adminNotificationSettings?: any;
  // Windows, columns, blocks & tab ordering
  clientColWidths?: Record<string, number>;
  clientPanelSizes?: Record<string, number>;
  monitoringLayoutMode?: 'stacked' | 'split';
  playersColumnMode?: 'auto' | '1col' | '2col';
  playersListHeightMode?: 'compact' | 'medium' | 'full';
  mainTabOrder?: string[];
  settingsTabOrder?: string[];
  workspaceBlocks?: any;
  universalTabBlocks?: any;
}

const PREFIX = 'arma_personal_prefs_v3_';

export function buildAdminPrefsStorageKey(adminKey: string): string {
  const clean = String(adminKey || '').trim();
  return `${PREFIX}${clean || 'guest'}`;
}

export function loadLocalAdminPersonalPrefs(adminKey: string): AdminPersonalUiPreferences | null {
  const clean = String(adminKey || '').trim();
  if (!clean || typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(buildAdminPrefsStorageKey(clean));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as AdminPersonalUiPreferences;
    }
  } catch {
    // ignore corrupted local entry
  }
  return null;
}

export function saveLocalAdminPersonalPrefs(
  adminKey: string,
  prefs: AdminPersonalUiPreferences
): boolean {
  const clean = String(adminKey || '').trim();
  if (!clean || typeof window === 'undefined' || !window.localStorage) return false;
  try {
    window.localStorage.setItem(buildAdminPrefsStorageKey(clean), JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

export async function fetchServerAdminPersonalPrefs(
  apiBaseUrl: string,
  authHeaders: Record<string, string>
): Promise<AdminPersonalUiPreferences | null> {
  if (!apiBaseUrl) return null;
  try {
    const resp = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/api/admin/personal-prefs`, {
      method: 'GET',
      headers: authHeaders,
    });
    if (!resp.ok) return null;
    const json = await resp.json().catch(() => null);
    if (json?.success && json?.prefs && typeof json.prefs === 'object') {
      return json.prefs as AdminPersonalUiPreferences;
    }
  } catch {
    // offline fallback
  }
  return null;
}

export async function saveServerAdminPersonalPrefs(
  apiBaseUrl: string,
  authHeaders: Record<string, string>,
  prefs: AdminPersonalUiPreferences
): Promise<boolean> {
  if (!apiBaseUrl) return false;
  try {
    const resp = await fetch(`${apiBaseUrl.replace(/\/+$/, '')}/api/admin/personal-prefs`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({ prefs }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export function pickNewerPersonalPrefs(
  localPrefs: AdminPersonalUiPreferences | null,
  remotePrefs: AdminPersonalUiPreferences | null
): AdminPersonalUiPreferences | null {
  if (localPrefs && !remotePrefs) return localPrefs;
  if (!localPrefs && remotePrefs) return remotePrefs;
  if (!localPrefs && !remotePrefs) return null;
  const localTs = Date.parse(String(localPrefs!.updatedAt || '')) || 0;
  const remoteTs = Date.parse(String(remotePrefs!.updatedAt || '')) || 0;
  return remoteTs > localTs ? remotePrefs : localPrefs;
}
