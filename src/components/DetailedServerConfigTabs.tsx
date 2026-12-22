import React, { useMemo, useState } from 'react';
import {
  Code2,
  Eye,
  EyeOff,
  Gamepad2,
  Gauge,
  Loader2,
  Network,
  RotateCcw,
  Save,
  Server,
  Shield,
  SlidersHorizontal,
} from 'lucide-react';
import {
  ARMA3_CREATOR_DLCS,
  createDefaultArmaBasicCfgSettings,
  createDefaultArmaCliFlags,
  createDefaultArmaDetailedSettings,
  createDefaultArmaDifficultySettings,
  createDefaultArmaRawCfgOverrides,
  type ArmaBasicCfgSettings,
  type ArmaCliFlags,
  type ArmaDifficultyProfileSettings,
  type ArmaMissionEntry,
  type ArmaRawCfgOverrides,
  type ArmaServerDetailedSettings,
  type WindowsProcessPriority,
} from '../types/node-protocol';
import {
  generateArmaProfileContent,
  generateBasicCfgContent,
  generateServerCfgContent,
} from '../services/serverCfgGenerator';

export interface DetailedServerConfigTabsProps {
  settings: ArmaServerDetailedSettings;
  onChange: (next: ArmaServerDetailedSettings) => void;
  basicCfgSettings?: ArmaBasicCfgSettings;
  onChangeBasicCfg?: (next: ArmaBasicCfgSettings) => void;
  difficultySettings?: ArmaDifficultyProfileSettings;
  onChangeDifficulty?: (next: ArmaDifficultyProfileSettings) => void;
  cliFlags?: ArmaCliFlags;
  onChangeCliFlags?: (next: ArmaCliFlags) => void;
  missions?: ArmaMissionEntry[];
  creatorDlcs?: string[];
  onChangeCreatorDlcs?: (next: string[]) => void;
  processPriority?: WindowsProcessPriority;
  onChangeProcessPriority?: (next: WindowsProcessPriority) => void;
  serverCpuAffinity?: string;
  onChangeServerCpuAffinity?: (next: string) => void;
  hcCpuAffinity?: string;
  onChangeHcCpuAffinity?: (next: string) => void;
  rawOverrides?: ArmaRawCfgOverrides;
  onChangeRawOverrides?: (next: ArmaRawCfgOverrides) => void;
  onSaveAndApply: () => void;
  isSaving?: boolean;
  gameType?: 'arma3' | 'arma2oa';
  onStartHc?: () => void;
  isStartingHc?: boolean;
}

type DetailedTabKey =
  | 'server'
  | 'gameplay'
  | 'misc'
  | 'limits'
  | 'network_cli'
  | 'difficulty';

interface SettingCardProps {
  title: string;
  description: string;
  cfgKey?: string;
  children: React.ReactNode;
}

const SettingCard: React.FC<SettingCardProps> = ({
  title,
  description,
  cfgKey,
  children,
}) => (
  <div className="rounded-xl bg-slate-950/90 border border-slate-800/90 p-3 flex flex-col justify-between gap-2.5">
    <div className="space-y-0.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-100">{title}</div>
        {cfgKey && (
          <span className="font-mono text-[10px] text-amber-400/80 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded shrink-0">
            {cfgKey}
          </span>
        )}
      </div>
      <p className="text-[11px] leading-snug text-slate-400">{description}</p>
    </div>
    <div>{children}</div>
  </div>
);

interface ToggleCardProps {
  title: string;
  description: string;
  cfgKey?: string;
  checked: boolean;
  onChange: (val: boolean) => void;
}

const ToggleCard: React.FC<ToggleCardProps> = ({
  title,
  description,
  cfgKey,
  checked,
  onChange,
}) => (
  <div className="rounded-xl bg-slate-950/90 border border-slate-800/90 p-3 flex items-start justify-between gap-3">
    <div className="space-y-0.5 min-w-0">
      <div className="flex items-center flex-wrap gap-1.5">
        <span className="text-xs font-semibold text-slate-100">{title}</span>
        {cfgKey && (
          <span className="font-mono text-[10px] text-amber-400/80 bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 rounded">
            {cfgKey}
          </span>
        )}
      </div>
      <p className="text-[11px] leading-snug text-slate-400">{description}</p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer border ${
        checked
          ? 'bg-emerald-500/90 border-emerald-400'
          : 'bg-slate-800 border-slate-700'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  </div>
);

export const DetailedServerConfigTabs: React.FC<DetailedServerConfigTabsProps> = ({
  settings,
  onChange,
  basicCfgSettings,
  onChangeBasicCfg,
  difficultySettings,
  onChangeDifficulty,
  cliFlags,
  onChangeCliFlags,
  missions,
  creatorDlcs = [],
  onChangeCreatorDlcs,
  processPriority = 'Normal',
  onChangeProcessPriority,
  serverCpuAffinity = '',
  onChangeServerCpuAffinity,
  hcCpuAffinity = '',
  onChangeHcCpuAffinity,
  rawOverrides,
  onChangeRawOverrides,
  onSaveAndApply,
  isSaving = false,
  gameType = 'arma3',
  onStartHc,
  isStartingHc = false,
}) => {
  const [activeTab, setActiveTab] = useState<DetailedTabKey>('server');
  const [showCfgPreview, setShowCfgPreview] = useState(false);
  const [previewKind, setPreviewKind] = useState<'server' | 'basic' | 'profile'>('server');

  const effectiveBasic = useMemo(
    () => basicCfgSettings ?? createDefaultArmaBasicCfgSettings(),
    [basicCfgSettings]
  );
  const effectiveDifficulty = useMemo(
    () => difficultySettings ?? createDefaultArmaDifficultySettings(),
    [difficultySettings]
  );
  const effectiveCliFlags = useMemo(
    () => cliFlags ?? createDefaultArmaCliFlags(),
    [cliFlags]
  );
  const effectiveRaw = useMemo(
    () => rawOverrides ?? createDefaultArmaRawCfgOverrides(),
    [rawOverrides]
  );

  const update = <K extends keyof ArmaServerDetailedSettings>(
    key: K,
    value: ArmaServerDetailedSettings[K]
  ) => {
    onChange({ ...settings, [key]: value });
  };

  const updateBasic = <K extends keyof ArmaBasicCfgSettings>(
    key: K,
    value: ArmaBasicCfgSettings[K]
  ) => {
    onChangeBasicCfg?.({ ...effectiveBasic, [key]: value });
  };

  const updateDiff = <K extends keyof ArmaDifficultyProfileSettings>(
    key: K,
    value: ArmaDifficultyProfileSettings[K]
  ) => {
    onChangeDifficulty?.({ ...effectiveDifficulty, [key]: value });
  };

  const updateCli = <K extends keyof ArmaCliFlags>(
    key: K,
    value: ArmaCliFlags[K]
  ) => {
    onChangeCliFlags?.({ ...effectiveCliFlags, [key]: value });
  };

  const generatedCfgText = useMemo(() => {
    if (previewKind === 'basic') return generateBasicCfgContent(effectiveBasic);
    if (previewKind === 'profile') return generateArmaProfileContent(effectiveDifficulty);
    return generateServerCfgContent(settings, missions);
  }, [previewKind, settings, missions, effectiveBasic, effectiveDifficulty]);

  const inputCls =
    'w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700/80 text-xs text-white font-mono focus:outline-none focus:border-amber-500';
  const selectCls =
    'w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700/80 text-xs text-white focus:outline-none focus:border-amber-500';
  const textareaCls =
    'w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700/80 text-xs text-white font-mono focus:outline-none focus:border-amber-500 min-h-[68px]';

  const tabs: Array<{ id: DetailedTabKey; label: string; icon: React.ReactNode }> = [
    { id: 'server', label: 'Сервер (Server)', icon: <Server className="w-3.5 h-3.5" /> },
    { id: 'gameplay', label: 'Геймплей (Gameplay)', icon: <Gamepad2 className="w-3.5 h-3.5" /> },
    { id: 'misc', label: 'Прочее (Misc)', icon: <SlidersHorizontal className="w-3.5 h-3.5" /> },
    { id: 'limits', label: 'Лимиты (Limits)', icon: <Gauge className="w-3.5 h-3.5" /> },
    { id: 'network_cli', label: 'Сеть basic.cfg & CLI', icon: <Network className="w-3.5 h-3.5" /> },
    { id: 'difficulty', label: 'Сложность (.Arma3Profile)', icon: <Shield className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="space-y-4">
      {/* Навигация по 6 вкладкам FASTER-настроек */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
        <div className="flex flex-wrap items-center gap-1.5">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === tab.id
                  ? 'bg-sky-600 text-white border border-sky-400/50'
                  : 'bg-slate-950 text-slate-300 border border-slate-800 hover:bg-slate-800'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowCfgPreview((v) => !v)}
            className="inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs text-slate-200 cursor-pointer"
          >
            {showCfgPreview ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            <span>{showCfgPreview ? 'Скрыть конфиги' : 'Предпросмотр CFG'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onChange(
                createDefaultArmaDetailedSettings({
                  serverName: settings.serverName,
                  playerLimit: settings.playerLimit,
                })
              );
              onChangeBasicCfg?.(createDefaultArmaBasicCfgSettings());
              onChangeDifficulty?.(createDefaultArmaDifficultySettings());
              onChangeCliFlags?.(createDefaultArmaCliFlags());
            }}
            className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs text-slate-300 cursor-pointer"
            title="Сбросить все параметры к стандартным значениям"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Сбросить</span>
          </button>
        </div>
      </div>

      {showCfgPreview && (
        <div className="rounded-xl bg-slate-950 border border-sky-500/30 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-sky-300 font-semibold">
            <div className="inline-flex items-center flex-wrap gap-2">
              <Code2 className="w-4 h-4" />
              <span>Файл конфигурации:</span>
              <div className="inline-flex items-center space-x-1">
                {(
                  [
                    { id: 'server', label: 'server.cfg' },
                    { id: 'basic', label: 'basic.cfg' },
                    { id: 'profile', label: `${effectiveDifficulty.profileName || 'Arma3Server'}.Arma3Profile` },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setPreviewKind(item.id)}
                    className={`px-2 py-0.5 rounded font-mono text-[11px] cursor-pointer ${
                      previewKind === item.id
                        ? 'bg-sky-600 text-white'
                        : 'bg-slate-900 text-slate-300 border border-slate-700'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <label className="inline-flex items-center space-x-2 text-[11px] font-medium text-amber-300 cursor-pointer">
              <input
                type="checkbox"
                checked={
                  previewKind === 'server'
                    ? effectiveRaw.useRawServerCfg
                    : previewKind === 'basic'
                    ? effectiveRaw.useRawBasicCfg
                    : effectiveRaw.useRawProfileCfg
                }
                onChange={(e) => {
                  const enabled = e.target.checked;
                  if (!onChangeRawOverrides) return;
                  if (previewKind === 'server') {
                    onChangeRawOverrides({
                      ...effectiveRaw,
                      useRawServerCfg: enabled,
                      serverCfgText: effectiveRaw.serverCfgText || generateServerCfgContent(settings, missions),
                    });
                  } else if (previewKind === 'basic') {
                    onChangeRawOverrides({
                      ...effectiveRaw,
                      useRawBasicCfg: enabled,
                      basicCfgText: effectiveRaw.basicCfgText || generateBasicCfgContent(effectiveBasic),
                    });
                  } else {
                    onChangeRawOverrides({
                      ...effectiveRaw,
                      useRawProfileCfg: enabled,
                      profileCfgText: effectiveRaw.profileCfgText || generateArmaProfileContent(effectiveDifficulty),
                    });
                  }
                }}
              />
              <span>Режим Raw-редактора (ручная правка текста)</span>
            </label>
          </div>
          {(previewKind === 'server' && effectiveRaw.useRawServerCfg) ||
          (previewKind === 'basic' && effectiveRaw.useRawBasicCfg) ||
          (previewKind === 'profile' && effectiveRaw.useRawProfileCfg) ? (
            <div className="space-y-1.5">
              <textarea
                rows={12}
                value={
                  previewKind === 'server'
                    ? effectiveRaw.serverCfgText
                    : previewKind === 'basic'
                    ? effectiveRaw.basicCfgText
                    : effectiveRaw.profileCfgText
                }
                onChange={(e) => {
                  if (!onChangeRawOverrides) return;
                  if (previewKind === 'server') {
                    onChangeRawOverrides({ ...effectiveRaw, serverCfgText: e.target.value });
                  } else if (previewKind === 'basic') {
                    onChangeRawOverrides({ ...effectiveRaw, basicCfgText: e.target.value });
                  } else {
                    onChangeRawOverrides({ ...effectiveRaw, profileCfgText: e.target.value });
                  }
                }}
                className="w-full rounded-lg bg-slate-900 border border-amber-500/40 p-3 text-[11px] font-mono text-amber-200 focus:outline-none focus:border-amber-400"
              />
              <div className="flex justify-between items-center text-[10px] text-amber-300/80">
                <span>Активен Raw Mode: при сохранении на ноду запишется именно этот текст.</span>
                <button
                  type="button"
                  onClick={() => {
                    if (!onChangeRawOverrides) return;
                    if (previewKind === 'server') {
                      onChangeRawOverrides({ ...effectiveRaw, serverCfgText: generateServerCfgContent(settings, missions) });
                    } else if (previewKind === 'basic') {
                      onChangeRawOverrides({ ...effectiveRaw, basicCfgText: generateBasicCfgContent(effectiveBasic) });
                    } else {
                      onChangeRawOverrides({ ...effectiveRaw, profileCfgText: generateArmaProfileContent(effectiveDifficulty) });
                    }
                  }}
                  className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                >
                  Перегенерировать из формы
                </button>
              </div>
            </div>
          ) : (
            <pre className="max-h-64 overflow-y-auto rounded-lg bg-slate-900/90 border border-slate-800 p-3 text-[11px] font-mono text-emerald-300 whitespace-pre-wrap">
              {generatedCfgText}
            </pre>
          )}
        </div>
      )}

      {/* ================= ВКЛАДКА 1: SERVER (29 ПОЛЕЙ) ================= */}
      {activeTab === 'server' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <SettingCard
            title="Имя сервера (Server Name)"
            description="Название сервера, отображаемое в браузере серверов игры."
            cfgKey="hostname"
          >
            <input
              type="text"
              value={settings.serverName}
              onChange={(e) => update('serverName', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Пароль сервера (Server Password)"
            description="Пароль для входа игроков на сервер (оставьте пустым, чтобы сохранить текущее значение на сервере)."
            cfgKey="password"
          >
            <input
              type="password"
              value={settings.serverPassword}
              onChange={(e) => update('serverPassword', e.target.value)}
              placeholder="Сохранён на сервере (оставьте пустым, чтобы не менять)"
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Пароль администратора (Admin Password)"
            description="Пароль для получения прав внутриигрового администратора (#login)."
            cfgKey="passwordAdmin"
          >
            <input
              type="password"
              value={settings.adminPassword}
              onChange={(e) => update('adminPassword', e.target.value)}
              placeholder="Сохранён на сервере (оставьте пустым, чтобы не менять)"
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Командный пароль (Command Password)"
            description="Пароль для серверного скриптинга serverCommand (необязательно)."
            cfgKey="serverCommandPassword"
          >
            <input
              type="password"
              value={settings.commandPassword}
              onChange={(e) => update('commandPassword', e.target.value)}
              placeholder="Сохранён на сервере (оставьте пустым, чтобы не менять)"
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Пароль BattlEye RCON (RCON Password)"
            description="Пароль RCON для удаленного управления и проброса в BEServer_x64.cfg."
            cfgKey="RConPassword"
          >
            <input
              type="password"
              value={settings.rconPassword}
              onChange={(e) => update('rconPassword', e.target.value)}
              placeholder="Сохранён на сервере (оставьте пустым, чтобы не менять)"
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Администраторы сервера (Server Admins)"
            description='Список Steam64 ID через запятую, например "76561198...","76561199...".'
            cfgKey="admins[]"
          >
            <input
              type="text"
              value={settings.serverAdmins}
              onChange={(e) => update('serverAdmins', e.target.value)}
              placeholder='"76561198000000001","76561198000000002"'
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Приветствие (MOTD)"
            description='Сообщения приветствия в чат при входе игроков (в кавычках через запятую или построчно).'
            cfgKey="motd[]"
          >
            <textarea
              value={settings.motd}
              onChange={(e) => update('motd', e.target.value)}
              className={textareaCls}
            />
          </SettingCard>

          <SettingCard
            title="Интервал MOTD (MOTD Interval)"
            description="Интервал в секундах между строками приветствия (по умолчанию 300)."
            cfgKey="motdInterval"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={1}
                value={settings.motdInterval}
                onChange={(e) => update('motdInterval', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Лимит игроков (Player Limit)"
            description="Максимальное количество игроков (слотов) на сервере."
            cfgKey="maxPlayers"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={1}
                max={256}
                value={settings.playerLimit}
                onChange={(e) => update('playerLimit', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">игроков</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Загружаемые моды (Load Mods)"
            description="Папки клиентских/общих модов через точку с запятой (параметр -mod=)."
            cfgKey="-mod="
          >
            <textarea
              value={settings.loadMods}
              onChange={(e) => update('loadMods', e.target.value)}
              placeholder="@CBA_A3; @ace; @CUP_Weapons"
              className={textareaCls}
            />
          </SettingCard>

          <SettingCard
            title="Серверные моды (Load Server Mods)"
            description={
              gameType === 'arma3'
                ? 'Моды только для сервера (-serverMod=, не требуются клиентам).'
                : 'Дополнительные серверные моды (для Arma 2 OA объединяются в -mod=).'
            }
            cfgKey="-serverMod="
          >
            <textarea
              value={settings.loadServerMods}
              onChange={(e) => update('loadServerMods', e.target.value)}
              placeholder="@ServerTools; @ExtDB3"
              className={textareaCls}
            />
          </SettingCard>

          <SettingCard
            title="Опциональные клиентские моды (Client Mods)"
            description="Дополнительные моды клиента (например @Enhanced_Movement), ключи которых разрешены на сервере."
            cfgKey="clientMods"
          >
            <textarea
              value={settings.clientMods}
              onChange={(e) => update('clientMods', e.target.value)}
              placeholder="@Enhanced_Movement"
              className={textareaCls}
            />
          </SettingCard>

          <ToggleCard
            title="Автоматическое управление CFG (Manage Cfgs)"
            description="Если включено, панель сама генерирует и перезаписывает server.cfg и BEServer_x64.cfg на ноде."
            checked={settings.manageCfgs}
            onChange={(val) => update('manageCfgs', val)}
          />

          <ToggleCard
            title="Привязка IP сервера и RCON (Server/RCON IP Binding)"
            description="Передает параметр -ip= и RConIP в конфиг BattlEye при запуске."
            cfgKey="-ip / RConIP"
            checked={settings.serverRconIpBinding}
            onChange={(val) => update('serverRconIpBinding', val)}
          />

          <ToggleCard
            title="Запретить дубликаты ID (Disallow Duplicate Game Ids)"
            description="Кикает игроков с одинаковым Steam/Game ID при одновременном подключении."
            cfgKey="kickDuplicate"
            checked={settings.disallowDuplicateGameIds}
            onChange={(val) => update('disallowDuplicateGameIds', val)}
          />

          <ToggleCard
            title="Проверка подписей аддонов (Addon Signature Verification)"
            description="Проверяет .bisign подписи клиентских модов по .bikey ключам сервера (verifySignatures = 2)."
            cfgKey="verifySignatures"
            checked={settings.addonSignatureVerification}
            onChange={(val) => update('addonSignatureVerification', val)}
          />

          <SettingCard
            title="Разрешить File Patching клиентам (Allow Client File Patching)"
            description="Определяет, каким клиентам разрешено подключаться с активным -filePatching."
            cfgKey="allowedFilePatching"
          >
            <select
              value={settings.allowClientFilePatching}
              onChange={(e) =>
                update('allowClientFilePatching', e.target.value as '0' | '1' | '2')
              }
              className={selectCls}
            >
              <option value="0">0 — Запретить всем (по умолчанию)</option>
              <option value="1">1 — Только Headless Clients</option>
              <option value="2">2 — Разрешить всем клиентам</option>
            </select>
          </SettingCard>

          <SettingCard
            title="Исключения File Patching (Client File Patching Exceptions)"
            description="Steam64 ID клиентов, которым разрешен -filePatching независимо от глобальной политики."
            cfgKey="filePatchingExceptions[]"
          >
            <input
              type="text"
              value={settings.clientFilePatchingExceptions}
              onChange={(e) => update('clientFilePatchingExceptions', e.target.value)}
              placeholder='"76561198...","76561199..."'
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Минимальная версия клиента (Minimum Client Version)"
            description="Минимальный билд игры клиента для допуска на сервер (requiredBuild)."
            cfgKey="requiredBuild"
          >
            <input
              type="text"
              value={settings.minimumClientVersion}
              onChange={(e) => update('minimumClientVersion', e.target.value)}
              placeholder="Напр. 152150"
              className={inputCls}
            />
          </SettingCard>

          <ToggleCard
            title="Принудительный LAN-режим (Force LAN Mode)"
            description="Сервер работает только в локальной сети (loopback = true) без публикации в Steam."
            cfgKey="loopback"
            checked={settings.forceLanMode}
            onChange={(val) => update('forceLanMode', val)}
          />

          <SettingCard
            title="Количество Headless Clients (Headless Clients To Launch)"
            description="Количество экземпляров HC, запускаемых на ноде для разгрузки ИИ."
            cfgKey="HC count"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={0}
                max={12}
                value={settings.headlessClientsToLaunch}
                onChange={(e) => update('headlessClientsToLaunch', Number(e.target.value))}
                className={inputCls}
              />
              {onStartHc && (
                <button
                  type="button"
                  disabled={isStartingHc}
                  onClick={onStartHc}
                  className="px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold shrink-0 cursor-pointer disabled:opacity-50"
                >
                  {isStartingHc ? 'Запуск...' : 'Запустить HC'}
                </button>
              )}
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут запуска HC (Headless Clients Launch Time Limit)"
            description="Максимальное время ожидания запуска каждого Headless Client."
            cfgKey="HC timeout"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={10}
                value={settings.headlessClientsLaunchTimeLimit}
                onChange={(e) =>
                  update('headlessClientsLaunchTimeLimit', Number(e.target.value))
                }
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="IP-адреса Headless Clients (Headless Client IPs)"
            description='Доверенные IP-адреса HC без ограничения трафика/пинга (формат "127.0.0.1").'
            cfgKey="headlessClients[]"
          >
            <input
              type="text"
              value={settings.headlessClientIps}
              onChange={(e) => update('headlessClientIps', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <ToggleCard
            title="Файл параметров запуска HC (Use Headless Client Startup Parameters File)"
            description="Использовать внешний файл параметров при запуске процессов Headless Client."
            checked={settings.useHeadlessClientStartupParamsFile}
            onChange={(val) => update('useHeadlessClientStartupParamsFile', val)}
          />

          <SettingCard
            title="Локальные IP Headless Clients (Local Headless Client IPs)"
            description="IP-адреса локальных HC с неограниченной пропускной способностью."
            cfgKey="localClient[]"
          >
            <input
              type="text"
              value={settings.localHeadlessClientIps}
              onChange={(e) => update('localHeadlessClientIps', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Ограничение FPS сервера (FPS Limit)"
            description="Лимит тикрейта/FPS сервера (рекомендуется 50–120 FPS для снижения нагрузки на CPU)."
            cfgKey="-limitFPS="
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={0}
                max={500}
                value={settings.fpsLimit}
                onChange={(e) => update('fpsLimit', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">fps</span>
            </div>
          </SettingCard>

          <ToggleCard
            title="Включить UPnP (Enable UPnP)"
            description="Автоматический проброс портов через маршрутизатор по UPnP."
            cfgKey="upnp"
            checked={settings.enableUpnp}
            onChange={(val) => update('enableUpnp', val)}
          />

          <SettingCard
            title="Доп. параметры запуска (Additional Server Startup Parameters)"
            description="Дополнительные ключи командной строки (напр. -enableHT -hugePages -debug)."
            cfgKey="CLI args"
          >
            <input
              type="text"
              value={settings.additionalServerStartupParams}
              onChange={(e) => update('additionalServerStartupParams', e.target.value)}
              placeholder="-enableHT -hugePages"
              className={inputCls}
            />
          </SettingCard>

          <div className="lg:col-span-2">
            <ToggleCard
              title="Использовать файл параметров запуска сервера (Use Server Startup Parameters File)"
              description="Загружать параметры запуска из файла server_startup_params.txt (полезно при большом числе флагов)."
              cfgKey="-par="
              checked={settings.useServerStartupParamsFile}
              onChange={(val) => update('useServerStartupParamsFile', val)}
            />
          </div>
        </div>
      )}

      {/* ================= ВКЛАДКА 2: GAMEPLAY (14 ПОЛЕЙ) ================= */}
      {activeTab === 'gameplay' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <ToggleCard
            title="Пропуск лобби (Skip Lobby)"
            description="Входящие игроки автоматически пропускают экран выбора ролей/лобби."
            cfgKey="skipLobby"
            checked={settings.skipLobby}
            onChange={(val) => update('skipLobby', val)}
          />

          <SettingCard
            title="Мин. игроков для голосования за миссию (Minimum Players For Mission Selection)"
            description="Минимальное количество игроков перед отображением экрана выбора миссии."
            cfgKey="voteMissionPlayers"
          >
            <input
              type="number"
              min={1}
              value={settings.minPlayersForMissionSelection}
              onChange={(e) =>
                update('minPlayersForMissionSelection', Number(e.target.value))
              }
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Минимальный порог голосования (Minimum Voting Threshold)"
            description="Доля голосов игроков (от 0.00 до 1.00), необходимая для принятия решения."
            cfgKey="voteThreshold"
          >
            <input
              type="number"
              step="0.01"
              min={0}
              max={1}
              value={settings.minVotingThreshold}
              onChange={(e) => update('minVotingThreshold', Number(e.target.value))}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Продвинутая летная модель (Advanced Flight Model)"
            description="Режим симуляции вертолетов RotorLib на сервере."
            cfgKey="forceRotorLibSimulation"
          >
            <select
              value={settings.advancedFlightModel}
              onChange={(e) =>
                update('advancedFlightModel', e.target.value as '-1' | '1' | '2')
              }
              className={selectCls}
            >
              <option value="-1">-1 — Игрок решает сам (по умолчанию)</option>
              <option value="1">1 — Принудительно включена</option>
              <option value="2">2 — Принудительно выключена</option>
            </select>
          </SettingCard>

          <ToggleCard
            title="Отключить голосовой чат (Disable Voice Chat)"
            description="Полностью отключает встроенный голосовой чат (VoN) для всех игроков."
            cfgKey="disableVoN"
            checked={settings.disableVoiceChat}
            onChange={(val) => update('disableVoiceChat', val)}
          />

          <SettingCard
            title="Кодек голосового чата (Voice Chat Codec)"
            description="Тип аудиокодека, используемого для встроенной голосовой связи."
            cfgKey="vonCodec"
          >
            <select
              value={settings.voiceChatCodec}
              onChange={(e) => update('voiceChatCodec', e.target.value as '0' | '1')}
              className={selectCls}
            >
              <option value="1">1 — Новый кодек OPUS (по умолчанию)</option>
              <option value="0">0 — Старый кодек SPEEX</option>
            </select>
          </SettingCard>

          <SettingCard
            title="Качество голосового чата (Voice Chat Quality)"
            description="Диапазон 1–10 (8kHz), 11–20 (16kHz), 21–30 (32kHz SPEEX / 48kHz OPUS)."
            cfgKey="vonCodecQuality"
          >
            <input
              type="number"
              min={1}
              max={30}
              value={settings.voiceChatQuality}
              onChange={(e) => update('voiceChatQuality', Number(e.target.value))}
              className={inputCls}
            />
          </SettingCard>

          <ToggleCard
            title="Запускать миссию сразу (Start Mission Immediately)"
            description="Автоматически стартует миссию без ожидания игроков (-autoInit). Требует Persistent Mission."
            cfgKey="-autoInit"
            checked={settings.startMissionImmediately}
            onChange={(val) => update('startMissionImmediately', val)}
          />

          <ToggleCard
            title="Непрерывная миссия (Persistent Mission)"
            description="Миссия продолжает работать при выходе всех игроков. Обязательно для -autoInit."
            cfgKey="persistent"
            checked={settings.persistentMission}
            onChange={(val) => update('persistentMission', val)}
          />

          <ToggleCard
            title="Автоматический выбор следующей миссии (Enable Automatic Mission Selection)"
            description="Автоматически запускает следующую миссию из цикла при переходе в лобби."
            cfgKey="autoSelectMission"
            checked={settings.enableAutomaticMissionSelection}
            onChange={(val) => update('enableAutomaticMissionSelection', val)}
          />

          <ToggleCard
            title="Случайный порядок миссий (Enable Random Mission Order)"
            description="Выбирает случайную миссию из цикла ротации вместо последовательного порядка."
            cfgKey="randomMissionOrder"
            checked={settings.enableRandomMissionOrder}
            onChange={(val) => update('enableRandomMissionOrder', val)}
          />

          <ToggleCard
            title="Разрешить метки и линии на карте (Enable Map Lines/Markers)"
            description="Позволяет игрокам рисовать линии и ставить пользовательские метки на карте."
            cfgKey="drawingInMap"
            checked={settings.enableMapLinesMarkers}
            onChange={(val) => update('enableMapLinesMarkers', val)}
          />

          <ToggleCard
            title="Разрешить очки из профиля игрока (Allow Profile Glasses)"
            description="Если выключено, очки/аксессуары из профиля клиента игнорируются сервером."
            cfgKey="allowProfileGlasses"
            checked={settings.allowProfileGlasses}
            onChange={(val) => update('allowProfileGlasses', val)}
          />

          <SettingCard
            title="Принудительная сложность (Enforce Difficulty)"
            description="Принудительно задает уровень сложности на сервере (Recruit, Regular, Veteran, Custom)."
            cfgKey="difficulty"
          >
            <select
              value={settings.enforceDifficulty}
              onChange={(e) =>
                update(
                  'enforceDifficulty',
                  e.target.value as 'Recruit' | 'Regular' | 'Veteran' | 'Custom'
                )
              }
              className={selectCls}
            >
              <option value="Recruit">Recruit (Новичок)</option>
              <option value="Regular">Regular (Обычный)</option>
              <option value="Veteran">Veteran (Ветеран)</option>
              <option value="Custom">Custom (Пользовательский)</option>
            </select>
          </SettingCard>
        </div>
      )}

      {/* ================= ВКЛАДКА 3: MISCELLANEOUS (20 ПОЛЕЙ) ================= */}
      {activeTab === 'misc' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <ToggleCard
            title="Включить телеметрию Arma 3 Analytics (Enable Statistics)"
            description="Отправляет обезличенную аналитику и статистику работы сервера."
            cfgKey="statisticsEnabled"
            checked={settings.enableStatistics}
            onChange={(val) => update('enableStatistics', val)}
          />

          <SettingCard
            title="Разрешенные расширения файлов (Allowed File Extensions)"
            description="Расширения файлов, разрешенные к чтению через команду SQF loadFile."
            cfgKey="allowedLoadFileExtensions[]"
          >
            <input
              type="text"
              value={settings.allowedFileExtensions}
              onChange={(e) => update('allowedFileExtensions', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Разрешенные расширения Preprocess (Allowed Preprocess File Extensions)"
            description="Расширения, доступные для preprocessFile / preprocessFileLineNumbers."
            cfgKey="allowedPreprocessFileExtensions[]"
          >
            <input
              type="text"
              value={settings.allowedPreprocessFileExtensions}
              onChange={(e) => update('allowedPreprocessFileExtensions', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Разрешенные HTML-расширения (Allowed HTML Extensions)"
            description="Расширения файлов и URL, разрешенные к загрузке командой htmlLoad."
            cfgKey="allowedHTMLLoadExtensions[]"
          >
            <input
              type="text"
              value={settings.allowedHtmlExtensions}
              onChange={(e) => update('allowedHtmlExtensions', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Формат меток времени в логе (Log Time Stamp Format)"
            description="Формат времени в RPT-логах сервера."
            cfgKey="timeStampFormat"
          >
            <select
              value={settings.logTimeStampFormat}
              onChange={(e) =>
                update('logTimeStampFormat', e.target.value as 'none' | 'short' | 'full')
              }
              className={selectCls}
            >
              <option value="none">None (по умолчанию)</option>
              <option value="short">Short (короткий)</option>
              <option value="full">Full (полный с датой)</option>
            </select>
          </SettingCard>

          <ToggleCard
            title="Логировать данные игроков (Log Player Info)"
            description="Записывает полосу пропускания и десинхронизацию игроков каждые 60 секунд."
            cfgKey="logPlayerInfo"
            checked={settings.logPlayerInfo}
            onChange={(val) => update('logPlayerInfo', val)}
          />

          <SettingCard
            title="Скрипт при входе игрока (Run Script On User Connected)"
            description="Серверный обработчик события подключения игрока."
            cfgKey="onUserConnected"
          >
            <input
              type="text"
              value={settings.runScriptOnUserConnected}
              onChange={(e) => update('runScriptOnUserConnected', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Скрипт при выходе игрока (Run Script On User Disconnected)"
            description="Серверный обработчик отключения игрока."
            cfgKey="onUserDisconnected"
          >
            <input
              type="text"
              value={settings.runScriptOnUserDisconnected}
              onChange={(e) => update('runScriptOnUserDisconnected', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Скрипт при дубле ID (Run Script On Double ID Detected)"
            description="Скрипт при обнаружении второго подключения с тем же Player ID."
            cfgKey="doubleIdDetected"
          >
            <input
              type="text"
              value={settings.runScriptOnDoubleIdDetected}
              onChange={(e) => update('runScriptOnDoubleIdDetected', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Скрипт при кике игрока (Run Script On User Kicked)"
            description="Обработчик принудительного кика игрока сервером."
            cfgKey="onUserKicked"
          >
            <input
              type="text"
              value={settings.runScriptOnUserKicked}
              onChange={(e) => update('runScriptOnUserKicked', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Скрипт при неподписанных данных (Run Script On Unsigned Data)"
            description="Обработчик при обнаружении файлов без цифровой подписи."
            cfgKey="onUnsignedData"
          >
            <input
              type="text"
              value={settings.runScriptOnUnsignedData}
              onChange={(e) => update('runScriptOnUnsignedData', e.target.value)}
              placeholder='kick (_this select 0)'
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Скрипт при модифицированных данных (Run Script On Hacked Data)"
            description="Обработчик при обнаружении модифицированного подписанного PBO."
            cfgKey="onHackedData"
          >
            <input
              type="text"
              value={settings.runScriptOnHackedData}
              onChange={(e) => update('runScriptOnHackedData', e.target.value)}
              placeholder='ban (_this select 0)'
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Скрипт при несовпадении версии (Run Script On Different Data)"
            description="Обработчик при обнаружении иной версии подписанного аддона."
            cfgKey="onDifferentData"
          >
            <input
              type="text"
              value={settings.runScriptOnDifferentData}
              onChange={(e) => update('runScriptOnDifferentData', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Уровень скриптов композиций (Composition Script Level)"
            description="Разрешение выполнения скриптов в пользовательских композициях Zeus."
            cfgKey="zeusCompositionScriptLevel"
          >
            <select
              value={settings.compositionScriptLevel}
              onChange={(e) =>
                update('compositionScriptLevel', e.target.value as '0' | '1' | '2')
              }
              className={selectCls}
            >
              <option value="0">0 — Запрещены (None)</option>
              <option value="1">1 — Только атрибуты (по умолчанию)</option>
              <option value="2">2 — Разрешены все скрипты</option>
            </select>
          </SettingCard>

          <SettingCard
            title="Размер пакета Steam Query (Steam Query Packet Size)"
            description="Максимальный размер пакета ответа A2S (увеличение может вызывать фрагментацию)."
            cfgKey="steamProtocolMaxDataSize"
          >
            <input
              type="number"
              min={512}
              value={settings.steamQueryPacketSize}
              onChange={(e) => update('steamQueryPacketSize', Number(e.target.value))}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Лимит отчета CallExtension (Call Extension Report Limit)"
            description="Порог времени выполнения C++ расширений, после которого пишется предупреждение."
            cfgKey="callExtReportLimit"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={1}
                value={settings.callExtensionReportLimit}
                onChange={(e) => update('callExtensionReportLimit', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">мс</span>
            </div>
          </SettingCard>

          <ToggleCard
            title='Логировать "Object not found" (Log Object Not Found)'
            description='Записывать в RPT сообщения об отсутствующих объектах.'
            cfgKey="logObjectNotFound"
            checked={settings.logObjectNotFound}
            onChange={(val) => update('logObjectNotFound', val)}
          />

          <ToggleCard
            title="Пропустить парсинг description.ext (Skip Description Parsing)"
            description="Пропускать разбор description.ext/mission.sqm в списке миссий (покажет имя PBO)."
            cfgKey="skipDescriptionParsing"
            checked={settings.skipDescriptionParsing}
            onChange={(val) => update('skipDescriptionParsing', val)}
          />

          <ToggleCard
            title="Игнорировать ошибки загрузки миссии (Ignore Mission Load Errors)"
            description="Загружать миссию несмотря на ошибки зависимостей аддонов/описания."
            cfgKey="ignoreMissionLoadErrors"
            checked={settings.ignoreMissionLoadErrors}
            onChange={(val) => update('ignoreMissionLoadErrors', val)}
          />

          <SettingCard
            title="Порог очереди сообщений (Message Queue Size Threshold)"
            description="Порог очереди гарантированных сообщений игрока для дампа лога #monitor."
            cfgKey="guaranteedMessageQueueThreshold"
          >
            <input
              type="number"
              min={1000}
              value={settings.messageQueueSizeThreshold}
              onChange={(e) => update('messageQueueSizeThreshold', Number(e.target.value))}
              className={inputCls}
            />
          </SettingCard>
        </div>
      )}

      {/* ================= ВКЛАДКА 4: LIMITS (18 ПОЛЕЙ) ================= */}
      {activeTab === 'limits' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <SettingCard
            title="Таймаут разрыва связи (Disconnect Timeout)"
            description="Сколько секунд сервер ждет перед киком игрока при потере соединения."
            cfgKey="disconnectTimeout"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={5}
                value={settings.disconnectTimeout}
                onChange={(e) => update('disconnectTimeout', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <ToggleCard
            title="Кикать при таймауте связи (Kick On Disconnect Timeout)"
            description="Если выключено, превышение disconnectTimeout только логируется."
            cfgKey="slowNet[0]"
            checked={settings.kickOnDisconnectTimeout}
            onChange={(val) => update('kickOnDisconnectTimeout', val)}
          />

          <SettingCard
            title="Максимальный десинхрон (Maximum Desync)"
            description="Допустимый уровень десинхронизации перед киком игрока."
            cfgKey="maxDesync"
          >
            <input
              type="number"
              min={10}
              value={settings.maximumDesync}
              onChange={(e) => update('maximumDesync', Number(e.target.value))}
              className={inputCls}
            />
          </SettingCard>

          <ToggleCard
            title="Кикать при макс. десинхроне (Kick On Maximum Desync)"
            description="Если включено, игроки выше порога maxDesync будут автоматически кикнуты."
            cfgKey="slowNet[1]"
            checked={settings.kickOnMaximumDesync}
            onChange={(val) => update('kickOnMaximumDesync', val)}
          />

          <SettingCard
            title="Максимальный пинг (Maximum Ping)"
            description="Максимальная сетевая задержка (пинг), после которой игрок может быть кикнут."
            cfgKey="maxPing"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={20}
                value={settings.maximumPing}
                onChange={(e) => update('maximumPing', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">мс</span>
            </div>
          </SettingCard>

          <ToggleCard
            title="Кикать при высоком пинге (Kick On Maximum Ping)"
            description="Если включено, игроки с пингом выше maxPing будут кикнуты."
            cfgKey="slowNet[2]"
            checked={settings.kickOnMaximumPing}
            onChange={(val) => update('kickOnMaximumPing', val)}
          />

          <SettingCard
            title="Макс. потеря пакетов (Maximum Packet Loss)"
            description="Порог потери пакетов перед киком игрока."
            cfgKey="maxPacketLoss"
          >
            <input
              type="number"
              min={1}
              max={100}
              value={settings.maximumPacketLoss}
              onChange={(e) => update('maximumPacketLoss', Number(e.target.value))}
              className={inputCls}
            />
          </SettingCard>

          <ToggleCard
            title="Кикать при потере пакетов (Kick On Maximum Packet Loss)"
            description="Если включено, игроки с потерей пакетов выше maxPacketLoss будут кикнуты."
            cfgKey="slowNet[3]"
            checked={settings.kickOnMaximumPacketLoss}
            onChange={(val) => update('kickOnMaximumPacketLoss', val)}
          />

          <SettingCard
            title="Блокировка после ручного кика (Manual Kick Waittime)"
            description="Пауза (сек) до повторного входа после ручного кика (-1 до конца миссии, -2 до рестарта)."
            cfgKey="manualKickWaittime"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                value={settings.manualKickWaittime}
                onChange={(e) => update('manualKickWaittime', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Блокировка после кика за сеть (Connectivity Kick Waittime)"
            description="Пауза (сек) до возвращения после кика за высокий пинг/потерю пакетов/десинхрон."
            cfgKey="connectivityKickWaittime"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                value={settings.connectivityKickWaittime}
                onChange={(e) => update('connectivityKickWaittime', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Блокировка после кика BattlEye (BattlEye Kick Waittime)"
            description="Пауза (сек) до возвращения после кика античитом BattlEye (-1 миссия, -2 рестарт)."
            cfgKey="battlEyeKickWaittime"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                value={settings.battlEyeKickWaittime}
                onChange={(e) => update('battlEyeKickWaittime', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Блокировка после некритичного кика (Harmless Kick Waittime)"
            description="Пауза (сек) после кика за неверные аддоны, подписи или таймаут Steam."
            cfgKey="harmlessKickWaittime"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                value={settings.harmlessKickWaittime}
                onChange={(e) => update('harmlessKickWaittime', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут голосования (Voting Timeout)"
            description="Формат: <готовые>,<не готовые> в секундах (напр. 60,90)."
            cfgKey="votingTimeOut[]"
          >
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={settings.votingTimeout}
                onChange={(e) => update('votingTimeout', e.target.value)}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут выбора ролей (Role Selection Timeout)"
            description="Время на распределение ролей, формат <готовые>,<не готовые>."
            cfgKey="roleTimeOut[]"
          >
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={settings.roleSelectionTimeout}
                onChange={(e) => update('roleSelectionTimeout', e.target.value)}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут брифинга (Briefing Timeout)"
            description="Лимит времени на экран брифинга (<готовые>,<не готовые>)."
            cfgKey="briefingTimeOut[]"
          >
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={settings.briefingTimeout}
                onChange={(e) => update('briefingTimeout', e.target.value)}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут дебрифинга (Debriefing Timeout)"
            description="Лимит времени на экран итогов миссии (<готовые>,<не готовые>)."
            cfgKey="debriefingTimeOut[]"
          >
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={settings.debriefingTimeout}
                onChange={(e) => update('debriefingTimeout', e.target.value)}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут простоя в лобби (Lobby Idle Timeout)"
            description="Время в секундах, после которого неактивный игрок кикается из лобби."
            cfgKey="lobbyIdleTimeout"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={10}
                value={settings.lobbyIdleTimeout}
                onChange={(e) => update('lobbyIdleTimeout', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>

          <SettingCard
            title="Таймаут данных ArmaUnits (ArmaUnits Data Timeout)"
            description="Время ожидания данных подразделений Arma 3 Units при входе игрока."
            cfgKey="armaUnitsTimeout"
          >
            <div className="flex items-center space-x-2">
              <input
                type="number"
                min={5}
                value={settings.armaUnitsDataTimeout}
                onChange={(e) => update('armaUnitsDataTimeout', Number(e.target.value))}
                className={inputCls}
              />
              <span className="text-[11px] text-slate-400 shrink-0">сек</span>
            </div>
          </SettingCard>
        </div>
      )}

      {/* ================= ВКЛАДКА 5: NETWORK basic.cfg & CLI FLAGS ================= */}
      {activeTab === 'network_cli' && (
        <div className="space-y-4">
          <div className="rounded-xl bg-slate-950/60 border border-sky-500/30 p-3">
            <div className="text-xs font-bold text-sky-300 mb-2.5">
              Сетевые и буферные параметры (basic.cfg)
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <SettingCard
                title="MinBandwidth (бит/с)"
                description="Гарантированная минимальная полоса пропускания (напр. 10000000 = 10 Мбит/с)."
                cfgKey="MinBandwidth"
              >
                <input
                  type="number"
                  min={100000}
                  value={effectiveBasic.minBandwidth}
                  onChange={(e) => updateBasic('minBandwidth', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>

              <SettingCard
                title="MaxBandwidth (бит/с)"
                description="Максимально допустимая полоса пропускания (напр. 100000000 = 100 Мбит/с)."
                cfgKey="MaxBandwidth"
              >
                <input
                  type="number"
                  min={1000000}
                  value={effectiveBasic.maxBandwidth}
                  onChange={(e) => updateBasic('maxBandwidth', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>

              <SettingCard
                title="Макс. сообщений за тик (MaxMsgSend)"
                description="Максимум сетевых пакетов на игрока за один цикл симуляции (рекомендуется 128–512)."
                cfgKey="MaxMsgSend"
              >
                <input
                  type="number"
                  min={16}
                  max={2048}
                  value={effectiveBasic.maxMsgSend}
                  onChange={(e) => updateBasic('maxMsgSend', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>

              <SettingCard
                title="Размер гарантированных пакетов (MaxSizeGuaranteed)"
                description="Макс. размер пакета гарантированной доставки в байтах (обычно 512)."
                cfgKey="MaxSizeGuaranteed"
              >
                <input
                  type="number"
                  min={64}
                  max={4096}
                  value={effectiveBasic.maxSizeGuaranteed}
                  onChange={(e) => updateBasic('maxSizeGuaranteed', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>

              <SettingCard
                title="Размер негарантированных пакетов (MaxSizeNonguaranteed)"
                description="Макс. размер пакетов обновлений позиций/ИИ в байтах (обычно 256)."
                cfgKey="MaxSizeNonguaranteed"
              >
                <input
                  type="number"
                  min={64}
                  max={4096}
                  value={effectiveBasic.maxSizeNonguaranteed}
                  onChange={(e) => updateBasic('maxSizeNonguaranteed', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>

              <SettingCard
                title="Макс. размер UDP-пакета (maxPacketSize)"
                description="Максимальный MTU размер пакета в class sockets (по умолчанию 1400 байт)."
                cfgKey="maxPacketSize"
              >
                <input
                  type="number"
                  min={512}
                  max={1500}
                  value={effectiveBasic.maxPacketSize}
                  onChange={(e) => updateBasic('maxPacketSize', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>

              <SettingCard
                title="MinErrorToSend / MinErrorToSendNear"
                description="Пороги погрешности позиции объектов перед отправкой обновления (дальний / ближний)."
                cfgKey="MinErrorToSend"
              >
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    step="0.001"
                    value={effectiveBasic.minErrorToSend}
                    onChange={(e) => updateBasic('minErrorToSend', Number(e.target.value))}
                    className={inputCls}
                  />
                  <input
                    type="number"
                    step="0.005"
                    value={effectiveBasic.minErrorToSendNear}
                    onChange={(e) => updateBasic('minErrorToSendNear', Number(e.target.value))}
                    className={inputCls}
                  />
                </div>
              </SettingCard>

              <SettingCard
                title="Макс. размер кастомного файла (MaxCustomFileSize)"
                description="Лимит размера пользовательских файлов игроков (нашивки, лица) в байтах."
                cfgKey="MaxCustomFileSize"
              >
                <input
                  type="number"
                  min={0}
                  value={effectiveBasic.maxCustomFileSize}
                  onChange={(e) => updateBasic('maxCustomFileSize', Number(e.target.value))}
                  className={inputCls}
                />
              </SettingCard>
            </div>
          </div>

          <div className="rounded-xl bg-slate-950/60 border border-amber-500/30 p-3">
            <div className="text-xs font-bold text-amber-300 mb-2.5">
              Параметры производительности и флаги запуска Arma 3 (CLI)
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <ToggleCard
                title="HugePages (-hugePages)"
                description="Уменьшает число промахов TLB и повышает FPS сервера на выделенной ОЗУ."
                cfgKey="-hugePages"
                checked={effectiveCliFlags.hugePages}
                onChange={(val) => updateCli('hugePages', val)}
              />

              <ToggleCard
                title="Hyper-Threading (-enableHT)"
                description="Разрешает серверу задействовать все логические потоки процессора."
                cfgKey="-enableHT"
                checked={effectiveCliFlags.enableHT}
                onChange={(val) => updateCli('enableHT', val)}
              />

              <ToggleCard
                title="Кэшировать миссию в ОЗУ (-loadMissionToMemory)"
                description="Держит активный PBO файл миссии в оперативной памяти для снижения дисковых задержек."
                cfgKey="-loadMissionToMemory"
                checked={effectiveCliFlags.loadMissionToMemory}
                onChange={(val) => updateCli('loadMissionToMemory', val)}
              />

              <ToggleCard
                title="Отключить звук сервера (-noSound)"
                description="Не загружает звуковой движок на выделенном сервере (экономит CPU/RAM)."
                cfgKey="-noSound"
                checked={effectiveCliFlags.noSound}
                onChange={(val) => updateCli('noSound', val)}
              />

              <ToggleCard
                title="Разрешить FilePatching на сервере (-filePatching)"
                description="Включает чтение распакованных скриптов из папки userconfig/addons на сервере."
                cfgKey="-filePatching"
                checked={effectiveCliFlags.filePatching}
                onChange={(val) => updateCli('filePatching', val)}
              />

              <ToggleCard
                title="Сетевой лог (-netlog)"
                description="Включает детальную запись сетевых пакетов в netlog."
                cfgKey="-netlog"
                checked={effectiveCliFlags.netlog}
                onChange={(val) => updateCli('netlog', val)}
              />

              <ToggleCard
                title="Пустой стартовый мир (-world=empty)"
                description="Ускоряет холодный старт сервера, пропуская фоновую загрузку карты меню."
                cfgKey="-world=empty"
                checked={effectiveCliFlags.worldEmpty}
                onChange={(val) => updateCli('worldEmpty', val)}
              />

              <SettingCard
                title="Аллокатор памяти (-malloc=)"
                description="Выберите кастомный менеджер памяти (по умолчанию tbb4malloc_bi_x64)."
                cfgKey="-malloc="
              >
                <select
                  value={effectiveCliFlags.malloc}
                  onChange={(e) => updateCli('malloc', e.target.value)}
                  className={selectCls}
                >
                  <option value="tbb4malloc_bi_x64">tbb4malloc_bi_x64 (Рекомендуемый BI)</option>
                  <option value="jemalloc_bi_x64">jemalloc_bi_x64</option>
                  <option value="mimalloc_x64">mimalloc_x64</option>
                  <option value="system">system (Windows Heap)</option>
                </select>
              </SettingCard>

              <SettingCard
                title="Ядра CPU / Потоки / Лимит ОЗУ"
                description="-cpuCount, -exThreads (0..7) и -maxMem в МБ (0 = без ограничения)."
                cfgKey="-cpuCount / -exThreads"
              >
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <span className="text-[10px] text-slate-400 block">cpuCount</span>
                    <input
                      type="number"
                      min={0}
                      max={64}
                      value={effectiveCliFlags.cpuCount}
                      onChange={(e) => updateCli('cpuCount', Number(e.target.value))}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-400 block">exThreads</span>
                    <input
                      type="number"
                      min={0}
                      max={7}
                      value={effectiveCliFlags.exThreads}
                      onChange={(e) => updateCli('exThreads', Number(e.target.value))}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-400 block">maxMem (MB)</span>
                    <input
                      type="number"
                      min={0}
                      step={512}
                      value={effectiveCliFlags.maxMem}
                      onChange={(e) => updateCli('maxMem', Number(e.target.value))}
                      className={inputCls}
                    />
                  </div>
                </div>
              </SettingCard>

              <SettingCard
                title="Файл логов рейтинга (-ranking=)"
                description="Путь к файлу статистики игроков ranking.log (необязательно)."
                cfgKey="-ranking="
              >
                <input
                  type="text"
                  value={effectiveCliFlags.rankingFile}
                  onChange={(e) => updateCli('rankingFile', e.target.value)}
                  placeholder="ranking.log"
                  className={inputCls}
                />
              </SettingCard>
            </div>
          </div>

          {/* Creator DLC & Аппаратный тюнинг (CPU Affinity + Process Priority) */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-2 border-t border-slate-800">
            <div className="rounded-xl bg-slate-950/90 border border-slate-800/90 p-3 space-y-2.5">
              <div>
                <div className="text-xs font-bold text-amber-300">
                  Официальные Creator DLC (cDLC)
                </div>
                <p className="text-[11px] text-slate-400">
                  Отмеченные дополнения автоматически добавляются в -mod= при запуске сервера (требуют ветку creatordlc при обновлении).
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {ARMA3_CREATOR_DLCS.map((dlc) => {
                  const enabled = creatorDlcs.includes(dlc.folder);
                  return (
                    <label
                      key={dlc.folder}
                      className={`flex items-center space-x-2 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                        enabled
                          ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                          : 'bg-slate-900 border-slate-800 text-slate-300'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => {
                          if (!onChangeCreatorDlcs) return;
                          if (e.target.checked) {
                            onChangeCreatorDlcs([...creatorDlcs, dlc.folder]);
                          } else {
                            onChangeCreatorDlcs(creatorDlcs.filter((d) => d !== dlc.folder));
                          }
                        }}
                      />
                      <span className="font-mono text-amber-400">{dlc.folder}</span>
                      <span className="truncate text-[11px]">{dlc.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="rounded-xl bg-slate-950/90 border border-slate-800/90 p-3 space-y-2.5">
              <div>
                <div className="text-xs font-bold text-sky-300">
                  Тюнинг ОС: Приоритет процесса и CPU Affinity
                </div>
                <p className="text-[11px] text-slate-400">
                  Изоляция ядер CPU между главным процессом сервера и Headless Clients (напр. 0,1,2,3 и 4,5,6,7).
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">
                    Process Priority (Windows)
                  </label>
                  <select
                    value={processPriority}
                    onChange={(e) =>
                      onChangeProcessPriority?.(e.target.value as WindowsProcessPriority)
                    }
                    className={selectCls}
                  >
                    <option value="Normal">Normal</option>
                    <option value="AboveNormal">AboveNormal</option>
                    <option value="High">High (Рекомендуется)</option>
                    <option value="Realtime">Realtime (Осторожно)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">
                    CPU Affinity Сервера (ядра)
                  </label>
                  <input
                    type="text"
                    value={serverCpuAffinity}
                    onChange={(e) => onChangeServerCpuAffinity?.(e.target.value)}
                    placeholder="0,1,2,3 или 0x0F"
                    className={inputCls}
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">
                    CPU Affinity HC (ядра)
                  </label>
                  <input
                    type="text"
                    value={hcCpuAffinity}
                    onChange={(e) => onChangeHcCpuAffinity?.(e.target.value)}
                    placeholder="4,5,6,7 или 0xF0"
                    className={inputCls}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================= ВКЛАДКА 6: CUSTOM DIFFICULTY (.Arma3Profile) ================= */}
      {activeTab === 'difficulty' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <SettingCard
            title="Имя профиля сервера (-name= / .Arma3Profile)"
            description="Папка и файл профиля в директории -profiles/Users/<Name>/<Name>.Arma3Profile."
            cfgKey="-name="
          >
            <input
              type="text"
              value={effectiveDifficulty.profileName}
              onChange={(e) => updateDiff('profileName', e.target.value)}
              className={inputCls}
            />
          </SettingCard>

          <SettingCard
            title="Навык и точность ИИ (CustomAILevel)"
            description="Общий навык ботов (skillAI) и меткость стрельбы ботов (precisionAI) от 0.00 до 1.00."
            cfgKey="skillAI / precisionAI"
          >
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>skillAI</span>
                  <span className="font-mono text-amber-300">{effectiveDifficulty.skillAI}</span>
                </div>
                <input
                  type="range"
                  min={0.1}
                  max={1}
                  step={0.05}
                  value={effectiveDifficulty.skillAI}
                  onChange={(e) => updateDiff('skillAI', Number(e.target.value))}
                  className="w-full"
                />
              </div>
              <div>
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>precisionAI</span>
                  <span className="font-mono text-amber-300">{effectiveDifficulty.precisionAI}</span>
                </div>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.05}
                  value={effectiveDifficulty.precisionAI}
                  onChange={(e) => updateDiff('precisionAI', Number(e.target.value))}
                  className="w-full"
                />
              </div>
            </div>
          </SettingCard>

          <SettingCard
            title="Вид от 3-го лица (Third Person View)"
            description="Разрешить ли игрокам переключение камеры от третьего лица."
            cfgKey="thirdPersonView"
          >
            <select
              value={effectiveDifficulty.thirdPersonView}
              onChange={(e) => updateDiff('thirdPersonView', e.target.value as '0' | '1' | '2')}
              className={selectCls}
            >
              <option value="0">0 — Запрещен (Только от 1-го лица)</option>
              <option value="1">1 — Разрешен везде</option>
              <option value="2">2 — Только в технике</option>
            </select>
          </SettingCard>

          <SettingCard
            title="Метки союзников (Friendly Tags)"
            description="Отображение имен/иконок союзников в мире 3D."
            cfgKey="friendlyTags"
          >
            <select
              value={effectiveDifficulty.friendlyTags}
              onChange={(e) => updateDiff('friendlyTags', e.target.value as '0' | '1' | '2')}
              className={selectCls}
            >
              <option value="0">0 — Скрыты</option>
              <option value="1">1 — Ограниченная дистанция / при наведении</option>
              <option value="2">2 — Всегда видны</option>
            </select>
          </SettingCard>

          <SettingCard
            title="Индикаторы группы (Group Indicators)"
            description="Шестиугольные метки отряда над бойцами."
            cfgKey="groupIndicators"
          >
            <select
              value={effectiveDifficulty.groupIndicators}
              onChange={(e) => updateDiff('groupIndicators', e.target.value as '0' | '1' | '2')}
              className={selectCls}
            >
              <option value="0">0 — Никогда</option>
              <option value="1">1 — Ограниченно</option>
              <option value="2">2 — Всегда</option>
            </select>
          </SettingCard>

          <SettingCard
            title="Тактический пинг / Целеуказание (Tactical Ping)"
            description="Быстрый маркер цели (Shift+T) для членов отряда."
            cfgKey="tacticalPing"
          >
            <select
              value={effectiveDifficulty.tacticalPing}
              onChange={(e) => updateDiff('tacticalPing', e.target.value as '0' | '1' | '2')}
              className={selectCls}
            >
              <option value="0">0 — Выключен</option>
              <option value="1">1 — В мире / На карте</option>
              <option value="2">2 — Везде</option>
            </select>
          </SettingCard>

          <ToggleCard
            title="Прицел перекрестия (Weapon Crosshair)"
            description="Отображать белое перекрестие на экране без прицеливания."
            cfgKey="weaponCrosshair"
            checked={effectiveDifficulty.weaponCrosshair}
            onChange={(val) => updateDiff('weaponCrosshair', val)}
          />

          <ToggleCard
            title="Сниженный урон (Reduced Damage)"
            description="Игроки получают меньше урона (аркадный режим)."
            cfgKey="reducedDamage"
            checked={effectiveDifficulty.reducedDamage}
            onChange={(val) => updateDiff('reducedDamage', val)}
          />

          <ToggleCard
            title="Отображать союзников на карте (Map Content Friendly)"
            description="Показывать позиции союзников на глобальной карте миссии."
            cfgKey="mapContentFriendly"
            checked={effectiveDifficulty.mapContentFriendly}
            onChange={(val) => updateDiff('mapContentFriendly', val)}
          />

          <ToggleCard
            title="Отображать врагов на карте (Map Content Enemy)"
            description="Показывать обнаруженных врагов на карте."
            cfgKey="mapContentEnemy"
            checked={effectiveDifficulty.mapContentEnemy}
            onChange={(val) => updateDiff('mapContentEnemy', val)}
          />

          <ToggleCard
            title="Шкала выносливости (Stamina Bar)"
            description="Индикатор усталости в HUD игрока."
            cfgKey="staminaBar"
            checked={effectiveDifficulty.staminaBar}
            onChange={(val) => updateDiff('staminaBar', val)}
          />

          <ToggleCard
            title="Индикатор говорящего в VoN (vonID)"
            description="Показывать никнейм игрока, говорящего во встроенную голосовую связь."
            cfgKey="vonID"
            checked={effectiveDifficulty.vonID}
            onChange={(val) => updateDiff('vonID', val)}
          />

          <ToggleCard
            title="Таблица счета (Score Table)"
            description="Доступ к таблице очков по клавише P / I."
            cfgKey="scoreTable"
            checked={effectiveDifficulty.scoreTable}
            onChange={(val) => updateDiff('scoreTable', val)}
          />

          <ToggleCard
            title="Сообщения о смертях (Death Messages)"
            description="Отображать в чате кто кого убил."
            cfgKey="deathMessages"
            checked={effectiveDifficulty.deathMessages}
            onChange={(val) => updateDiff('deathMessages', val)}
          />

          <ToggleCard
            title="Тряска камеры (Camera Shake)"
            description="Эффект дрожания камеры при взрывах и стрельбе."
            cfgKey="cameraShake"
            checked={effectiveDifficulty.cameraShake}
            onChange={(val) => updateDiff('cameraShake', val)}
          />

          <ToggleCard
            title="Авто-рапорты ИИ (Auto Report)"
            description="Автоматические радиодоклады игрока о замеченных целях."
            cfgKey="autoReport"
            checked={effectiveDifficulty.autoReport}
            onChange={(val) => updateDiff('autoReport', val)}
          />
        </div>
      )}

      {/* Кнопка сохранения и отправки server.cfg / basic.cfg / .Arma3Profile на ноду */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
        <span className="text-[11px] text-slate-400">
          Все 6 вкладок (server.cfg, basic.cfg, .Arma3Profile, CLI и BattlEye) сохраняются и применяются на ноде.
        </span>
        <button
          type="button"
          disabled={isSaving}
          onClick={onSaveAndApply}
          className="inline-flex items-center space-x-2 px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold shadow-lg shadow-amber-500/20 cursor-pointer disabled:opacity-50"
        >
          {isSaving ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Save className="w-3.5 h-3.5" />
          )}
          <span>Сохранить и применить к ноде</span>
        </button>
      </div>
    </div>
  );
};

export default DetailedServerConfigTabs;
