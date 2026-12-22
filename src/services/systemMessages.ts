import { SystemMessage, SystemMessageSeverity } from '../types/arma.ts';

export interface PushSystemMessageInput {
  severity: SystemMessageSeverity;
  title: string;
  description: string;
  details?: string;
  dedupeKey?: string;
  source?: string;
  actionLabel?: string;
  onAction?: () => void;
  autoHideSec?: number;
  persistent?: boolean;
  bypassMute?: boolean;
}

export interface SystemMessagesRuntimeConfig {
  masterEnabled: boolean;
  dockNoticesEnabled: boolean;
  autoHideNotices: boolean;
  autoHideDurationSec: number;
  allowUiActionNotices: boolean;
}

export type SystemMessageDismissReason = 'auto_hide' | 'manual' | 'cleared' | 'suppressed';

export interface ArchivedSystemMessage extends SystemMessage {
  dismissedAt: number;
  dismissReason: SystemMessageDismissReason;
}

const MAX_STORED_MESSAGES = 50;
const MAX_ARCHIVED_MESSAGES = 200;
const ARCHIVE_STORAGE_KEY = 'arma_archived_system_messages_v1';

let runtimeConfig: SystemMessagesRuntimeConfig = {
  masterEnabled: true,
  dockNoticesEnabled: true,
  autoHideNotices: true,
  autoHideDurationSec: 6,
  allowUiActionNotices: true,
};

let messagesStore: SystemMessage[] = [];
let archivedMessagesStore: ArchivedSystemMessage[] = [];

try {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.removeItem(ARCHIVE_STORAGE_KEY);
  }
} catch {
  // ignore storage errors
}

const listeners = new Set<(messages: SystemMessage[]) => void>();
const archiveListeners = new Set<(messages: ArchivedSystemMessage[]) => void>();
const autoDismissTimers = new Map<string, ReturnType<typeof setTimeout>>();

function persistArchivedStore() {
  // Strict multi-admin client policy: system notification archive lives only in RAM for the active session
}

function notifyListeners() {
  const snapshot = [...messagesStore];
  listeners.forEach(cb => {
    try {
      cb(snapshot);
    } catch {
      // ignore listener error
    }
  });
}

function notifyArchiveListeners() {
  persistArchivedStore();
  const snapshot = [...archivedMessagesStore];
  archiveListeners.forEach(cb => {
    try {
      cb(snapshot);
    } catch {
      // ignore listener error
    }
  });
}

function recordArchivedMessage(msg: SystemMessage, reason: SystemMessageDismissReason) {
  const now = Date.now();
  const existingIdx = archivedMessagesStore.findIndex(m => m.id === msg.id || (m.dedupeKey === msg.dedupeKey && now - m.dismissedAt < 15000));
  const entry: ArchivedSystemMessage = {
    ...msg,
    dismissedAt: now,
    dismissReason: reason,
  };
  if (existingIdx >= 0) {
    const prev = archivedMessagesStore[existingIdx];
    const merged: ArchivedSystemMessage = {
      ...entry,
      occurrences: Math.max(prev.occurrences || 1, msg.occurrences || 1),
    };
    archivedMessagesStore = [
      merged,
      ...archivedMessagesStore.filter((_, idx) => idx !== existingIdx),
    ].slice(0, MAX_ARCHIVED_MESSAGES);
  } else {
    archivedMessagesStore = [entry, ...archivedMessagesStore].slice(0, MAX_ARCHIVED_MESSAGES);
  }
}

function clearAutoDismissTimer(id: string) {
  const existing = autoDismissTimers.get(id);
  if (existing) {
    clearTimeout(existing);
    autoDismissTimers.delete(id);
  }
}

function scheduleAutoDismissTimer(id: string, delayMs: number) {
  clearAutoDismissTimer(id);
  const safeMs = Math.max(1500, Math.min(60000, delayMs));
  const timer = setTimeout(() => {
    autoDismissTimers.delete(id);
    dismissSystemMessage(id, 'auto_hide');
  }, safeMs);
  autoDismissTimers.set(id, timer);
}

export function pauseSystemMessageAutoHide(id: string): void {
  clearAutoDismissTimer(id);
}

export function resumeSystemMessageAutoHide(id: string): void {
  const msg = messagesStore.find(m => m.id === id);
  if (!msg || !msg.autoHideMs) return;
  scheduleAutoDismissTimer(id, Math.max(2000, msg.autoHideMs));
}

function buildDedupeKey(input: PushSystemMessageInput): string {
  if (input.dedupeKey && input.dedupeKey.trim()) {
    return input.dedupeKey.trim();
  }
  return `${input.severity}::${String(input.title || '').trim().toLowerCase()}::${String(input.description || '').trim().toLowerCase()}`;
}

export function getSystemMessagesConfig(): SystemMessagesRuntimeConfig {
  return { ...runtimeConfig };
}

export function configureSystemMessages(next: Partial<SystemMessagesRuntimeConfig>): void {
  const prev = runtimeConfig;
  runtimeConfig = {
    ...runtimeConfig,
    ...next,
    autoHideDurationSec: Math.max(
      2,
      Math.min(30, Number(next.autoHideDurationSec ?? runtimeConfig.autoHideDurationSec) || 6)
    ),
  };

  let storeChanged = false;
  let archiveChanged = false;

  // If master switch or dock notices disabled, immediately clear non-warning/non-error notices
  if (!runtimeConfig.masterEnabled || !runtimeConfig.dockNoticesEnabled) {
    const filtered = messagesStore.filter(m => {
      if (m.severity === 'notice') {
        clearAutoDismissTimer(m.id);
        recordArchivedMessage(m, 'cleared');
        archiveChanged = true;
        storeChanged = true;
        return false;
      }
      return true;
    });
    if (storeChanged) {
      messagesStore = filtered;
      notifyListeners();
    }
    if (archiveChanged) {
      notifyArchiveListeners();
    }
    return;
  }

  // Sync timers for currently active notices when autoHide toggle or duration changes
  if (
    prev.autoHideNotices !== runtimeConfig.autoHideNotices ||
    prev.autoHideDurationSec !== runtimeConfig.autoHideDurationSec
  ) {
    const ttlMs = runtimeConfig.autoHideDurationSec * 1000;
    const now = Date.now();
    messagesStore = messagesStore.map(m => {
      if (m.severity !== 'notice') return m;
      if (!runtimeConfig.autoHideNotices) {
        clearAutoDismissTimer(m.id);
        if (m.autoHideMs !== undefined || m.expiresAt !== undefined) {
          storeChanged = true;
          return { ...m, autoHideMs: undefined, expiresAt: undefined };
        }
        return m;
      }
      storeChanged = true;
      scheduleAutoDismissTimer(m.id, ttlMs);
      return { ...m, autoHideMs: ttlMs, expiresAt: now + ttlMs };
    });
    if (storeChanged) {
      notifyListeners();
    }
  }
}

export function subscribeToSystemMessages(cb: (messages: SystemMessage[]) => void): () => void {
  listeners.add(cb);
  cb([...messagesStore]);
  return () => {
    listeners.delete(cb);
  };
}

export function subscribeToArchivedSystemMessages(cb: (messages: ArchivedSystemMessage[]) => void): () => void {
  archiveListeners.add(cb);
  cb([...archivedMessagesStore]);
  return () => {
    archiveListeners.delete(cb);
  };
}

export function getSystemMessages(): SystemMessage[] {
  return [...messagesStore];
}

export function getArchivedSystemMessages(): ArchivedSystemMessage[] {
  return [...archivedMessagesStore];
}

export function clearArchivedSystemMessages(): void {
  if (archivedMessagesStore.length === 0) return;
  archivedMessagesStore = [];
  notifyArchiveListeners();
}

export function deleteArchivedSystemMessage(id: string): void {
  const next = archivedMessagesStore.filter(m => m.id !== id);
  if (next.length !== archivedMessagesStore.length) {
    archivedMessagesStore = next;
    notifyArchiveListeners();
  }
}

export function restoreArchivedSystemMessage(id: string): void {
  const target = archivedMessagesStore.find(m => m.id === id);
  if (!target) return;
  archivedMessagesStore = archivedMessagesStore.filter(m => m.id !== id);
  notifyArchiveListeners();
  pushSystemMessage({
    severity: target.severity === 'error' ? 'warning' : target.severity,
    title: target.title,
    description: target.description,
    details: target.details,
    source: target.source,
    actionLabel: target.actionLabel,
    onAction: target.onAction,
    bypassMute: true,
    autoHideSec: runtimeConfig.autoHideNotices ? runtimeConfig.autoHideDurationSec : undefined,
  });
}

/**
 * Adds a message to the bottom dock / blocking error queue.
 * - Deduplicates strictly: if a message with the same dedupeKey is already in the list,
 *   does NOT add a duplicate entry (refreshes details & auto-hide timer instead).
 * - Notices auto-hide automatically when autoHideNotices is enabled in settings.
 * - Warnings requiring user action and blocking Errors stay until handled or dismissed via ×.
 */
export function pushSystemMessage(input: PushSystemMessageInput): SystemMessage {
  const dedupeKey = buildDedupeKey(input);
  const now = Date.now();

  const shouldSuppressNotice =
    input.severity === 'notice' &&
    !input.bypassMute &&
    (!runtimeConfig.masterEnabled ||
      !runtimeConfig.dockNoticesEnabled ||
      (input.source === 'ui' && !runtimeConfig.allowUiActionNotices));

  if (shouldSuppressNotice) {
    const suppressedMsg: SystemMessage = {
      id: `sysmsg-suppressed-${now}-${Math.random().toString(36).slice(2, 6)}`,
      dedupeKey,
      severity: input.severity,
      title: String(input.title || '').trim() || 'Уведомление',
      description: String(input.description || '').trim(),
      details: input.details ? String(input.details) : undefined,
      source: input.source,
      timestamp: now,
      occurrences: 1,
    };
    recordArchivedMessage(suppressedMsg, 'suppressed');
    notifyArchiveListeners();
    return suppressedMsg;
  }

  const shouldAutoHide =
    !input.persistent &&
    ((input.severity === 'notice' && runtimeConfig.autoHideNotices) ||
      (input.severity === 'warning' && typeof input.autoHideSec === 'number' && input.autoHideSec > 0));

  const ttlMs = shouldAutoHide
    ? Math.max(2, Math.min(30, Number(input.autoHideSec || runtimeConfig.autoHideDurationSec) || 6)) * 1000
    : undefined;

  const existingIdx = messagesStore.findIndex(m => m.dedupeKey === dedupeKey);
  if (existingIdx >= 0) {
    const existing = messagesStore[existingIdx];
    const updated: SystemMessage = {
      ...existing,
      title: String(input.title || '').trim() || existing.title,
      description: String(input.description || '').trim() || existing.description,
      details: input.details || existing.details,
      actionLabel: input.actionLabel || existing.actionLabel,
      onAction: input.onAction || existing.onAction,
      timestamp: now,
      occurrences: (existing.occurrences || 1) + 1,
      autoHideMs: ttlMs,
      expiresAt: ttlMs ? now + ttlMs : undefined,
    };
    messagesStore[existingIdx] = updated;
    if (ttlMs) {
      scheduleAutoDismissTimer(updated.id, ttlMs);
    } else {
      clearAutoDismissTimer(updated.id);
    }
    notifyListeners();
    return updated;
  }

  const msg: SystemMessage = {
    id: `sysmsg-${now}-${Math.random().toString(36).slice(2, 7)}`,
    dedupeKey,
    severity: input.severity,
    title:
      String(input.title || '').trim() ||
      (input.severity === 'error' ? 'Ошибка' : input.severity === 'warning' ? 'Предупреждение' : 'Уведомление'),
    description: String(input.description || '').trim(),
    details: input.details ? String(input.details) : undefined,
    source: input.source,
    actionLabel: input.actionLabel,
    onAction: input.onAction,
    timestamp: now,
    occurrences: 1,
    autoHideMs: ttlMs,
    expiresAt: ttlMs ? now + ttlMs : undefined,
  };

  // Put blocking errors and warnings toward the top of the visible window, newest first
  const priorityWeight = (sev: SystemMessageSeverity) => (sev === 'error' ? 3 : sev === 'warning' ? 2 : 1);
  const nextList = [msg, ...messagesStore].sort((a, b) => {
    const wDiff = priorityWeight(b.severity) - priorityWeight(a.severity);
    if (wDiff !== 0) return wDiff;
    return b.timestamp - a.timestamp;
  });

  if (nextList.length > MAX_STORED_MESSAGES) {
    let droppedAny = false;
    for (const dropped of nextList.slice(MAX_STORED_MESSAGES)) {
      clearAutoDismissTimer(dropped.id);
      recordArchivedMessage(dropped, 'auto_hide');
      droppedAny = true;
    }
    if (droppedAny) {
      notifyArchiveListeners();
    }
  }
  messagesStore = nextList.slice(0, MAX_STORED_MESSAGES);

  if (ttlMs) {
    scheduleAutoDismissTimer(msg.id, ttlMs);
  }

  notifyListeners();
  return msg;
}

export function dismissSystemMessage(id: string, reason: SystemMessageDismissReason = 'manual'): void {
  clearAutoDismissTimer(id);
  const target = messagesStore.find(m => m.id === id);
  const next = messagesStore.filter(m => m.id !== id);
  if (next.length !== messagesStore.length) {
    messagesStore = next;
    if (target) {
      recordArchivedMessage(target, reason);
      notifyArchiveListeners();
    }
    notifyListeners();
  }
}

export function dismissSystemMessageByDedupeKey(dedupeKey: string, reason: SystemMessageDismissReason = 'manual'): void {
  const clean = String(dedupeKey || '').trim();
  if (!clean) return;
  let archivedAny = false;
  const next = messagesStore.filter(m => {
    if (m.dedupeKey === clean) {
      clearAutoDismissTimer(m.id);
      recordArchivedMessage(m, reason);
      archivedAny = true;
      return false;
    }
    return true;
  });
  if (next.length !== messagesStore.length) {
    messagesStore = next;
    if (archivedAny) {
      notifyArchiveListeners();
    }
    notifyListeners();
  }
}

export function clearNonErrorSystemMessages(): void {
  let archivedAny = false;
  messagesStore = messagesStore.filter(m => {
    if (m.severity === 'error') return true;
    clearAutoDismissTimer(m.id);
    recordArchivedMessage(m, 'cleared');
    archivedAny = true;
    return false;
  });
  if (archivedAny) {
    notifyArchiveListeners();
  }
  notifyListeners();
}

export function notifyInfo(
  title: string,
  description: string,
  opts?: Partial<Omit<PushSystemMessageInput, 'severity' | 'title' | 'description'>>
): SystemMessage {
  return pushSystemMessage({
    severity: 'notice',
    title,
    description,
    ...opts,
  });
}

export function notifyWarning(
  title: string,
  description: string,
  opts?: Partial<Omit<PushSystemMessageInput, 'severity' | 'title' | 'description'>>
): SystemMessage {
  return pushSystemMessage({
    severity: 'warning',
    title,
    description,
    ...opts,
  });
}

export function notifyBlockingError(
  title: string,
  description: string,
  fullDetails: string,
  opts?: Partial<Omit<PushSystemMessageInput, 'severity' | 'title' | 'description' | 'details'>>
): SystemMessage {
  return pushSystemMessage({
    severity: 'error',
    title,
    description,
    details: fullDetails || description,
    ...opts,
  });
}
