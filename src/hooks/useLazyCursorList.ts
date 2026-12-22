import { useCallback, useRef, useState } from 'react';

export interface CursorPageResult<T> {
  success: boolean;
  items: T[];
  totalCount: number;
  hasMore: boolean;
  nextCursorTs?: string | number | null;
  nextCursorId?: string | null;
  error?: string;
}

export interface LazyCursorFetchParams {
  cursorTs?: string | number | null;
  cursorId?: string | null;
  offset?: number;
  limit: number;
}

export interface UseLazyCursorListOptions<T> {
  pageSize?: number;
  maxRamItems?: number;
  getId: (item: T) => string;
  fetcher: (params: LazyCursorFetchParams) => Promise<CursorPageResult<T>>;
}

/**
 * Reusable keyset-cursor pagination hook with bounded client RAM cap.
 * Keeps admin PC memory flat while allowing deep pagination through MariaDB tables.
 */
export function useLazyCursorList<T>(options: UseLazyCursorListOptions<T>) {
  const { pageSize = 100, maxRamItems = 2000, getId, fetcher } = options;
  const [items, setItems] = useState<T[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const cursorRef = useRef<{ ts: string | number | null; id: string | null }>({ ts: null, id: null });
  const inFlightRef = useRef<boolean>(false);

  const loadPage = useCallback(
    async (opts: { append?: boolean } = {}) => {
      if (inFlightRef.current) return null;
      inFlightRef.current = true;
      setLoading(true);
      setError(null);
      try {
        const append = Boolean(opts.append);
        const res = await fetcher({
          limit: pageSize,
          offset: append ? items.length : 0,
          cursorTs: append ? cursorRef.current.ts : null,
          cursorId: append ? cursorRef.current.id : null,
        });
        if (res.success) {
          cursorRef.current = {
            ts: res.nextCursorTs ?? null,
            id: res.nextCursorId ?? null,
          };
          setTotalCount(res.totalCount);
          setHasMore(res.hasMore);
          setItems((prev) => {
            if (!append) return res.items.slice(0, maxRamItems);
            const seen = new Set(prev.map(getId));
            const merged = [...prev, ...res.items.filter((i) => !seen.has(getId(i)))];
            return merged.length > maxRamItems ? merged.slice(merged.length - maxRamItems) : merged;
          });
        } else {
          setError(res.error || 'Ошибка загрузки данных');
        }
        return res;
      } catch (err: any) {
        setError(err?.message || 'Ошибка сетевого запроса');
        return null;
      } finally {
        inFlightRef.current = false;
        setLoading(false);
      }
    },
    [fetcher, getId, items.length, maxRamItems, pageSize]
  );

  const reset = useCallback(() => {
    cursorRef.current = { ts: null, id: null };
    setItems([]);
    setTotalCount(0);
    setHasMore(false);
    setError(null);
  }, []);

  return {
    items,
    setItems,
    totalCount,
    hasMore,
    loading,
    error,
    loadFirstPage: () => loadPage({ append: false }),
    loadNextPage: () => loadPage({ append: true }),
    reset,
  };
}
