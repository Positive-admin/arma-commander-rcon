import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeToSharedLiveEvents, type RconLiveEvent } from '../services/networkService.ts';
import { notifyWarning } from '../services/systemMessages.ts';

export interface ModUpdateAlertPayload {
  modId: string;
  modName: string;
  workshopId?: string;
  timeUpdated?: number;
  receivedAt: number;
}

export interface UseModUpdateNotificationsOptions {
  /** Включить или приостановить подписку на события MOD_UPDATE_ALERT */
  enabled?: boolean;
  /** Колбэк, вызываемый при каждом новом событии обновления мода */
  onModUpdateAlert?: (alert: ModUpdateAlertPayload) => void;
}

/**
 * React-хук для Тонкого Клиента.
 * Подписывается на WebSocket-событие `MOD_UPDATE_ALERT`, пушит предупреждение
 * в нижнюю панель SystemMessagesDock и отслеживает список модов, ожидающих обновления.
 */
export function useModUpdateNotifications(
  options: UseModUpdateNotificationsOptions = {}
) {
  const { enabled = true, onModUpdateAlert } = options;

  const [pendingUpdateModIds, setPendingUpdateModIds] = useState<string[]>([]);
  const [lastAlert, setLastAlert] = useState<ModUpdateAlertPayload | null>(null);

  const onAlertRef = useRef(onModUpdateAlert);
  onAlertRef.current = onModUpdateAlert;

  /**
   * Сбрасывает флаг ожидаемого обновления у указанных модов (или у всех сразу).
   */
  const clearModUpdateFlags = useCallback((modIds?: string[]) => {
    if (!modIds || modIds.length === 0) {
      setPendingUpdateModIds([]);
      return;
    }
    const toRemove = new Set(modIds.map((id) => String(id).trim()));
    setPendingUpdateModIds((prev) => prev.filter((id) => !toRemove.has(id)));
  }, []);

  useEffect(() => {
    if (!enabled) return;

    const handleEvent = (event: RconLiveEvent) => {
      if (!event || event.type !== 'MOD_UPDATE_ALERT') {
        return;
      }

      const rawModId = event.modId ?? event.data?.modId ?? '';
      const rawModName = event.modName ?? event.data?.modName ?? rawModId;
      const modId = String(rawModId).trim();
      const modName = String(rawModName || 'Неизвестный мод').trim();

      if (!modId && !modName) {
        return;
      }

      const alertText = `⚠️ Доступно обновление мода: ${modName}. Рекомендуется обновить сервер.`;

      // Добавляем уведомление в нижнюю панель SystemMessagesDock
      notifyWarning('Обновление мода Steam Workshop', alertText, {
        dedupeKey: `mod-update-alert:${modId || modName}`,
        source: 'steam-update-checker',
        persistent: true,
        details: modId ? `ID мода: ${modId} | Название: ${modName}` : modName,
      });

      const alertPayload: ModUpdateAlertPayload = {
        modId: modId || modName,
        modName,
        workshopId: event.data?.workshopId,
        timeUpdated: event.data?.timeUpdated,
        receivedAt: Date.now(),
      };

      setLastAlert(alertPayload);
      if (modId) {
        setPendingUpdateModIds((prev) =>
          prev.includes(modId) ? prev : [...prev, modId]
        );
      }

      try {
        onAlertRef.current?.(alertPayload);
      } catch (err) {
        console.error('[useModUpdateNotifications] Callback error:', err);
      }
    };

    const unsubscribe = subscribeToSharedLiveEvents(handleEvent);
    return () => {
      unsubscribe();
    };
  }, [enabled]);

  return {
    pendingUpdateModIds,
    lastAlert,
    clearModUpdateFlags,
  };
}

export default useModUpdateNotifications;
