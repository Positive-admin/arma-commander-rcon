import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BellRing,
  Send,
  Save,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  MessageSquare,
  Ban,
  UserX,
} from 'lucide-react';
import {
  DEFAULT_WEBHOOK_CONFIG,
  fetchWebhookConfig,
  saveWebhookConfig,
  testWebhookConfig,
  fetchVkChats,
  saveTeamQuickTemplates,
  type WebhookConfig,
  type VkChatCandidate,
  type TeamQuickTemplates,
  type QuickTemplateItem,
} from '../services/teamTemplatesService';

export const WebhookAndTemplatesPanel: React.FC<{
  isMasterOrSenior: boolean;
  quickTemplates: TeamQuickTemplates;
  onTemplatesUpdated: (next: TeamQuickTemplates) => void;
  onShowToast: (msg: string) => void;
}> = ({ isMasterOrSenior, quickTemplates, onTemplatesUpdated, onShowToast }) => {
  const [webhookCfg, setWebhookCfg] = useState<WebhookConfig>(DEFAULT_WEBHOOK_CONFIG);
  const [keywordsText, setKeywordsText] = useState('!report, !admin, !жалоба');
  const [loadingWebhook, setLoadingWebhook] = useState(false);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [vkChats, setVkChats] = useState<VkChatCandidate[]>([]);
  const [loadingVkChats, setLoadingVkChats] = useState(false);

  const [newTplCategory, setNewTplCategory] = useState<'banReasons' | 'kickReasons' | 'chatReplies'>('banReasons');
  const [newTplLabel, setNewTplLabel] = useState('');
  const [newTplText, setNewTplText] = useState('');
  const [newTplDuration, setNewTplDuration] = useState('24 часа');
  const [savingTpl, setSavingTpl] = useState(false);

  const latestCfgRef = useRef<WebhookConfig>(webhookCfg);
  const latestKeywordsRef = useRef<string>(keywordsText);
  const isDirtyRef = useRef<boolean>(false);
  latestCfgRef.current = webhookCfg;
  latestKeywordsRef.current = keywordsText;

  const parseKeywords = (raw: string) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const persistWebhookPatch = useCallback(
    async (nextCfg: WebhookConfig, toastMsg?: string) => {
      const payload: WebhookConfig = {
        ...nextCfg,
        reportKeywords: parseKeywords(latestKeywordsRef.current),
      };
      latestCfgRef.current = payload;
      setWebhookCfg(payload);
      setSavingWebhook(true);
      try {
        const res = await saveWebhookConfig(payload);
        if (res.success) {
          isDirtyRef.current = false;
          if (res.config) {
            setWebhookCfg(res.config);
            latestCfgRef.current = res.config;
          }
          if (toastMsg) onShowToast(toastMsg);
        } else {
          onShowToast(`Ошибка сохранения вебхуков: ${res.error || 'проверьте права'}`);
        }
      } finally {
        setSavingWebhook(false);
      }
    },
    [onShowToast]
  );

  useEffect(() => {
    if (!isMasterOrSenior) return;
    setLoadingWebhook(true);
    void fetchWebhookConfig()
      .then((cfg) => {
        setWebhookCfg(cfg);
        latestCfgRef.current = cfg;
        setKeywordsText((cfg.reportKeywords || []).join(', '));
        isDirtyRef.current = false;
      })
      .finally(() => setLoadingWebhook(false));
  }, [isMasterOrSenior]);

  // Real-time synchronization across ALL connected admin clients when any admin changes webhook settings
  useEffect(() => {
    if (!isMasterOrSenior || typeof window === 'undefined') return;
    const onRealtime = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (!detail?.config || isDirtyRef.current) return;
      const merged = { ...DEFAULT_WEBHOOK_CONFIG, ...detail.config };
      setWebhookCfg(merged);
      latestCfgRef.current = merged;
      if (Array.isArray(merged.reportKeywords)) {
        setKeywordsText(merged.reportKeywords.join(', '));
      }
    };
    window.addEventListener('arma:webhooks_realtime', onRealtime);
    return () => window.removeEventListener('arma:webhooks_realtime', onRealtime);
  }, [isMasterOrSenior]);

  // Flush unsaved webhook edits on unmount so switching tabs never loses changes
  useEffect(() => {
    return () => {
      if (isMasterOrSenior && isDirtyRef.current) {
        const payload: WebhookConfig = {
          ...latestCfgRef.current,
          reportKeywords: parseKeywords(latestKeywordsRef.current),
        };
        void saveWebhookConfig(payload);
      }
    };
  }, [isMasterOrSenior]);

  const handleSaveWebhooks = async () => {
    await persistWebhookPatch(
      latestCfgRef.current,
      'Настройки ВКонтакте / Telegram / Discord вебхуков сохранены и синхронизированы (24/7)'
    );
  };

  const handleTestWebhooks = async () => {
    setTestingWebhook(true);
    setTestResult(null);
    try {
      const res = await testWebhookConfig(webhookCfg);
      if (res.success) {
        const parts: string[] = [];
        if (res.discord) parts.push(`Discord: ${res.discord}`);
        if (res.telegram) parts.push(`Telegram: ${res.telegram}`);
        if (res.vk) parts.push(`ВКонтакте (Чат): ${res.vk}`);
        if (res.vkWall) parts.push(`ВКонтакте (Стена): ${res.vkWall}`);
        setTestResult(`Успешно доставлено (${parts.join(' • ')})`);
        onShowToast('Тестовое уведомление отправлено!');
      } else {
        setTestResult(
          res.error ||
            `Ошибка доставки (Discord: ${res.discord || '—'}, Telegram: ${res.telegram || '—'}, ВК: ${res.vk || '—'})`
        );
      }
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleAddTemplate = async () => {
    const label = newTplLabel.trim();
    const text = newTplText.trim();
    if (!label || !text) {
      onShowToast('Укажите короткое название и текст шаблона');
      return;
    }
    const item: QuickTemplateItem = {
      id: `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      text,
      ...(newTplCategory === 'banReasons' ? { duration: newTplDuration.trim() || '24 часа' } : {}),
    };
    const next: TeamQuickTemplates = {
      ...quickTemplates,
      [newTplCategory]: [...(quickTemplates[newTplCategory] || []), item],
    };
    setSavingTpl(true);
    try {
      const res = await saveTeamQuickTemplates(next);
      if (res.success) {
        onTemplatesUpdated(res.templates || next);
        setNewTplLabel('');
        setNewTplText('');
        onShowToast(`Шаблон «${label}» синхронизирован для всей команды`);
      } else {
        onShowToast(`Ошибка сохранения шаблона: ${res.error || 'ошибка сети'}`);
      }
    } finally {
      setSavingTpl(false);
    }
  };

  const handleDeleteTemplate = async (
    category: 'banReasons' | 'kickReasons' | 'chatReplies',
    id: string
  ) => {
    const next: TeamQuickTemplates = {
      ...quickTemplates,
      [category]: (quickTemplates[category] || []).filter((item) => item.id !== id),
    };
    setSavingTpl(true);
    try {
      const res = await saveTeamQuickTemplates(next);
      if (res.success) {
        onTemplatesUpdated(res.templates || next);
        onShowToast('Шаблон удалён у всех клиентов');
      }
    } finally {
      setSavingTpl(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* 1. Discord / Telegram Webhooks (Server-side 24/7) */}
      {isMasterOrSenior && (
        <div className="p-4 rounded-2xl bg-slate-900/90 border border-indigo-500/35 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-bold text-white flex items-center gap-2">
                <BellRing className="w-4 h-4 text-indigo-400" />
                <span>ВКонтакте, Telegram и Discord уведомления (Сервер 24/7)</span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Управляющий Rust-сервер отправляет жалобы, баны, кики, заметки и аварии в беседу админов ВКонтакте (работает в РФ без VPN), Telegram или Discord 24/7.
              </p>
            </div>
            <button
              type="button"
              disabled={savingWebhook}
              onClick={() => {
                const nextEnabled = !webhookCfg.enabled;
                void persistWebhookPatch(
                  { ...webhookCfg, enabled: nextEnabled },
                  nextEnabled
                    ? 'Вебхуки включены и синхронизированы на сервере 24/7'
                    : 'Вебхуки отключены и синхронизированы'
                );
              }}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-extrabold border cursor-pointer disabled:opacity-60 ${
                webhookCfg.enabled
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                  : 'bg-slate-950 text-slate-400 border-slate-700'
              }`}
            >
              {webhookCfg.enabled ? 'ВЕБХУКИ: ВКЛ' : 'ВЕБХУКИ: ВЫКЛ'}
            </button>
          </div>

          {loadingWebhook ? (
            <div className="text-xs text-slate-400">Загрузка конфигурации с сервера...</div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-slate-300">Discord Webhook URL</label>
                  <input
                    type="password"
                    value={webhookCfg.discordWebhookUrl}
                    onChange={(e) => {
                      isDirtyRef.current = true;
                      setWebhookCfg((p) => ({ ...p, discordWebhookUrl: e.target.value }));
                    }}
                    placeholder="https://discord.com/api/webhooks/..."
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-indigo-400"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-slate-300">Telegram Bot Token</label>
                  <input
                    type="password"
                    value={webhookCfg.telegramBotToken}
                    onChange={(e) => {
                      isDirtyRef.current = true;
                      setWebhookCfg((p) => ({ ...p, telegramBotToken: e.target.value }));
                    }}
                    placeholder="Токен бота от @BotFather"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-sky-400"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-slate-300">Telegram Chat / Group ID</label>
                  <input
                    type="text"
                    value={webhookCfg.telegramChatId}
                    onChange={(e) => {
                      isDirtyRef.current = true;
                      setWebhookCfg((p) => ({ ...p, telegramChatId: e.target.value }));
                    }}
                    placeholder="Например: -1001234567890"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-sky-400"
                  />
                </div>
              </div>

              {/* VKontakte (VK API) Section */}
              <div className="p-3 rounded-xl bg-slate-950/80 border border-sky-500/35 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-bold text-sky-300">
                    💙 ВКонтакте (Беседа администраторов + опционально стена группы)
                  </div>
                  <button
                    type="button"
                    disabled={savingWebhook}
                    onClick={() => {
                      const nextWall = !webhookCfg.vkWallPostEnabled;
                      void persistWebhookPatch(
                        { ...webhookCfg, vkWallPostEnabled: nextWall },
                        nextWall
                          ? 'Публикация на стене группы ВК включена'
                          : 'Публикация на стене группы ВК отключена (сообщения идут только в беседу админов)'
                      );
                    }}
                    title="Для отправки уведомлений в беседу админов оставьте ВЫКЛ. Включайте только если хотите дополнительно публиковать посты на открытой стене сообщества."
                    className={`px-2.5 py-1 rounded-lg border text-[10px] font-bold cursor-pointer disabled:opacity-60 ${
                      webhookCfg.vkWallPostEnabled
                        ? 'bg-sky-500/20 border-sky-400 text-sky-200'
                        : 'bg-slate-900 border-slate-700 text-slate-400'
                    }`}
                  >
                    {webhookCfg.vkWallPostEnabled
                      ? 'Стена группы (посты): ВКЛ'
                      : 'Стена группы (посты): ВЫКЛ'}
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-300">
                      Токен сообщества VK (право «Сообщения»)
                    </label>
                    <input
                      type="password"
                      value={webhookCfg.vkGroupToken}
                      onChange={(e) => {
                        isDirtyRef.current = true;
                        setWebhookCfg((p) => ({ ...p, vkGroupToken: e.target.value }));
                      }}
                      placeholder="vk1.a.... (ключ доступа сообщества ВК)"
                      className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white focus:outline-none focus:border-sky-400"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-[11px] font-bold text-slate-300">
                        ID беседы админов ВК (Peer ID)
                      </label>
                      <button
                        type="button"
                        disabled={loadingVkChats}
                        onClick={async () => {
                          setLoadingVkChats(true);
                          setTestResult(null);
                          try {
                            const r = await fetchVkChats(webhookCfg.vkGroupToken);
                            if (r.success) {
                              setVkChats(r.chats);
                              if (r.chats.length === 0) {
                                setTestResult(
                                  'Бот ВК не видит ни одной беседы. Добавьте сообщество в беседу админов ВК и выдайте ему права администратора беседы (или напишите боту в ЛС).'
                                );
                              } else {
                                onShowToast(`Найдено бесед/диалогов ВК: ${r.chats.length}`);
                              }
                            } else {
                              setTestResult(r.error || 'Не удалось получить список бесед ВК');
                            }
                          } finally {
                            setLoadingVkChats(false);
                          }
                        }}
                        className="px-2 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-[10px] font-bold text-sky-200 cursor-pointer disabled:opacity-50"
                      >
                        {loadingVkChats ? 'Поиск...' : '🔍 Найти беседы ВК'}
                      </button>
                    </div>
                    <input
                      type="text"
                      value={webhookCfg.vkPeerId}
                      onChange={(e) => {
                        isDirtyRef.current = true;
                        setWebhookCfg((p) => ({ ...p, vkPeerId: e.target.value }));
                      }}
                      placeholder="2000000001 (или выберите кнопкой выше)"
                      className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white focus:outline-none focus:border-sky-400"
                    />
                  </div>
                </div>
                {vkChats.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {vkChats.map((c) => (
                      <button
                        key={c.peerId}
                        type="button"
                        onClick={() => {
                          void persistWebhookPatch(
                            { ...webhookCfg, vkPeerId: c.peerId, enabled: true },
                            `Беседа ВК «${c.title}» (${c.peerId}) выбрана и сохранена`
                          );
                        }}
                        className={`px-2.5 py-1 rounded-lg border text-[10px] font-bold cursor-pointer ${
                          webhookCfg.vkPeerId === c.peerId
                            ? 'bg-sky-500 text-slate-950 border-sky-300'
                            : c.canWrite
                            ? 'bg-slate-900 border-sky-500/35 text-sky-200 hover:bg-sky-500/20'
                            : 'bg-slate-900 border-rose-500/35 text-rose-300 opacity-70'
                        }`}
                        title={c.canWrite ? 'Бот может писать сюда' : 'Запись в эту беседу запрещена'}
                      >
                        {c.type === 'chat' ? '💬' : '👤'} {c.title} ({c.peerId}){c.canWrite ? '' : ' 🔒'}
                      </button>
                    ))}
                  </div>
                )}
                {webhookCfg.vkWallPostEnabled && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1 border-t border-slate-800">
                    <input
                      type="text"
                      value={webhookCfg.vkWallGroupId}
                      onChange={(e) =>
                        setWebhookCfg((p) => ({ ...p, vkWallGroupId: e.target.value }))
                      }
                      placeholder="ID группы ВК для публикации на стене (напр. 123456789)"
                      className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                    />
                    <input
                      type="password"
                      value={webhookCfg.vkWallToken}
                      onChange={(e) =>
                        setWebhookCfg((p) => ({ ...p, vkWallToken: e.target.value }))
                      }
                      placeholder="Токен VK с правом wall"
                      className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                    />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-1.5">
                {(
                  [
                    { key: 'onBan', label: '🔨 Баны' },
                    { key: 'onUnban', label: '✅ Разбаны' },
                    { key: 'onKick', label: '👢 Кики' },
                    { key: 'onComment', label: '📝 Заметки' },
                    { key: 'onPlayerReport', label: '🚨 Жалобы !report' },
                    { key: 'onServerDown', label: '🔴 Падение серв.' },
                    { key: 'onServerUp', label: '🟢 Подъём серв.' },
                    { key: 'onFpsDrop', label: '⚠️ Просадка FPS' },
                    { key: 'onModeration', label: '🛡️ Модерация' },
                  ] as const
                ).map((ev) => {
                  const active = Boolean(webhookCfg[ev.key]);
                  return (
                    <button
                      key={ev.key}
                      type="button"
                      disabled={savingWebhook}
                      onClick={() => {
                        void persistWebhookPatch({ ...webhookCfg, [ev.key]: !active });
                      }}
                      className={`px-2.5 py-2 rounded-xl border text-[11px] font-bold cursor-pointer disabled:opacity-60 ${
                        active
                          ? 'bg-indigo-500/20 border-indigo-400 text-indigo-200'
                          : 'bg-slate-950 border-slate-800 text-slate-500'
                      }`}
                    >
                      {ev.label}
                    </button>
                  );
                })}
              </div>

              {/* Anti-flap Server Status Filter */}
              <div className="p-3 rounded-xl bg-slate-950/80 border border-amber-500/30 space-y-2">
                <div className="text-xs font-bold text-amber-300">
                  🛡️ Фильтр статуса серверов (защита от ложных срабатываний при краткой потере пакета)
                </div>
                <p className="text-[11px] text-slate-400">
                  Уведомление «Сервер недоступен» отправится только после серии подряд идущих ошибок и заданного времени простоя, а «Восстановлен» — после 2 стабильных ответов подряд.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-300">
                      Ошибок подряд до тревоги (2–30)
                    </label>
                    <input
                      type="number"
                      min={2}
                      max={30}
                      value={webhookCfg.serverDownFailThreshold ?? 4}
                      onChange={(e) => {
                        const v = Math.max(2, Math.min(30, Number(e.target.value) || 4));
                        isDirtyRef.current = true;
                        setWebhookCfg((p) => ({ ...p, serverDownFailThreshold: v }));
                      }}
                      className="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white focus:outline-none focus:border-amber-400"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-300">
                      Мин. время недоступности (сек)
                    </label>
                    <input
                      type="number"
                      min={10}
                      max={1800}
                      value={webhookCfg.serverDownMinSec ?? 45}
                      onChange={(e) => {
                        const v = Math.max(10, Math.min(1800, Number(e.target.value) || 45));
                        isDirtyRef.current = true;
                        setWebhookCfg((p) => ({ ...p, serverDownMinSec: v }));
                      }}
                      className="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white focus:outline-none focus:border-amber-400"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-300">
                      Пауза между повторами (сек)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={7200}
                      value={webhookCfg.serverStatusCooldownSec ?? 120}
                      onChange={(e) => {
                        const v = Math.max(0, Math.min(7200, Number(e.target.value) || 0));
                        isDirtyRef.current = true;
                        setWebhookCfg((p) => ({ ...p, serverStatusCooldownSec: v }));
                      }}
                      className="w-full px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white focus:outline-none focus:border-amber-400"
                    />
                  </div>
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div className="flex-1 space-y-1">
                  <label className="text-[11px] font-bold text-slate-300">
                    Команды-жалобы игроков в чате (через запятую):
                  </label>
                  <input
                    type="text"
                    value={keywordsText}
                    onChange={(e) => {
                      isDirtyRef.current = true;
                      setKeywordsText(e.target.value);
                    }}
                    placeholder="!report, !admin, !жалоба"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-amber-400"
                  />
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={testingWebhook}
                    onClick={() => void handleTestWebhooks()}
                    className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-sky-300 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{testingWebhook ? 'Отправка...' : 'Тест'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={savingWebhook}
                    onClick={() => void handleSaveWebhooks()}
                    className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-extrabold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{savingWebhook ? 'Сохранение...' : 'Сохранить'}</span>
                  </button>
                </div>
              </div>

              {testResult && (
                <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs flex items-center gap-2 text-slate-200">
                  {testResult.startsWith('Успешно') ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                  )}
                  <span>{testResult}</span>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 2. Team Quick Templates (Synced across Desktop + Android) */}
      <div className="p-4 rounded-2xl bg-slate-900/90 border border-amber-500/35 space-y-3.5">
        <div>
          <div className="text-sm font-bold text-white flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-amber-400" />
            <span>Командные быстрые шаблоны (Баны, Кики, Ответы в чат)</span>
          </div>
          <p className="text-[11px] text-slate-400 mt-0.5">
            Синхронизируются для всей команды администраторов — доступны в 1 нажатие на ПК, в палитре Ctrl+K и на смартфоне.
          </p>
        </div>

        {/* Add form */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 p-3 rounded-xl bg-slate-950/80 border border-slate-800">
          <select
            value={newTplCategory}
            onChange={(e) => setNewTplCategory(e.target.value as any)}
            className="sm:col-span-3 px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
          >
            <option value="banReasons">🔨 Причина бана</option>
            <option value="kickReasons">👢 Причина кика</option>
            <option value="chatReplies">💬 Ответ в чат</option>
          </select>
          <input
            type="text"
            value={newTplLabel}
            onChange={(e) => setNewTplLabel(e.target.value)}
            placeholder="Кнопка (напр. Тимкилл)"
            className="sm:col-span-3 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
          />
          <input
            type="text"
            value={newTplText}
            onChange={(e) => setNewTplText(e.target.value)}
            placeholder="Полный текст причины или сообщения..."
            className={`${newTplCategory === 'banReasons' ? 'sm:col-span-3' : 'sm:col-span-4'} px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white`}
          />
          {newTplCategory === 'banReasons' && (
            <input
              type="text"
              value={newTplDuration}
              onChange={(e) => setNewTplDuration(e.target.value)}
              placeholder="Срок (24 часа)"
              className="sm:col-span-1 px-2 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
            />
          )}
          <button
            type="button"
            disabled={savingTpl}
            onClick={() => void handleAddTemplate()}
            className="sm:col-span-2 px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Добавить</span>
          </button>
        </div>

        {/* Lists */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {(
            [
              { key: 'banReasons', title: 'Причины бана', icon: Ban, color: 'text-rose-400' },
              { key: 'kickReasons', title: 'Причины кика', icon: UserX, color: 'text-amber-400' },
              { key: 'chatReplies', title: 'Ответы в чат', icon: MessageSquare, color: 'text-sky-400' },
            ] as const
          ).map((sec) => {
            const Icon = sec.icon;
            const items = quickTemplates[sec.key] || [];
            return (
              <div key={sec.key} className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
                <div className="text-xs font-bold text-white flex items-center gap-1.5">
                  <Icon className={`w-3.5 h-3.5 ${sec.color}`} />
                  <span>{sec.title} ({items.length})</span>
                </div>
                <div className="space-y-1.5 max-h-44 overflow-y-auto">
                  {items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-2 p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-slate-200 truncate">
                          {item.label}
                          {item.duration ? (
                            <span className="ml-1.5 text-[9px] font-mono text-rose-300">
                              [{item.duration}]
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[10px] text-slate-400 break-words">{item.text}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteTemplate(sec.key, item.id)}
                        className="p-1 text-slate-500 hover:text-rose-400 shrink-0 cursor-pointer"
                        title="Удалить шаблон"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
