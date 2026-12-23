export const MOSCOW_TIMEZONE = 'Europe/Moscow';
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

export interface MoscowDateParts {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
  hhmm: string;
  hhmmss: string;
  dateKey: string;
  minuteKey: string;
  /** 1 = Пн .. 7 = Вс (стандарт Планировщик расписания) */
  isoWeekday: number;
  totalMinutes: number;
  ms: number;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function toValidDate(input?: Date | number | string | null): Date | null {
  if (input === null || input === undefined || input === '') return null;
  if (input instanceof Date) {
    return isNaN(input.getTime()) ? null : input;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null;
    const d = new Date(input);
    return isNaN(d.getTime()) ? null : d;
  }
  const str = String(input).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num < 10_000_000_000 ? num * 1000 : num;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

const mskPartsFormatter = (() => {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: MOSCOW_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hour12: false,
    });
  } catch {
    return null;
  }
})();

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export function getMoscowParts(input?: Date | number | string | null): MoscowDateParts {
  const valid = input === undefined ? new Date() : toValidDate(input) || new Date();
  const ms = valid.getTime();

  if (mskPartsFormatter) {
    try {
      const parts = mskPartsFormatter.formatToParts(valid);
      const map: Record<string, string> = {};
      for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
      }
      const year = Number(map.year);
      const month = Number(map.month);
      const day = Number(map.day);
      let hours = Number(map.hour);
      if (hours === 24) hours = 0;
      const minutes = Number(map.minute);
      const seconds = Number(map.second);
      const isoWeekday = WEEKDAY_TO_ISO[map.weekday] || (() => {
        const shifted = new Date(ms + MSK_OFFSET_MS);
        const wd = shifted.getUTCDay();
        return wd === 0 ? 7 : wd;
      })();

      if (
        Number.isFinite(year) &&
        Number.isFinite(month) &&
        Number.isFinite(day) &&
        Number.isFinite(hours) &&
        Number.isFinite(minutes) &&
        Number.isFinite(seconds)
      ) {
        const hhmm = `${pad2(hours)}:${pad2(minutes)}`;
        const hhmmss = `${hhmm}:${pad2(seconds)}`;
        const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
        return {
          year,
          month,
          day,
          hours,
          minutes,
          seconds,
          hhmm,
          hhmmss,
          dateKey,
          minuteKey: `${dateKey}_${hhmm}`,
          isoWeekday,
          totalMinutes: hours * 60 + minutes,
          ms,
        };
      }
    } catch {
      // fallback to fixed UTC+3 arithmetic
    }
  }

  const shifted = new Date(ms + MSK_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  const wd = shifted.getUTCDay();
  const isoWeekday = wd === 0 ? 7 : wd;
  const hhmm = `${pad2(hours)}:${pad2(minutes)}`;
  const hhmmss = `${hhmm}:${pad2(seconds)}`;
  const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;

  return {
    year,
    month,
    day,
    hours,
    minutes,
    seconds,
    hhmm,
    hhmmss,
    dateKey,
    minuteKey: `${dateKey}_${hhmm}`,
    isoWeekday,
    totalMinutes: hours * 60 + minutes,
    ms,
  };
}

export function getMoscowDateKey(input?: Date | number | string | null): string {
  return getMoscowParts(input).dateKey;
}

export function shiftMoscowDateKey(daysDelta: number, baseInput?: Date | number | string | null): string {
  const baseMs = (baseInput === undefined ? Date.now() : (toValidDate(baseInput)?.getTime() ?? Date.now()));
  return getMoscowDateKey(baseMs + daysDelta * 86_400_000);
}

export function moscowDateKeyToNoonDate(dateKey: string): Date | null {
  const parts = String(dateKey || '').trim().split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return null;
  const [y, m, d] = parts;
  const iso = `${y}-${pad2(m)}-${pad2(d)}T12:00:00+03:00`;
  const dt = new Date(iso);
  return isNaN(dt.getTime()) ? null : dt;
}

export function formatMoscowTime(
  input?: Date | number | string | null,
  options?: { withSeconds?: boolean; withMskSuffix?: boolean }
): string {
  const valid = input === undefined ? new Date() : toValidDate(input);
  if (!valid) return '—';
  const withSeconds = options?.withSeconds !== false;
  const formatted = valid.toLocaleTimeString('ru-RU', {
    timeZone: MOSCOW_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
  });
  return options?.withMskSuffix ? `${formatted} МСК` : formatted;
}

export function formatMoscowDate(
  input?: Date | number | string | null,
  intlOptions?: Intl.DateTimeFormatOptions
): string {
  const valid = input === undefined ? new Date() : toValidDate(input);
  if (!valid) return '—';
  return valid.toLocaleDateString('ru-RU', {
    timeZone: MOSCOW_TIMEZONE,
    ...(intlOptions || { day: '2-digit', month: '2-digit', year: 'numeric' }),
  });
}

export function formatMoscowDateTime(
  input?: Date | number | string | null,
  options?: { withSeconds?: boolean; withMskSuffix?: boolean; shortDate?: boolean }
): string {
  const valid = input === undefined ? new Date() : toValidDate(input);
  if (!valid) return '—';
  const withSeconds = options?.withSeconds !== false;
  const intlOpts: Intl.DateTimeFormatOptions = options?.shortDate
    ? {
        timeZone: MOSCOW_TIMEZONE,
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        ...(withSeconds ? { second: '2-digit' } : {}),
      }
    : {
        timeZone: MOSCOW_TIMEZONE,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        ...(withSeconds ? { second: '2-digit' } : {}),
      };
  const formatted = valid.toLocaleString('ru-RU', intlOpts);
  return options?.withMskSuffix ? `${formatted} МСК` : formatted;
}

export function formatMoscowChatMessageTime(input?: Date | number | string | null): string {
  const valid = toValidDate(input) || new Date();
  const isTodayMsk = getMoscowDateKey(Date.now()) === getMoscowDateKey(valid);
  if (isTodayMsk) {
    return formatMoscowTime(valid, { withSeconds: true });
  }
  const shortDate = formatMoscowDate(valid, { day: '2-digit', month: '2-digit' });
  const time = formatMoscowTime(valid, { withSeconds: true });
  return `${shortDate} ${time}`;
}
