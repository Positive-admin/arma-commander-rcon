import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAdminPrefsStorageKey,
  loadLocalAdminPersonalPrefs,
  saveLocalAdminPersonalPrefs,
  pickNewerPersonalPrefs,
  type AdminPersonalUiPreferences,
} from '../src/services/adminPersonalSettings';

test('Per-administrator personal UI preferences are strictly isolated per adminKey', () => {
  const store = new Map<string, string>();
  (globalThis as any).window = {
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
    },
  };

  try {
    const admin1Prefs: AdminPersonalUiPreferences = {
      version: 3,
      updatedAt: '2026-12-23T01:00:00.000Z',
      logFontFamily: 'consolas',
      uiScaleMode: '125',
      topInfoBarMode: 'compact',
      buttonColorTheme: 'emerald',
      mainTabOrder: ['bans', 'monitoring', 'dossiers'],
    };

    const admin2Prefs: AdminPersonalUiPreferences = {
      version: 3,
      updatedAt: '2026-12-23T02:00:00.000Z',
      logFontFamily: 'sans',
      uiScaleMode: '90',
      topInfoBarMode: 'hidden',
      buttonColorTheme: 'purple',
      mainTabOrder: ['monitoring', 'chat', 'bans'],
    };

    assert.notEqual(buildAdminPrefsStorageKey('admin-1'), buildAdminPrefsStorageKey('admin-2'));
    assert.equal(saveLocalAdminPersonalPrefs('admin-1', admin1Prefs), true);
    assert.equal(saveLocalAdminPersonalPrefs('admin-2', admin2Prefs), true);

    const loaded1 = loadLocalAdminPersonalPrefs('admin-1');
    const loaded2 = loadLocalAdminPersonalPrefs('admin-2');

    assert.equal(loaded1?.logFontFamily, 'consolas');
    assert.equal(loaded1?.buttonColorTheme, 'emerald');
    assert.deepEqual(loaded1?.mainTabOrder, ['bans', 'monitoring', 'dossiers']);

    assert.equal(loaded2?.logFontFamily, 'sans');
    assert.equal(loaded2?.buttonColorTheme, 'purple');
    assert.deepEqual(loaded2?.mainTabOrder, ['monitoring', 'chat', 'bans']);

    // Newer timestamp wins when merging local & server personal preferences
    const older: AdminPersonalUiPreferences = { ...admin1Prefs, updatedAt: '2026-12-23T01:00:00.000Z', uiScaleMode: '100' };
    const newer: AdminPersonalUiPreferences = { ...admin1Prefs, updatedAt: '2026-12-23T05:00:00.000Z', uiScaleMode: '125' };
    assert.equal(pickNewerPersonalPrefs(older, newer)?.uiScaleMode, '125');
    assert.equal(pickNewerPersonalPrefs(newer, older)?.uiScaleMode, '125');
  } finally {
    delete (globalThis as any).window;
  }
});
