import {
  buildClientServerApiUrl,
  getActiveAdminAuthHeaders,
} from './clientServerConfig';

export interface QuickTemplateItem {
  id: string;
  label: string;
  text: string;
  duration?: string;
}

export interface TeamQuickTemplates {
  banReasons: QuickTemplateItem[];
  kickReasons: QuickTemplateItem[];
  chatReplies: QuickTemplateItem[];
}

export interface WebhookConfig {
  enabled: boolean;
  discordWebhookUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
  vkGroupToken: string;
  vkPeerId: string;
  vkWallPostEnabled: boolean;
  vkWallGroupId: string;
  vkWallToken: string;
  onBan: boolean;
  onUnban: boolean;
  onKick: boolean;
  onComment: boolean;
  onServerDown: boolean;
  onServerUp: boolean;
  onFpsDrop: boolean;
  onModeration: boolean;
  onPlayerReport: boolean;
  reportKeywords: string[];
  serverDownFailThreshold: number;
  serverDownMinSec: number;
  serverStatusCooldownSec: number;
}

export const DEFAULT_TEAM_QUICK_TEMPLATES: TeamQuickTemplates = {
  banReasons: [
    { id: 'ban-tk', label: 'Тимкилл на базе', text: 'Намеренный тимкилл на базе (нарушение правил)', duration: '24 часа' },
    { id: 'ban-insult', label: 'Оскорбления', text: 'Оскорбление игроков / администрации в чате', duration: '6 часов' },
    { id: 'ban-cheat', label: 'Читы / скрипты', text: 'Использование стороннего ПО / скриптов', duration: 'Навсегда' },
    { id: 'ban-grief', label: 'Гриферство', text: 'Уничтожение союзной техники / саботаж', duration: '3 дня' },
  ],
  kickReasons: [
    { id: 'kick-afk', label: 'AFK / простой', text: 'Длительный простой (AFK) в слоте' },
    { id: 'kick-nick', label: 'Некорректный ник', text: 'Смените никнейм согласно правилам сервера' },
    { id: 'kick-warn', label: 'Предупреждение', text: 'Предупреждение от администратора: соблюдайте правила!' },
    { id: 'kick-ping', label: 'Высокий пинг', text: 'Критический пинг / нестабильное соединение' },
  ],
  chatReplies: [
    { id: 'chat-restart5', label: 'Рестарт 5 мин', text: 'Внимание! Плановый перезапуск сервера через 5 минут.' },
    { id: 'chat-rules', label: 'Правила', text: 'Напоминаем: тимкилл на базе, оскорбления и саботаж запрещены!' },
    { id: 'chat-admin-here', label: 'Админ на связи', text: 'Администрация на связи — опишите проблему и укажите ник нарушителя.' },
    { id: 'chat-no-spam', label: 'Без флуда', text: 'Пожалуйста, не флудите в общем чате.' },
  ],
};

export const DEFAULT_WEBHOOK_CONFIG: WebhookConfig = {
  enabled: false,
  discordWebhookUrl: '',
  telegramBotToken: '',
  telegramChatId: '',
  vkGroupToken: '',
  vkPeerId: '',
  vkWallPostEnabled: false,
  vkWallGroupId: '',
  vkWallToken: '',
  onBan: true,
  onUnban: true,
  onKick: true,
  onComment: true,
  onServerDown: true,
  onServerUp: true,
  onFpsDrop: true,
  onModeration: true,
  onPlayerReport: true,
  reportKeywords: ['!report', '!admin', '!жалоба'],
  serverDownFailThreshold: 4,
  serverDownMinSec: 45,
  serverStatusCooldownSec: 120,
};

export async function fetchTeamQuickTemplates(): Promise<TeamQuickTemplates> {
  try {
    const resp = await fetch(buildClientServerApiUrl('/api/team/quick-templates'), {
      headers: getActiveAdminAuthHeaders(),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.templates) return data.templates as TeamQuickTemplates;
    }
  } catch {
    // fallback to defaults
  }
  return DEFAULT_TEAM_QUICK_TEMPLATES;
}

export async function saveTeamQuickTemplates(
  templates: TeamQuickTemplates
): Promise<{ success: boolean; templates?: TeamQuickTemplates; error?: string }> {
  try {
    const resp = await fetch(buildClientServerApiUrl('/api/team/quick-templates'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
      body: JSON.stringify({ templates }),
    });
    const data = await resp.json().catch(() => ({}));
    return { success: Boolean(resp.ok && data?.success), templates: data?.templates, error: data?.error };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Ошибка сети' };
  }
}

export async function fetchWebhookConfig(): Promise<WebhookConfig> {
  try {
    const resp = await fetch(buildClientServerApiUrl('/api/webhooks/config'), {
      headers: getActiveAdminAuthHeaders(),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.config) return { ...DEFAULT_WEBHOOK_CONFIG, ...data.config };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_WEBHOOK_CONFIG };
}

export async function saveWebhookConfig(
  config: WebhookConfig
): Promise<{ success: boolean; config?: WebhookConfig; error?: string }> {
  try {
    const resp = await fetch(buildClientServerApiUrl('/api/webhooks/config'), {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
      body: JSON.stringify({ config }),
    });
    const data = await resp.json().catch(() => ({}));
    return {
      success: Boolean(resp.ok && data?.success),
      config: data?.config ? { ...DEFAULT_WEBHOOK_CONFIG, ...data.config } : undefined,
      error: data?.error,
    };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Ошибка сети' };
  }
}

export async function testWebhookConfig(
  config: WebhookConfig
): Promise<{
  success: boolean;
  discord?: string | null;
  telegram?: string | null;
  vk?: string | null;
  vkWall?: string | null;
  error?: string;
}> {
  try {
    const resp = await fetch(buildClientServerApiUrl('/api/webhooks/test'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
      body: JSON.stringify({ config }),
    });
    const data = await resp.json().catch(() => ({}));
    return {
      success: Boolean(data?.success),
      discord: data?.discord,
      telegram: data?.telegram,
      vk: data?.vk,
      vkWall: data?.vkWall,
      error: data?.error,
    };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Ошибка сети' };
  }
}

export interface VkChatCandidate {
  peerId: string;
  type: string;
  title: string;
  canWrite: boolean;
}

export async function fetchVkChats(
  vkGroupToken: string
): Promise<{ success: boolean; chats: VkChatCandidate[]; error?: string }> {
  try {
    const resp = await fetch(buildClientServerApiUrl('/api/webhooks/vk-chats'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
      body: JSON.stringify({ vkGroupToken }),
    });
    const data = await resp.json().catch(() => ({}));
    return {
      success: Boolean(data?.success),
      chats: Array.isArray(data?.chats) ? data.chats : [],
      error: data?.error,
    };
  } catch (e: any) {
    return { success: false, chats: [], error: e?.message || 'Ошибка сети' };
  }
}

/**
 * Fires a native system/Android notification + haptic vibration when permitted.
 */
export async function triggerDeviceNotification(
  title: string,
  body: string,
  vibratePattern: number[] = [80, 40, 80]
): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(vibratePattern);
    }
    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        new Notification(title, { body });
      } else if (Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm === 'granted') {
          new Notification(title, { body });
        }
      }
    }
  } catch {
    // ignore in restricted WebViews
  }
}

// Local device PIN lock helpers (SHA-256 salted hash stored only on the user's device)
const PIN_HASH_KEY = 'arma_mobile_pin_hash_v1';
const PIN_BIOMETRIC_KEY = 'arma_mobile_biometric_v1';

async function sha256Hex(input: string): Promise<string> {
  const enc = new TextEncoder().encode(`arma-commander-pin-salt::${input}`);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback simple deterministic hash for HTTP WebView without crypto.subtle
  let h = 2166136261;
  for (let i = 0; i < enc.length; i++) {
    h ^= enc[i];
    h = Math.imul(h, 16777619);
  }
  return `fnv-${(h >>> 0).toString(16)}`;
}

export function isDevicePinEnabled(): boolean {
  try {
    return Boolean(window.localStorage.getItem(PIN_HASH_KEY));
  } catch {
    return false;
  }
}

export async function setDevicePin(pin: string): Promise<void> {
  const clean = pin.trim();
  if (!clean) {
    window.localStorage.removeItem(PIN_HASH_KEY);
    return;
  }
  const h = await sha256Hex(clean);
  window.localStorage.setItem(PIN_HASH_KEY, h);
}

export function clearDevicePin(): void {
  try {
    window.localStorage.removeItem(PIN_HASH_KEY);
    window.localStorage.removeItem(PIN_BIOMETRIC_KEY);
  } catch {
    // ignore
  }
}

export async function verifyDevicePin(pin: string): Promise<boolean> {
  try {
    const stored = window.localStorage.getItem(PIN_HASH_KEY);
    if (!stored) return true;
    const h = await sha256Hex(pin.trim());
    return h === stored;
  } catch {
    return false;
  }
}
