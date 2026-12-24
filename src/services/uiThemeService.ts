export type ServerBarAnimationStyle = 'none' | 'shimmer' | 'stripes' | 'pulse' | 'wave';
export type ChatMessageAnimationStyle = 'none' | 'slide' | 'fade' | 'pop';
export type AnimationSpeedPreset = 'slow' | 'normal' | 'fast';
export type BorderRadiusPreset = 'sharp' | 'normal' | 'soft';

export interface UiAnimationsConfig {
  enabled: boolean;
  speed: AnimationSpeedPreset;
  serverBarStyle: ServerBarAnimationStyle;
  chatMessageAnim: ChatMessageAnimationStyle;
  onlineStatusPulse: boolean;
  cardHoverEffects: boolean;
  tabTransitions: boolean;
  ambientGlow: boolean;
  glassmorphism: boolean;
  borderRadiusStyle: BorderRadiusPreset;
  watchlistEnabled: boolean;
  watchlistSound: boolean;
  watchlistKeywords: string[];
  mobilePushNotifications: boolean;
  zenHeaderMode: boolean;
  modernCompactChat: boolean;
  usePlayerDrawer: boolean;
}

export const DEFAULT_UI_ANIMATIONS: UiAnimationsConfig = {
  enabled: true,
  speed: 'normal',
  serverBarStyle: 'shimmer',
  chatMessageAnim: 'slide',
  onlineStatusPulse: true,
  cardHoverEffects: true,
  tabTransitions: true,
  ambientGlow: true,
  glassmorphism: true,
  borderRadiusStyle: 'normal',
  watchlistEnabled: true,
  watchlistSound: true,
  watchlistKeywords: ['админ', 'читер', 'тимкилл', 'баг', '!report', '!admin'],
  mobilePushNotifications: true,
  zenHeaderMode: false,
  modernCompactChat: false,
  usePlayerDrawer: true,
};

export function normalizeUiAnimations(raw?: Partial<UiAnimationsConfig> | null): UiAnimationsConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validSpeeds: AnimationSpeedPreset[] = ['slow', 'normal', 'fast'];
  const validBars: ServerBarAnimationStyle[] = ['none', 'shimmer', 'stripes', 'pulse', 'wave'];
  const validChats: ChatMessageAnimationStyle[] = ['none', 'slide', 'fade', 'pop'];
  const validRadii: BorderRadiusPreset[] = ['sharp', 'normal', 'soft'];
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_UI_ANIMATIONS.enabled,
    speed: validSpeeds.includes(src.speed as AnimationSpeedPreset)
      ? (src.speed as AnimationSpeedPreset)
      : DEFAULT_UI_ANIMATIONS.speed,
    serverBarStyle: validBars.includes(src.serverBarStyle as ServerBarAnimationStyle)
      ? (src.serverBarStyle as ServerBarAnimationStyle)
      : DEFAULT_UI_ANIMATIONS.serverBarStyle,
    chatMessageAnim: validChats.includes(src.chatMessageAnim as ChatMessageAnimationStyle)
      ? (src.chatMessageAnim as ChatMessageAnimationStyle)
      : DEFAULT_UI_ANIMATIONS.chatMessageAnim,
    onlineStatusPulse:
      typeof src.onlineStatusPulse === 'boolean'
        ? src.onlineStatusPulse
        : DEFAULT_UI_ANIMATIONS.onlineStatusPulse,
    cardHoverEffects:
      typeof src.cardHoverEffects === 'boolean'
        ? src.cardHoverEffects
        : DEFAULT_UI_ANIMATIONS.cardHoverEffects,
    tabTransitions:
      typeof src.tabTransitions === 'boolean'
        ? src.tabTransitions
        : DEFAULT_UI_ANIMATIONS.tabTransitions,
    ambientGlow:
      typeof src.ambientGlow === 'boolean'
        ? src.ambientGlow
        : DEFAULT_UI_ANIMATIONS.ambientGlow,
    glassmorphism:
      typeof src.glassmorphism === 'boolean'
        ? src.glassmorphism
        : DEFAULT_UI_ANIMATIONS.glassmorphism,
    borderRadiusStyle: validRadii.includes(src.borderRadiusStyle as BorderRadiusPreset)
      ? (src.borderRadiusStyle as BorderRadiusPreset)
      : DEFAULT_UI_ANIMATIONS.borderRadiusStyle,
    watchlistEnabled:
      typeof src.watchlistEnabled === 'boolean'
        ? src.watchlistEnabled
        : DEFAULT_UI_ANIMATIONS.watchlistEnabled,
    watchlistSound:
      typeof src.watchlistSound === 'boolean'
        ? src.watchlistSound
        : DEFAULT_UI_ANIMATIONS.watchlistSound,
    watchlistKeywords: Array.isArray(src.watchlistKeywords)
      ? src.watchlistKeywords.map((k) => String(k || '').trim()).filter(Boolean)
      : [...DEFAULT_UI_ANIMATIONS.watchlistKeywords],
    mobilePushNotifications:
      typeof src.mobilePushNotifications === 'boolean'
        ? src.mobilePushNotifications
        : DEFAULT_UI_ANIMATIONS.mobilePushNotifications,
    zenHeaderMode:
      typeof src.zenHeaderMode === 'boolean'
        ? src.zenHeaderMode
        : DEFAULT_UI_ANIMATIONS.zenHeaderMode,
    modernCompactChat:
      typeof src.modernCompactChat === 'boolean'
        ? src.modernCompactChat
        : DEFAULT_UI_ANIMATIONS.modernCompactChat,
    usePlayerDrawer:
      typeof src.usePlayerDrawer === 'boolean'
        ? src.usePlayerDrawer
        : DEFAULT_UI_ANIMATIONS.usePlayerDrawer,
  };
}

export interface UiThemeConfig {
  presetId: string;
  appBg: string;
  headerBg: string;
  sidebarBg: string;
  cardBg: string;
  tableBg: string;
  borderColor: string;
  textPrimary: string;
  textSecondary: string;
  accentPrimary: string;
  accentText: string;
  onlineBadge: string;
  offlineBadge: string;
  chatGlobalColor: string;
  chatSideColor: string;
  chatCommandColor?: string;
  chatGroupColor: string;
  chatVehicleColor: string;
  chatDirectColor: string;
  chatSystemColor: string;
  animations?: UiAnimationsConfig;
}

export interface ObjectColorOverride {
  id: string;
  selector: string;
  label: string;
  scope: 'single' | 'similar';
  bgColor?: string;
  bgOpacity?: number;
  textColor?: string;
  borderColor?: string;
  fontSizePx?: number;
  updatedAt: string;
}

export interface UiTextSizesConfig {
  baseTextPx: number;      // default: 13
  chatTextPx: number;      // default: 12
  tableTextPx: number;     // default: 12
  headingTextPx: number;   // default: 16
  sidebarTextPx: number;   // default: 13
  fontFamily?: string;     // default: 'system'
}

export const DEFAULT_TEXT_SIZES: UiTextSizesConfig = {
  baseTextPx: 13,
  chatTextPx: 12,
  tableTextPx: 12,
  headingTextPx: 16,
  sidebarTextPx: 13,
  fontFamily: 'system',
};

export const FONT_FAMILY_OPTIONS = [
  { id: 'system', name: 'Системный (System Sans-Serif)' },
  { id: 'segoe', name: 'Segoe UI (Классический Windows)' },
  { id: 'roboto', name: 'Roboto (Современный) ' },
  { id: 'inter', name: 'Inter (Высокая чёткость UI)' },
  { id: 'jetbrains', name: 'JetBrains Mono (Тактический моноширинный)' },
  { id: 'courier', name: 'Courier New (Классический консольный)' },
  { id: 'impact', name: 'Impact (Жирный армейский)' },
];

export const TEXT_SIZES_STORAGE_KEY = 'arma_ui_text_sizes_v2';

export const DEFAULT_UI_THEME: UiThemeConfig = {
  presetId: 'default',
  appBg: '#020617',
  headerBg: '#0f172a',
  sidebarBg: '#0f172a',
  cardBg: '#0f172a',
  tableBg: '#020617',
  borderColor: '#1e293b',
  textPrimary: '#f8fafc',
  textSecondary: '#94a3b8',
  accentPrimary: '#f59e0b',
  accentText: '#000000',
  onlineBadge: '#10b981',
  offlineBadge: '#f43f5e',
  chatGlobalColor: '#3b82f6',
  chatSideColor: '#0ea5e9',
  chatCommandColor: '#eab308',
  chatGroupColor: '#10b981',
  chatVehicleColor: '#f97316',
  chatDirectColor: '#64748b',
  chatSystemColor: '#f43f5e',
  animations: { ...DEFAULT_UI_ANIMATIONS },
};

export const UI_THEME_PRESETS: {
  id: string;
  name: string;
  description: string;
  config: UiThemeConfig;
}[] = [
  {
    id: 'default',
    name: 'Стандартная (Dark Slate)',
    description: 'Классический тёмно-синий тактический стиль Arma Commander',
    config: { ...DEFAULT_UI_THEME },
  },
  {
    id: 'tactical_olive',
    name: 'Тактическая Олива (Arma Military)',
    description: 'Военный полевой интерфейс в оливково-песочных тонах НАТО',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'tactical_olive',
      appBg: '#0c120c',
      headerBg: '#141e15',
      sidebarBg: '#141e15',
      cardBg: '#172318',
      tableBg: '#0e160f',
      borderColor: '#2a3d2c',
      textPrimary: '#ecfdf5',
      textSecondary: '#9ca89c',
      accentPrimary: '#84cc16',
      accentText: '#051005',
      onlineBadge: '#22c55e',
      offlineBadge: '#ef4444',
    },
  },
  {
    id: 'cyberpunk',
    name: 'Киберпанк Неон (Cyberpunk)',
    description: 'Глубокий фиолетово-индиговый фон с неоновыми циановыми акцентами',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'cyberpunk',
      appBg: '#090414',
      headerBg: '#130926',
      sidebarBg: '#130926',
      cardBg: '#180c30',
      tableBg: '#0c051a',
      borderColor: '#361a66',
      textPrimary: '#f5f3ff',
      textSecondary: '#a78bfa',
      accentPrimary: '#06b6d4',
      accentText: '#000000',
      onlineBadge: '#10b981',
      offlineBadge: '#f43f5e',
    },
  },
  {
    id: 'crimson_ops',
    name: 'Багровый Штаб (Crimson Ops)',
    description: 'Строгий тёмно-угольный интерфейс с красными акцентами спецназа',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'crimson_ops',
      appBg: '#0f0507',
      headerBg: '#1c0a0e',
      sidebarBg: '#1c0a0e',
      cardBg: '#220c11',
      tableBg: '#120608',
      borderColor: '#451620',
      textPrimary: '#fff1f2',
      textSecondary: '#fda4af',
      accentPrimary: '#e11d48',
      accentText: '#ffffff',
      onlineBadge: '#10b981',
      offlineBadge: '#fb7185',
    },
  },
  {
    id: 'midnight_ocean',
    name: 'Полуночный Океан (Midnight Blue)',
    description: 'Холодный морской оттенок с голубыми командными индикаторами',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'midnight_ocean',
      appBg: '#030b17',
      headerBg: '#07162c',
      sidebarBg: '#07162c',
      cardBg: '#091c38',
      tableBg: '#040e1d',
      borderColor: '#153462',
      textPrimary: '#f0f9ff',
      textSecondary: '#7dd3fc',
      accentPrimary: '#38bdf8',
      accentText: '#030b17',
      onlineBadge: '#34d399',
      offlineBadge: '#f87171',
    },
  },
  {
    id: 'carbon_mono',
    name: 'Чистый Карбон (Pure Carbon)',
    description: 'Минималистичный угольно-чёрный OLED интерфейс с золотым акцентом',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'carbon_mono',
      appBg: '#050505',
      headerBg: '#111111',
      sidebarBg: '#111111',
      cardBg: '#161616',
      tableBg: '#0a0a0a',
      borderColor: '#292929',
      textPrimary: '#fafafa',
      textSecondary: '#a3a3a3',
      accentPrimary: '#eab308',
      accentText: '#000000',
      onlineBadge: '#22c55e',
      offlineBadge: '#ef4444',
    },
  },
  // ==========================================
  // СВЕТЛЫЕ ТЕМЫ (LIGHT THEMES)
  // ==========================================
  {
    id: 'clean_light',
    name: 'Чистый День (Clean Light Snow)',
    description: 'Светлая тема с чистым белоснежным фоном, контрастным графитовым текстом и глубоким сапфировым акцентом',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'clean_light',
      appBg: '#f1f5f9',
      headerBg: '#ffffff',
      sidebarBg: '#ffffff',
      cardBg: '#ffffff',
      tableBg: '#f8fafc',
      borderColor: '#cbd5e1',
      textPrimary: '#0f172a',
      textSecondary: '#475569',
      accentPrimary: '#2563eb',
      accentText: '#ffffff',
      onlineBadge: '#16a34a',
      offlineBadge: '#dc2626',
    },
  },
  {
    id: 'corporate_blue_light',
    name: 'Корпоративная Светлая (Office Blue Light)',
    description: 'Светлый деловой интерфейс в сине-стальных тонах с мягким серо-голубым фоном',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'corporate_blue_light',
      appBg: '#e2e8f0',
      headerBg: '#f8fafc',
      sidebarBg: '#f8fafc',
      cardBg: '#ffffff',
      tableBg: '#f1f5f9',
      borderColor: '#94a3b8',
      textPrimary: '#020617',
      textSecondary: '#334155',
      accentPrimary: '#0284c7',
      accentText: '#ffffff',
      onlineBadge: '#059669',
      offlineBadge: '#e11d48',
    },
  },
  {
    id: 'warm_paper',
    name: 'Мягкая Бумага (Warm Sand Paper)',
    description: 'Тёплая кремово-песочная светлая гамма, снижающая усталость глаз при длительном дежурстве',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'warm_paper',
      appBg: '#f5f0ea',
      headerBg: '#faf6f0',
      sidebarBg: '#faf6f0',
      cardBg: '#ffffff',
      tableBg: '#fbf8f4',
      borderColor: '#d6cbbe',
      textPrimary: '#292524',
      textSecondary: '#57534e',
      accentPrimary: '#d97706',
      accentText: '#ffffff',
      onlineBadge: '#15803d',
      offlineBadge: '#b91c1c',
    },
  },
  {
    id: 'emerald_day',
    name: 'Светлый Изумруд (Emerald Daylight)',
    description: 'Освежающая светлая мята с контрастной зеленью и четкими разделителями',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'emerald_day',
      appBg: '#ecfdf5',
      headerBg: '#f0fdf4',
      sidebarBg: '#f0fdf4',
      cardBg: '#ffffff',
      tableBg: '#f7fee7',
      borderColor: '#a7f3d0',
      textPrimary: '#064e3b',
      textSecondary: '#115e59',
      accentPrimary: '#059669',
      accentText: '#ffffff',
      onlineBadge: '#16a34a',
      offlineBadge: '#e11d48',
    },
  },
  // ==========================================
  // НЕЙТРАЛЬНЫЕ ТЕМЫ (NEUTRAL THEMES)
  // ==========================================
  {
    id: 'titanium_slate',
    name: 'Нейтральный Титан (Titanium Slate)',
    description: 'Сбалансированная нейтральная средне-тёмная палитра титана и матового серебра',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'titanium_slate',
      appBg: '#181b20',
      headerBg: '#21262d',
      sidebarBg: '#21262d',
      cardBg: '#262c36',
      tableBg: '#1c2128',
      borderColor: '#374151',
      textPrimary: '#f3f4f6',
      textSecondary: '#9ca3af',
      accentPrimary: '#38bdf8',
      accentText: '#0f172a',
      onlineBadge: '#10b981',
      offlineBadge: '#f43f5e',
    },
  },
  {
    id: 'graphite_neutral',
    name: 'Графитовый Минимал (Graphite Neutral)',
    description: 'Спокойный нейтральный темно-серый графит без синего оттенка, строгий и профессиональный',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'graphite_neutral',
      appBg: '#1f2428',
      headerBg: '#24292e',
      sidebarBg: '#24292e',
      cardBg: '#2b3137',
      tableBg: '#20252a',
      borderColor: '#3f464e',
      textPrimary: '#e1e4e8',
      textSecondary: '#a5b0ba',
      accentPrimary: '#f1b633',
      accentText: '#1b1f23',
      onlineBadge: '#2ea44f',
      offlineBadge: '#cb2431',
    },
  },
  {
    id: 'nordic_frost',
    name: 'Нордический Пепел (Nordic Ash Grey)',
    description: 'Холодный пепельно-серый нейтральный стиль с серебристыми акцентами',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'nordic_frost',
      appBg: '#1a1d20',
      headerBg: '#22272b',
      sidebarBg: '#22272b',
      cardBg: '#282e33',
      tableBg: '#1e2327',
      borderColor: '#444c56',
      textPrimary: '#f0f3f6',
      textSecondary: '#8b949e',
      accentPrimary: '#79c0ff',
      accentText: '#0d1117',
      onlineBadge: '#56d364',
      offlineBadge: '#f85149',
    },
  },
  {
    id: 'desert_sand',
    name: 'Пустынный Песок (Desert Sand Khaki)',
    description: 'Нейтральная песочно-тактическая палитра операций в пустыне (Chernarus/Takistan)',
    config: {
      ...DEFAULT_UI_THEME,
      presetId: 'desert_sand',
      appBg: '#1c1917',
      headerBg: '#292524',
      sidebarBg: '#292524',
      cardBg: '#332f2b',
      tableBg: '#201d1a',
      borderColor: '#4e4842',
      textPrimary: '#fafaf9',
      textSecondary: '#a8a29e',
      accentPrimary: '#f59e0b',
      accentText: '#1c1917',
      onlineBadge: '#22c55e',
      offlineBadge: '#ef4444',
    },
  },
];

const THEME_STORAGE_KEY = 'arma_commander_ui_theme_v1';
const OBJECT_OVERRIDES_STORAGE_KEY = 'arma_commander_object_colors_v1';

export function loadSavedUiTheme(): UiThemeConfig {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            ...DEFAULT_UI_THEME,
            ...parsed,
            animations: normalizeUiAnimations(parsed.animations),
          };
        }
      }
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_UI_THEME };
}

export function saveUiTheme(theme: UiThemeConfig): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(theme));
    }
  } catch {
    // ignore
  }
}

export function loadSavedObjectOverrides(): ObjectColorOverride[] {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(OBJECT_OVERRIDES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    }
  } catch {
    // ignore
  }
  return [];
}

export function saveObjectOverrides(overrides: ObjectColorOverride[]): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(OBJECT_OVERRIDES_STORAGE_KEY, JSON.stringify(overrides));
    }
  } catch {
    // ignore
  }
}

export function loadSavedTextSizes(): UiTextSizesConfig {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(TEXT_SIZES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            baseTextPx: Number(parsed.baseTextPx) || DEFAULT_TEXT_SIZES.baseTextPx,
            chatTextPx: Number(parsed.chatTextPx) || DEFAULT_TEXT_SIZES.chatTextPx,
            tableTextPx: Number(parsed.tableTextPx) || DEFAULT_TEXT_SIZES.tableTextPx,
            headingTextPx: Number(parsed.headingTextPx) || DEFAULT_TEXT_SIZES.headingTextPx,
            sidebarTextPx: Number(parsed.sidebarTextPx) || DEFAULT_TEXT_SIZES.sidebarTextPx,
            fontFamily: String(parsed.fontFamily || DEFAULT_TEXT_SIZES.fontFamily || 'system'),
          };
        }
      }
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_TEXT_SIZES };
}

export function saveTextSizes(sizes: UiTextSizesConfig): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(TEXT_SIZES_STORAGE_KEY, JSON.stringify(sizes));
    }
  } catch {
    // ignore
  }
}

export function hexToRgba(hex: string, alpha: number = 1): string {
  const clean = (hex || '#000000').replace('#', '').trim();
  if (clean.length !== 6 && clean.length !== 3) {
    return hex || '#000000';
  }
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map(ch => ch + ch)
          .join('')
      : clean;
  const num = parseInt(full, 16);
  if (isNaN(num)) return hex;
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

// Compute a deterministic CSS selector for ANY clicked DOM element in the app
export function computeElementSelector(
  el: HTMLElement,
  scope: 'single' | 'similar'
): { selector: string; label: string } {
  const tag = el.tagName.toLowerCase();
  const rawText = (el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 38);

  const tagMap: Record<string, string> = {
    button: 'Кнопка',
    input: 'Поле ввода',
    select: 'Выпадающий список',
    header: 'Шапка интерфейса',
    aside: 'Боковая панель',
    footer: 'Подвал (Footer)',
    table: 'Таблица',
    thead: 'Шапка таблицы',
    tr: 'Строка таблицы',
    td: 'Ячейка таблицы',
    th: 'Заголовок колонки',
    span: 'Бейдж / Текст',
    div: 'Блок / Панель',
    h2: 'Заголовок раздела',
    h3: 'Подзаголовок',
    nav: 'Панель навигации',
  };

  const humanType = tagMap[tag] || `Элемент <${tag}>`;
  const label = rawText ? `${humanType}: «${rawText}»` : humanType;

  if (scope === 'similar') {
    const validClasses = Array.from(el.classList).filter(
      c =>
        c &&
        !c.startsWith('animate-') &&
        !c.includes('cursor-') &&
        !c.startsWith('hover:') &&
        !c.startsWith('focus:')
    );
    if (validClasses.length > 0) {
      const escaped = validClasses
        .slice(0, 4)
        .map(c => `.${CSS.escape(c)}`)
        .join('');
      return {
        selector: `${tag}${escaped}`,
        label: `Все аналогичные (${label})`,
      };
    }
  }

  // Exact structural CSS path from #root for 'single' object mode
  const pathParts: string[] = [];
  let curr: HTMLElement | null = el;
  while (curr && curr.id !== 'root' && curr !== document.body && curr !== document.documentElement) {
    const cTag = curr.tagName.toLowerCase();
    const parent: HTMLElement | null = curr.parentElement;
    if (!parent) {
      pathParts.unshift(cTag);
      break;
    }
    const sameTagSiblings = Array.from(parent.children).filter(
      (sib: Element) => sib.tagName.toLowerCase() === cTag
    );
    if (sameTagSiblings.length > 1) {
      const idx = sameTagSiblings.indexOf(curr) + 1;
      pathParts.unshift(`${cTag}:nth-of-type(${idx})`);
    } else {
      pathParts.unshift(cTag);
    }
    curr = parent;
  }

  const finalSelector = pathParts.length > 0 ? `#root ${pathParts.join(' > ')}` : tag;
  return {
    selector: finalSelector,
    label,
  };
}

export function isLightTheme(theme: UiThemeConfig): boolean {
  const bg = theme.appBg || '#000000';
  const clean = bg.replace('#', '').trim();
  if (clean.length === 6) {
    const r = parseInt(clean.substring(0, 2), 16);
    const g = parseInt(clean.substring(2, 4), 16);
    const b = parseInt(clean.substring(4, 6), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 140;
  }
  return false;
}

// Generate live CSS stylesheet applying global theme colors, text sizing categories, and per-object overrides
export function buildCustomThemeStylesheet(
  theme: UiThemeConfig,
  overrides: ObjectColorOverride[],
  textSizes?: UiTextSizesConfig
): string {
  const sizes = textSizes || DEFAULT_TEXT_SIZES;
  const isDefault =
    theme.appBg === DEFAULT_UI_THEME.appBg &&
    theme.headerBg === DEFAULT_UI_THEME.headerBg &&
    theme.sidebarBg === DEFAULT_UI_THEME.sidebarBg &&
    theme.cardBg === DEFAULT_UI_THEME.cardBg &&
    theme.tableBg === DEFAULT_UI_THEME.tableBg &&
    theme.borderColor === DEFAULT_UI_THEME.borderColor &&
    theme.textPrimary === DEFAULT_UI_THEME.textPrimary &&
    theme.textSecondary === DEFAULT_UI_THEME.textSecondary &&
    theme.accentPrimary === DEFAULT_UI_THEME.accentPrimary &&
    theme.onlineBadge === DEFAULT_UI_THEME.onlineBadge &&
    theme.offlineBadge === DEFAULT_UI_THEME.offlineBadge;

  const isLight = isLightTheme(theme);
  const rules: string[] = [];

  const fontFamilyMap: Record<string, string> = {
    system: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    segoe: '"Segoe UI", Tahoma, Geneva, Verdana, sans-serif',
    roboto: 'Roboto, Arial, sans-serif',
    inter: 'Inter, system-ui, sans-serif',
    jetbrains: '"JetBrains Mono", "Courier New", Courier, monospace',
    courier: '"Courier New", Courier, monospace',
    impact: 'Impact, "Arial Black", sans-serif',
  };
  const fontCss = fontFamilyMap[sizes.fontFamily || 'system'] || fontFamilyMap.system;

  // Always expose CSS custom variables for typography, chat channels & theme
  rules.push(`
    :root {
      --arma-app-bg: ${theme.appBg};
      --arma-header-bg: ${theme.headerBg};
      --arma-sidebar-bg: ${theme.sidebarBg};
      --arma-card-bg: ${theme.cardBg};
      --arma-table-bg: ${theme.tableBg};
      --arma-border-color: ${theme.borderColor};
      --arma-text-primary: ${theme.textPrimary};
      --arma-text-secondary: ${theme.textSecondary};
      --arma-accent-primary: ${theme.accentPrimary};
      --arma-accent-text: ${theme.accentText};
      --arma-online-badge: ${theme.onlineBadge};
      --arma-offline-badge: ${theme.offlineBadge};
      --arma-chat-global: ${theme.chatGlobalColor};
      --arma-chat-side: ${theme.chatSideColor};
      --arma-chat-command: ${theme.chatCommandColor || '#eab308'};
      --arma-chat-group: ${theme.chatGroupColor};
      --arma-chat-vehicle: ${theme.chatVehicleColor};
      --arma-chat-direct: ${theme.chatDirectColor};
      --arma-chat-system: ${theme.chatSystemColor};
      --arma-font-base: ${sizes.baseTextPx}px;
      --arma-font-chat: ${sizes.chatTextPx}px;
      --arma-font-table: ${sizes.tableTextPx}px;
      --arma-font-heading: ${sizes.headingTextPx}px;
      --arma-font-sidebar: ${sizes.sidebarTextPx}px;
      --arma-font-family: ${fontCss};
    }

    body, #root {
      font-family: var(--arma-font-family) !important;
      font-size: var(--arma-font-base) !important;
    }

    /* Resizable Modal Windows */
    #root .arma-resizable-modal,
    body .arma-resizable-modal {
      resize: both !important;
      overflow: auto !important;
      min-width: 320px !important;
      min-height: 200px !important;
    }

    /* Dynamic Category Font Sizing */
    #root .arma-chat-container,
    #root .arma-chat-msg,
    #root [data-text-category="chat"] {
      font-size: var(--arma-font-chat) !important;
    }

    #root table,
    #root table td,
    #root table th,
    #root [data-text-category="table"] {
      font-size: var(--arma-font-table) !important;
    }

    #root h1,
    #root h2,
    #root h3,
    #root .modal-title,
    #root [data-text-category="heading"] {
      font-size: var(--arma-font-heading) !important;
    }
  `);

  // Global Theme Overrides when customized away from default
  if (!isDefault) {
    rules.push(`
      /* Main App Background */
      body, #root > div.min-h-screen {
        background-color: ${theme.appBg} !important;
        color: ${theme.textPrimary} !important;
      }

      /* Header & Navigation Bar */
      #root header {
        background-color: ${hexToRgba(theme.headerBg, 0.95)} !important;
        border-color: ${theme.borderColor} !important;
      }
      #root header > div:nth-of-type(2) {
        background-color: ${hexToRgba(theme.appBg, 0.85)} !important;
        border-color: ${theme.borderColor} !important;
      }

      /* Left Sidebar */
      #root aside > div {
        background-color: ${hexToRgba(theme.sidebarBg, 0.95)} !important;
        border-color: ${theme.borderColor} !important;
      }

      /* Cards, Panels & Modals */
      #root .bg-slate-900,
      #root .bg-slate-900\\/95,
      #root .bg-slate-900\\/90,
      #root .bg-slate-900\\/80,
      #root .bg-slate-900\\/70,
      #root .bg-slate-900\\/60,
      #root .bg-slate-900\\/40 {
        background-color: ${hexToRgba(theme.cardBg, isLight ? 0.96 : 0.90)} !important;
        border-color: ${theme.borderColor} !important;
      }

      /* Secondary Buttons & Control Pills */
      #root .bg-slate-800,
      #root .bg-slate-800\\/90,
      #root .bg-slate-800\\/80,
      #root .bg-slate-800\\/70,
      #root .bg-slate-800\\/60,
      #root .bg-slate-800\\/50,
      #root .bg-slate-800\\/40 {
        background-color: ${hexToRgba(theme.sidebarBg, isLight ? 0.92 : 0.85)} !important;
        border-color: ${theme.borderColor} !important;
      }

      /* Tables, Inputs & Inner Containers */
      #root .bg-slate-950,
      #root .bg-slate-950\\/90,
      #root .bg-slate-950\\/80,
      #root .bg-slate-950\\/75,
      #root .bg-slate-950\\/70,
      #root .bg-slate-950\\/60,
      #root .bg-slate-950\\/50 {
        background-color: ${hexToRgba(theme.tableBg, isLight ? 0.95 : 0.92)} !important;
        border-color: ${theme.borderColor} !important;
      }

      #root input,
      #root select,
      #root textarea {
        background-color: ${hexToRgba(theme.tableBg, isLight ? 0.98 : 0.92)} !important;
        color: ${theme.textPrimary} !important;
        border-color: ${theme.borderColor} !important;
      }
      #root input::placeholder,
      #root textarea::placeholder {
        color: ${theme.textSecondary} !important;
        opacity: 0.7;
      }

      /* Borders & Dividers */
      #root .border-slate-800,
      #root .border-slate-800\\/90,
      #root .border-slate-800\\/80,
      #root .border-slate-800\\/70,
      #root .border-slate-800\\/60,
      #root .border-slate-700 {
        border-color: ${theme.borderColor} !important;
      }
      #root .divide-slate-800\\/60 > :not([hidden]) ~ :not([hidden]),
      #root .divide-slate-800\\/70 > :not([hidden]) ~ :not([hidden]) {
        border-color: ${theme.borderColor} !important;
      }

      /* Primary & Secondary Typography */
      #root .text-white,
      #root .text-slate-100,
      #root .text-slate-200 {
        color: ${theme.textPrimary} !important;
      }
      #root .text-slate-300 {
        color: ${isLight ? theme.textSecondary : '#cbd5e1'} !important;
      }
      #root .text-slate-400,
      #root .text-slate-500 {
        color: ${theme.textSecondary} !important;
      }

      /* Primary Accent Buttons & Highlights */
      #root .bg-amber-500,
      #root .from-amber-500 {
        background-color: ${theme.accentPrimary} !important;
        background-image: none !important;
        color: ${theme.accentText} !important;
      }
      #root .text-amber-400,
      #root .text-amber-300 {
        color: ${theme.accentPrimary} !important;
      }
      #root .border-amber-500\\/30,
      #root .border-amber-500\\/40,
      #root .border-amber-500\\/50,
      #root .border-amber-500\\/60 {
        border-color: ${hexToRgba(theme.accentPrimary, 0.45)} !important;
      }
      #root .bg-amber-500\\/10,
      #root .bg-amber-500\\/15,
      #root .bg-amber-500\\/20 {
        background-color: ${hexToRgba(theme.accentPrimary, 0.18)} !important;
      }

      /* Online / Offline Status Indicators */
      #root .bg-emerald-400,
      #root .bg-emerald-500 {
        background-color: ${theme.onlineBadge} !important;
      }
      #root .text-emerald-400,
      #root .text-emerald-300 {
        color: ${theme.onlineBadge} !important;
      }
      #root .bg-rose-500,
      #root .bg-rose-600 {
        background-color: ${theme.offlineBadge} !important;
      }
      #root .text-rose-400,
      #root .text-rose-300 {
        color: ${theme.offlineBadge} !important;
      }

      ${isLight ? `
        /* Light Mode Specific Elevation & Contrast */
        #root .shadow-2xl,
        #root .shadow-xl {
          box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.08), 0 8px 10px -6px rgba(0, 0, 0, 0.04) !important;
        }
        #root table thead {
          background-color: ${hexToRgba(theme.tableBg, 0.98)} !important;
        }
      ` : ''}
    `);
  }

  // Dynamic Personalization Animations, Glassmorphism & Corner Radius (Desktop + Mobile)
  const anim = normalizeUiAnimations(theme.animations);

  // Corner radius preset (sharp tactical / normal / soft modern)
  if (anim.borderRadiusStyle === 'sharp') {
    rules.push(`
      #root .rounded-2xl { border-radius: 0.375rem !important; }
      #root .rounded-xl { border-radius: 0.25rem !important; }
      #root .rounded-lg { border-radius: 0.1875rem !important; }
    `);
  } else if (anim.borderRadiusStyle === 'soft') {
    rules.push(`
      #root .rounded-2xl { border-radius: 1.35rem !important; }
      #root .rounded-xl { border-radius: 1rem !important; }
      #root .rounded-lg { border-radius: 0.75rem !important; }
    `);
  }

  // Frosted Glassmorphism effect on header, navbars, and modal shells
  if (anim.glassmorphism) {
    rules.push(`
      #root header,
      #root nav,
      #root .arma-glass-surface {
        backdrop-filter: blur(14px) saturate(135%) !important;
        -webkit-backdrop-filter: blur(14px) saturate(135%) !important;
      }
      #root header {
        background-color: ${hexToRgba(theme.headerBg || '#0f172a', 0.82)} !important;
      }
    `);
  }

  const barDur = anim.speed === 'slow' ? '3.6s' : anim.speed === 'fast' ? '1.25s' : '2.2s';
  const stripeDur = anim.speed === 'slow' ? '1.65s' : anim.speed === 'fast' ? '0.52s' : '0.95s';
  const msgDur = anim.speed === 'slow' ? '0.38s' : anim.speed === 'fast' ? '0.15s' : '0.24s';
  const uiDur = anim.speed === 'slow' ? '0.34s' : anim.speed === 'fast' ? '0.14s' : '0.22s';
  const haloDur = anim.speed === 'slow' ? '2.8s' : anim.speed === 'fast' ? '1.2s' : '1.9s';
  const accentGlowRgba = hexToRgba(theme.accentPrimary || '#f59e0b', 0.32);
  const accentSoftRgba = hexToRgba(theme.accentPrimary || '#f59e0b', 0.16);

  if (!anim.enabled) {
    rules.push(`
      #root .arma-server-bar-fill,
      #root .arma-server-bar-fill::after,
      #root .arma-chat-msg-animated,
      #root .arma-online-dot,
      #root .arma-tab-stage,
      #root .animate-pulse,
      #root .animate-bounce {
        animation: none !important;
      }
      #root .arma-server-bar-fill {
        transition: width 150ms linear !important;
      }
    `);
  } else {
    let serverBarCss = `
      #root .arma-server-bar-fill {
        overflow: hidden;
        transition: width ${uiDur} cubic-bezier(0.22, 1, 0.36, 1) !important;
      }
    `;
    if (anim.serverBarStyle === 'shimmer') {
      serverBarCss += `
        #root .arma-server-bar-fill::after {
          content: '';
          position: absolute;
          inset: 0;
          width: 48%;
          background: linear-gradient(105deg, transparent 0%, rgba(255, 255, 255, 0.42) 50%, transparent 100%);
          animation: armaBarShimmer ${barDur} cubic-bezier(0.4, 0, 0.2, 1) infinite;
          pointer-events: none;
        }
      `;
    } else if (anim.serverBarStyle === 'stripes') {
      serverBarCss += `
        #root .arma-server-bar-fill::after {
          content: '';
          position: absolute;
          inset: 0;
          background-image: repeating-linear-gradient(
            -45deg,
            rgba(255, 255, 255, 0.24) 0px,
            rgba(255, 255, 255, 0.24) 7px,
            transparent 7px,
            transparent 14px
          );
          background-size: 28px 28px;
          animation: armaBarStripes ${stripeDur} linear infinite;
          pointer-events: none;
        }
      `;
    } else if (anim.serverBarStyle === 'pulse') {
      serverBarCss += `
        #root .arma-server-bar-fill {
          animation: armaBarPulse ${barDur} ease-in-out infinite;
        }
      `;
    } else if (anim.serverBarStyle === 'wave') {
      serverBarCss += `
        #root .arma-server-bar-fill {
          background-size: 220% 100% !important;
          animation: armaBarWave ${barDur} ease-in-out infinite;
        }
      `;
    }

    let chatAnimCss = '';
    if (anim.chatMessageAnim === 'slide') {
      chatAnimCss = `
        #root .arma-chat-msg-animated {
          animation: armaChatSlideIn ${msgDur} cubic-bezier(0.16, 1, 0.3, 1) both;
          will-change: transform, opacity;
        }
      `;
    } else if (anim.chatMessageAnim === 'fade') {
      chatAnimCss = `
        #root .arma-chat-msg-animated {
          animation: armaChatFadeIn ${msgDur} ease-out both;
          will-change: opacity;
        }
      `;
    } else if (anim.chatMessageAnim === 'pop') {
      chatAnimCss = `
        #root .arma-chat-msg-animated {
          animation: armaChatPopIn ${msgDur} cubic-bezier(0.34, 1.56, 0.64, 1) both;
          will-change: transform, opacity;
        }
      `;
    }

    rules.push(`
      ${serverBarCss}
      ${chatAnimCss}
      ${
        anim.onlineStatusPulse
          ? `
        #root .arma-online-dot {
          animation: armaOnlineHalo ${haloDur} ease-out infinite;
        }
      `
          : `
        #root .arma-online-dot {
          animation: none !important;
        }
      `
      }
      ${
        anim.cardHoverEffects
          ? `
        #root .arma-interactive-card {
          transition: transform ${uiDur} cubic-bezier(0.22, 1, 0.36, 1), border-color ${uiDur} ease, box-shadow ${uiDur} ease, background-color ${uiDur} ease !important;
        }
        @media (hover: hover) {
          #root .arma-interactive-card:hover {
            transform: translateY(-1.5px);
            box-shadow: 0 8px 20px -10px ${accentGlowRgba};
          }
        }
        #root .arma-interactive-card:active {
          transform: scale(0.992);
        }
      `
          : ''
      }
      ${
        anim.tabTransitions
          ? `
        #root .arma-tab-stage {
          animation: armaTabStageIn ${uiDur} cubic-bezier(0.16, 1, 0.3, 1) both;
        }
      `
          : ''
      }
      ${
        anim.ambientGlow
          ? `
        #root .arma-ambient-active {
          box-shadow: 0 0 0 1px ${accentGlowRgba}, 0 8px 24px -8px ${accentGlowRgba}, inset 0 1px 0 ${accentSoftRgba} !important;
        }
      `
          : ''
      }
    `);
  }

  // Per-Object Custom Overrides (Any clicked UI element)
  for (const ov of overrides) {
    if (!ov.selector) continue;
    const decls: string[] = [];
    if (ov.bgColor) {
      const alpha = typeof ov.bgOpacity === 'number' ? ov.bgOpacity : 1;
      const rgba = hexToRgba(ov.bgColor, alpha);
      decls.push(`background-color: ${rgba} !important;`);
      decls.push(`background-image: none !important;`);
    }
    if (ov.textColor) {
      decls.push(`color: ${ov.textColor} !important;`);
    }
    if (ov.borderColor) {
      decls.push(`border-color: ${ov.borderColor} !important;`);
    }
    if (typeof ov.fontSizePx === 'number' && ov.fontSizePx > 0) {
      decls.push(`font-size: ${ov.fontSizePx}px !important;`);
      decls.push(`line-height: 1.35 !important;`);
    }
    if (decls.length > 0) {
      rules.push(`
        ${ov.selector} {
          ${decls.join('\n          ')}
        }
      `);
    }
  }

  return rules.join('\n');
}
