import {
  ExecutionPriority,
  TransactionStepLog,
  TransactionTrace,
} from '../types/arma.ts';

export interface EnqueueTransactionOptions<T = any> {
  operationKey: string;
  label: string;
  command: string;
  priority: ExecutionPriority;
  dedupeKey?: string;
  silent?: boolean;
  execute: (ctx: {
    txId: string;
    signal: AbortSignal;
    addStep: (stage: string, detail?: string) => void;
  }) => Promise<T>;
  rollback?: (error: Error, trace: TransactionTrace) => Promise<void> | void;
}

interface InternalQueuedTx<T = any> {
  trace: TransactionTrace;
  silent: boolean;
  uiVisible: boolean;
  execute: EnqueueTransactionOptions<T>['execute'];
  rollback?: EnqueueTransactionOptions<T>['rollback'];
  controller: AbortController;
  waiters: Array<{
    resolve: (val: T) => void;
    reject: (err: any) => void;
  }>;
  cancelledByReason?: string;
}

export interface TransactionQueueSnapshot {
  inFlight: TransactionTrace | null;
  queued: TransactionTrace[];
  recentHistory: TransactionTrace[];
  hasPriority5PendingOrRunning: boolean;
  totalQueued: number;
}

const MAX_HISTORY = 30;
const UI_NOTIFY_THROTTLE_MS = 120;
const SILENT_PROMOTE_MS = 450;

export class PriorityTransactionQueue {
  private queue: InternalQueuedTx<any>[] = [];
  private inFlight: InternalQueuedTx<any> | null = null;
  private history: TransactionTrace[] = [];
  private listeners = new Set<(snap: TransactionQueueSnapshot) => void>();
  private seq = 0;
  private notifyTimer: any = null;
  private lastNotifyAt = 0;

  private buildSnapshot(): TransactionQueueSnapshot {
    const visibleInFlight =
      this.inFlight && (this.inFlight.uiVisible || !this.inFlight.silent || this.queue.length > 0)
        ? this.inFlight
        : null;
    const visibleQueued = this.queue.filter(q => !q.silent || q.uiVisible);
    const hasP5 =
      (this.inFlight !== null && this.inFlight.trace.priority === 5) ||
      this.queue.some(q => q.trace.priority === 5);

    return {
      inFlight: visibleInFlight
        ? { ...visibleInFlight.trace, steps: [...visibleInFlight.trace.steps] }
        : null,
      queued: visibleQueued.map(q => ({ ...q.trace, steps: [...q.trace.steps] })),
      recentHistory: this.history.map(h => ({ ...h, steps: [...h.steps] })),
      hasPriority5PendingOrRunning: hasP5,
      totalQueued: visibleQueued.length,
    };
  }

  private emitNow() {
    this.lastNotifyAt = Date.now();
    const snap = this.buildSnapshot();
    this.listeners.forEach(cb => {
      try {
        cb(snap);
      } catch {
        // ignore
      }
    });
  }

  private notify(immediate = false) {
    if (this.listeners.size === 0) return;
    if (immediate) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      this.emitNow();
      return;
    }

    const elapsed = Date.now() - this.lastNotifyAt;
    if (elapsed >= UI_NOTIFY_THROTTLE_MS && !this.notifyTimer) {
      this.emitNow();
      return;
    }

    if (!this.notifyTimer) {
      const waitMs = Math.max(25, UI_NOTIFY_THROTTLE_MS - elapsed);
      this.notifyTimer = setTimeout(() => {
        this.notifyTimer = null;
        this.emitNow();
      }, waitMs);
    }
  }

  public subscribe(cb: (snap: TransactionQueueSnapshot) => void): () => void {
    this.listeners.add(cb);
    cb(this.buildSnapshot());
    return () => {
      this.listeners.delete(cb);
    };
  }

  public getSnapshot(): TransactionQueueSnapshot {
    return this.buildSnapshot();
  }

  private addStepToTrace(trace: TransactionTrace, stage: string, detail?: string) {
    const step: TransactionStepLog = {
      stage,
      timestamp: Date.now(),
      ...(detail ? { detail } : {}),
    };
    trace.steps.push(step);
  }

  /**
   * Enqueues a transaction with priority 1..5.
   * - Identical calls already queued (matching dedupeKey) are COALESCED/MERGED,
   *   and priority is upgraded to max(existing, incoming).
   * - Strictly serial: at most 1 transaction runs at a time; next starts only
   *   after the current transaction finishes or cancels/rolls back.
   * - Priority 5 strictly blocks all priorities 1..4 until drained.
   */
  public enqueue<T = any>(options: EnqueueTransactionOptions<T>): { txId: string; promise: Promise<T> } {
    const dedupeKey = (options.dedupeKey || `${options.operationKey}::${options.command}`).trim();
    const isSilent = Boolean(options.silent) && options.priority <= 2;

    // Check if an identical call is ALREADY waiting in the queue -> coalesce/merge
    const existingIdx = this.queue.findIndex(item => item.trace.dedupeKey === dedupeKey);
    if (existingIdx >= 0) {
      const existing = this.queue[existingIdx];
      const prevPriority = existing.trace.priority;
      const mergedPriority = Math.max(prevPriority, options.priority) as ExecutionPriority;
      existing.trace.priority = mergedPriority;
      existing.trace.mergedCount += 1;
      if (!isSilent) {
        existing.silent = false;
        existing.uiVisible = true;
      }
      if (options.priority >= prevPriority) {
        existing.execute = options.execute;
        existing.rollback = options.rollback;
        existing.trace.label = options.label;
        existing.trace.command = options.command;
      }
      this.addStepToTrace(
        existing.trace,
        'coalesced',
        `Объединено с идентичным вызовом (приоритет ${prevPriority} -> ${mergedPriority}, всего ${existing.trace.mergedCount})`
      );
      // Re-sort queue so higher priority moves ahead cleanly
      this.sortQueue();
      if (!existing.silent) {
        this.notify();
      }

      const promise = new Promise<T>((resolve, reject) => {
        existing.waiters.push({ resolve, reject });
      });
      return { txId: existing.trace.txId, promise };
    }

    this.seq += 1;
    const txId = `tx-${Date.now().toString(36)}-${this.seq}`;
    const trace: TransactionTrace = {
      txId,
      operationKey: options.operationKey,
      dedupeKey,
      label: options.label,
      command: options.command,
      priority: options.priority,
      status: 'queued',
      mergedCount: 1,
      createdAt: Date.now(),
      steps: [
        {
          stage: 'queued',
          timestamp: Date.now(),
          detail: `Поставлено в очередь с приоритетом ${options.priority}`,
        },
      ],
    };

    let resolveOuter!: (val: T) => void;
    let rejectOuter!: (err: any) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    const item: InternalQueuedTx<T> = {
      trace,
      silent: isSilent,
      uiVisible: !isSilent,
      execute: options.execute,
      rollback: options.rollback,
      controller: new AbortController(),
      waiters: [{ resolve: resolveOuter, reject: rejectOuter }],
    };

    this.queue.push(item);
    this.sortQueue();
    if (!item.silent || this.queue.length > 1) {
      this.notify();
    }
    void this.pump();

    return { txId, promise };
  }

  private sortQueue() {
    this.queue.sort((a, b) => {
      if (b.trace.priority !== a.trace.priority) {
        return b.trace.priority - a.trace.priority;
      }
      return a.trace.createdAt - b.trace.createdAt;
    });
  }

  /**
   * Cancels a queued or running transaction and triggers rollback if present.
   */
  public async cancelTransaction(txId: string, reason = 'Отменено пользователем или по ошибке'): Promise<boolean> {
    const qIdx = this.queue.findIndex(q => q.trace.txId === txId);
    if (qIdx >= 0) {
      const [removed] = this.queue.splice(qIdx, 1);
      removed.trace.status = 'cancelled';
      removed.trace.finishedAt = Date.now();
      removed.trace.error = reason;
      this.addStepToTrace(removed.trace, 'cancelled', reason);
      const cancelErr = new Error(reason);
      if (removed.rollback) {
        try {
          await removed.rollback(cancelErr, removed.trace);
          removed.trace.rolledBack = true;
          this.addStepToTrace(removed.trace, 'rolled_back', 'Откат выполнен');
        } catch (rbErr: any) {
          this.addStepToTrace(removed.trace, 'rollback_failed', rbErr?.message || 'Ошибка отката');
        }
      }
      this.pushHistory(removed.trace);
      removed.waiters.forEach(w => w.reject(cancelErr));
      this.notify(true);
      return true;
    }

    if (this.inFlight && this.inFlight.trace.txId === txId) {
      this.inFlight.cancelledByReason = reason;
      this.inFlight.uiVisible = true;
      this.addStepToTrace(this.inFlight.trace, 'cancelling', reason);
      this.inFlight.controller.abort(reason);
      this.notify(true);
      return true;
    }

    return false;
  }

  private pushHistory(trace: TransactionTrace) {
    this.history = [trace, ...this.history].slice(0, MAX_HISTORY);
  }

  private async pump(): Promise<void> {
    // Strict serial barrier: do not execute next transaction until current returns a response
    if (this.inFlight !== null) return;
    if (this.queue.length === 0) return;

    this.sortQueue();

    // Priority 5 rule: Never run lower priorities (1..4) while any Priority 5 is in queue
    const hasPriority5Queued = this.queue.some(q => q.trace.priority === 5);
    const nextIdx = hasPriority5Queued
      ? this.queue.findIndex(q => q.trace.priority === 5)
      : 0;
    if (nextIdx < 0) return;

    const [current] = this.queue.splice(nextIdx, 1);
    this.inFlight = current;
    current.trace.status = 'running';
    current.trace.startedAt = Date.now();
    this.addStepToTrace(current.trace, 'running', `Старт транзакции (Приоритет ${current.trace.priority})`);

    // Only promote silent background polls into the UI badge if they run slowly (>450ms)
    let silentPromoteTimer: any = null;
    if (!current.silent || this.queue.length > 0) {
      current.uiVisible = true;
      this.notify();
    } else {
      silentPromoteTimer = setTimeout(() => {
        if (this.inFlight === current) {
          current.uiVisible = true;
          this.notify();
        }
      }, SILENT_PROMOTE_MS);
    }

    try {
      const result = await current.execute({
        txId: current.trace.txId,
        signal: current.controller.signal,
        addStep: (stage: string, detail?: string) => {
          this.addStepToTrace(current.trace, stage, detail);
          if (current.uiVisible) {
            this.notify();
          }
        },
      });

      if (silentPromoteTimer) clearTimeout(silentPromoteTimer);

      if (current.cancelledByReason || current.controller.signal.aborted) {
        throw new Error(current.cancelledByReason || 'Транзакция отменена');
      }

      current.trace.status = 'committed';
      current.trace.finishedAt = Date.now();
      current.trace.response = result;
      this.addStepToTrace(current.trace, 'committed', 'Ответ получен, транзакция завершена');
      if (!current.silent || current.uiVisible) {
        this.pushHistory(current.trace);
      }
      const shouldNotifyAfter = current.uiVisible || this.queue.some(q => !q.silent);
      this.inFlight = null;
      if (shouldNotifyAfter) {
        this.notify();
      }
      current.waiters.forEach(w => w.resolve(result));
    } catch (err: any) {
      if (silentPromoteTimer) clearTimeout(silentPromoteTimer);
      const errorObj = err instanceof Error ? err : new Error(String(err || 'Ошибка выполнения транзакции'));
      current.trace.error = errorObj.message;
      current.trace.finishedAt = Date.now();

      if (current.cancelledByReason) {
        current.trace.status = 'cancelled';
        this.addStepToTrace(current.trace, 'cancelled', current.cancelledByReason);
      } else {
        current.trace.status = 'failed';
        this.addStepToTrace(current.trace, 'failed', errorObj.message);
      }

      if (current.rollback) {
        try {
          await current.rollback(errorObj, current.trace);
          current.trace.rolledBack = true;
          current.trace.status = 'rolled_back';
          this.addStepToTrace(current.trace, 'rolled_back', 'Откат изменений выполнен');
        } catch (rbErr: any) {
          this.addStepToTrace(current.trace, 'rollback_failed', rbErr?.message || 'Ошибка отката');
        }
      }

      this.pushHistory(current.trace);
      this.inFlight = null;
      this.notify(true);
      current.waiters.forEach(w => w.reject(errorObj));
    } finally {
      if (silentPromoteTimer) clearTimeout(silentPromoteTimer);
      // Trigger next item only after inFlight barrier is cleared
      if (this.queue.length > 0 && this.inFlight === null) {
        void this.pump();
      }
    }
  }
}

export const clientTransactionQueue = new PriorityTransactionQueue();
