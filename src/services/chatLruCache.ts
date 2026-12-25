import { ChatMessage } from '../types/arma.ts';

export interface ChatLruEvictionResult {
  kept: ChatMessage[];
  evictedIds: string[];
  keepStart: number;
  keepEnd: number;
  evictedTopCount: number;
  evictedBottomCount: number;
}

export interface ChatLruStats {
  size: number;
  capacity: number;
  totalEvicted: number;
  lastEvictedAt: number | null;
}

/**
 * O(1) Map-based Least Recently Used (LRU) cache for chat messages in RAM.
 * Preserves contiguous viewport slices during virtualized scrolling so the feed
 * never develops gaps while automatically evicting cold off-screen messages.
 */
export class ChatMessageLruCache {
  private capacity: number;
  private entries = new Map<string, { message: ChatMessage; lastAccessedAt: number; accessSeq: number }>();
  private accessSeqCounter = 0;
  private totalEvicted = 0;
  private lastEvictedAt: number | null = null;

  constructor(capacity = 200) {
    this.capacity = Math.max(50, Math.floor(capacity) || 200);
  }

  public setCapacity(nextCapacity: number): void {
    this.capacity = Math.max(50, Math.floor(nextCapacity) || 200);
  }

  public getCapacity(): number {
    return this.capacity;
  }

  public clear(): void {
    this.entries.clear();
  }

  public getStats(): ChatLruStats {
    return {
      size: this.entries.size,
      capacity: this.capacity,
      totalEvicted: this.totalEvicted,
      lastEvictedAt: this.lastEvictedAt,
    };
  }

  /**
   * Promotes a message ID to Most Recently Used (MRU) in O(1).
   */
  public touch(message: ChatMessage): void {
    if (!message || !message.id) return;
    const id = String(message.id);
    this.accessSeqCounter += 1;
    const existing = this.entries.get(id);
    if (existing) {
      this.entries.delete(id);
    }
    this.entries.set(id, {
      message,
      lastAccessedAt: Date.now(),
      accessSeq: this.accessSeqCounter,
    });
    // Strict hard cap so `entries` can never grow unbounded over 24/7 uptime
    const hardCap = Math.max(this.capacity + 100, Math.floor(this.capacity * 1.25));
    if (this.entries.size > hardCap) {
      let toDrop = this.entries.size - this.capacity;
      for (const oldKey of this.entries.keys()) {
        this.entries.delete(oldKey);
        this.totalEvicted += 1;
        toDrop -= 1;
        if (toDrop <= 0) break;
      }
      this.lastEvictedAt = Date.now();
    }
  }

  /**
   * Marks the visible viewport rows + overscan buffer as Most Recently Used.
   */
  public touchVisibleWindow(
    orderedMessages: ChatMessage[],
    startIndex: number,
    stopIndex: number,
    overscan = 24
  ): void {
    if (!Array.isArray(orderedMessages) || orderedMessages.length === 0) return;
    const safeStart = Math.max(0, Math.floor(startIndex) - overscan);
    const safeStop = Math.min(orderedMessages.length - 1, Math.ceil(stopIndex) + overscan);
    for (let i = safeStart; i <= safeStop; i++) {
      const msg = orderedMessages[i];
      if (msg && msg.id) {
        this.touch(msg);
      }
    }
  }

  /**
   * Synchronizes the LRU map with the given raw messages list and, if it exceeds
   * `limit`, evicts the Least Recently Used off-screen messages while preserving
   * a contiguous slice of size `limit` anchored to the active viewport.
   */
  public evictContiguousOutsideViewport(
    rawMessages: ChatMessage[],
    rawCenterIndex: number,
    limit: number,
    protectedRawSpan?: { minRawIdx: number; maxRawIdx: number }
  ): ChatLruEvictionResult {
    const safeLimit = Math.max(50, Math.floor(limit) || this.capacity);
    this.capacity = safeLimit;

    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      this.entries.clear();
      return {
        kept: [],
        evictedIds: [],
        keepStart: 0,
        keepEnd: 0,
        evictedTopCount: 0,
        evictedBottomCount: 0,
      };
    }

    // Ensure every item in rawMessages is tracked in LRU without overriding already-hot order
    for (let i = 0; i < rawMessages.length; i++) {
      const m = rawMessages[i];
      if (m && m.id && !this.entries.has(String(m.id))) {
        this.accessSeqCounter += 1;
        this.entries.set(String(m.id), {
          message: m,
          lastAccessedAt: Date.now(),
          accessSeq: this.accessSeqCounter,
        });
      }
    }

    if (rawMessages.length <= safeLimit) {
      return {
        kept: rawMessages,
        evictedIds: [],
        keepStart: 0,
        keepEnd: rawMessages.length,
        evictedTopCount: 0,
        evictedBottomCount: 0,
      };
    }

    const total = rawMessages.length;
    const half = Math.floor(safeLimit / 2);
    let keepStart = Math.max(0, Math.min(total - safeLimit, rawCenterIndex - half));
    let keepEnd = Math.min(total, keepStart + safeLimit);

    // Guarantee the currently visible viewport span stays inside the kept window
    if (protectedRawSpan) {
      const pMin = Math.max(0, Math.min(total - 1, protectedRawSpan.minRawIdx));
      const pMax = Math.max(pMin, Math.min(total - 1, protectedRawSpan.maxRawIdx));
      if (pMax - pMin + 1 <= safeLimit) {
        if (pMin < keepStart) {
          keepStart = pMin;
          keepEnd = Math.min(total, keepStart + safeLimit);
        } else if (pMax >= keepEnd) {
          keepEnd = Math.min(total, pMax + 1);
          keepStart = Math.max(0, keepEnd - safeLimit);
        }
      }
    }

    // Compare LRU recency at both outer edges: shift window slightly away from the colder (older-accessed) edge
    // if protected span allows, so hotter recently-viewed messages stay cached longer.
    const topEdgeMsg = keepStart > 0 ? rawMessages[keepStart - 1] : null;
    const bottomEdgeMsg = keepEnd < total ? rawMessages[keepEnd] : null;
    if (topEdgeMsg && bottomEdgeMsg) {
      const topSeq = this.entries.get(String(topEdgeMsg.id))?.accessSeq ?? 0;
      const bottomSeq = this.entries.get(String(bottomEdgeMsg.id))?.accessSeq ?? 0;
      const canShiftUp = !protectedRawSpan || protectedRawSpan.maxRawIdx < keepEnd - 1;
      const canShiftDown = !protectedRawSpan || protectedRawSpan.minRawIdx > keepStart;
      if (topSeq > bottomSeq && keepStart > 0 && canShiftUp) {
        const shift = Math.min(keepStart, Math.floor(safeLimit * 0.1));
        if (
          !protectedRawSpan ||
          protectedRawSpan.maxRawIdx < keepEnd - shift
        ) {
          keepStart -= shift;
          keepEnd -= shift;
        }
      } else if (bottomSeq > topSeq && keepEnd < total && canShiftDown) {
        const shift = Math.min(total - keepEnd, Math.floor(safeLimit * 0.1));
        if (
          !protectedRawSpan ||
          protectedRawSpan.minRawIdx >= keepStart + shift
        ) {
          keepStart += shift;
          keepEnd += shift;
        }
      }
    }

    const kept = rawMessages.slice(keepStart, keepEnd);
    const evictedIds: string[] = [];

    for (let i = 0; i < keepStart; i++) {
      const id = String(rawMessages[i]?.id || '');
      if (id) {
        evictedIds.push(id);
        this.entries.delete(id);
      }
    }
    for (let i = keepEnd; i < total; i++) {
      const id = String(rawMessages[i]?.id || '');
      if (id) {
        evictedIds.push(id);
        this.entries.delete(id);
      }
    }

    // Purge any stale orphaned IDs no longer in kept
    if (this.entries.size > kept.length * 1.25) {
      const keptSet = new Set(kept.map(m => String(m.id)));
      for (const k of this.entries.keys()) {
        if (!keptSet.has(k)) {
          this.entries.delete(k);
        }
      }
    }

    if (evictedIds.length > 0) {
      this.totalEvicted += evictedIds.length;
      this.lastEvictedAt = Date.now();
    }

    return {
      kept,
      evictedIds,
      keepStart,
      keepEnd,
      evictedTopCount: keepStart,
      evictedBottomCount: total - keepEnd,
    };
  }
}
