export const PAGINATION_DEFAULTS = {
  PAGE_SIZE: 50,
  MAX_PAGE_SIZE: 500,
  OFFSET_PAGE_SIZE: 20,
  MAX_OFFSET_PAGE_SIZE: 100,
} as const;

// ── Cursor helpers (time-series / history) ────────────────────────────────────

export interface CursorPayload {
  v: 2;
  ts: number;
  n: number;
  dir: 'asc';
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf-8');
    const parsed = JSON.parse(raw);
    if (
      parsed?.v === 2 &&
      Number.isInteger(parsed.ts) &&
      Number.isInteger(parsed.n) &&
      parsed.n >= 0 &&
      parsed.dir === 'asc'
    ) {
      return parsed as CursorPayload;
    }
    return null;
  } catch {
    return null;
  }
}

// ── Cursor pagination metadata ────────────────────────────────────────────────

export interface CursorPaginationMeta {
  type: 'cursor';
  limit: number;
  count: number;
  hasNextPage: boolean;
  nextCursor: string | null;
}

export function buildCursorMeta<T extends { timestamp: number }>(
  items: T[],
  limit: number,
  timestampField: keyof T = 'timestamp',
  previous: CursorPayload | null = null,
): CursorPaginationMeta {
  const hasNextPage = items.length > limit;
  const pageItems = hasNextPage ? items.slice(0, limit) : items;
  const lastItem = pageItems[pageItems.length - 1];
  let nextCursor: string | null = null;
  if (hasNextPage && lastItem) {
    const ts = lastItem[timestampField] as number;
    const n = pageItems.filter((item) => item[timestampField] === ts).length;
    const prior = previous && previous.ts === ts ? previous.n : 0;
    nextCursor = encodeCursor({ v: 2, ts, n: n + prior, dir: 'asc' });
  }

  return { type: 'cursor', limit, count: pageItems.length, hasNextPage, nextCursor };
}

// ── Offset pagination helpers ─────────────────────────────────────────────────

export interface OffsetPaginationMeta {
  type: 'offset';
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
}

export function applyOffsetPagination<T>(
  items: T[],
  page: number,
  limit: number,
): { items: T[]; meta: OffsetPaginationMeta } {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  // Clamp to [1, totalPages]: page 0 (or negative) must behave like page 1 and
  // a page beyond the last page resolves to the final page.
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * limit;
  const paged = items.slice(start, start + limit);

  return {
    items: paged,
    meta: {
      type: 'offset',
      page: safePage,
      limit,
      total,
      totalPages,
      hasNextPage: totalPages > 0 && safePage < totalPages,
      hasPrevPage: totalPages > 0 && safePage > 1,
    },
  };
}

export interface KeysetPaginationMeta {
  type: 'cursor';
  limit: number;
  count: number;
  hasNextPage: boolean;
  nextCursor: string | null;
}

export function encodeKeyCursor(key: string): string {
  return Buffer.from(JSON.stringify({ k: key })).toString('base64url');
}

export function decodeKeyCursor(cursor: string): string | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    return typeof parsed?.k === 'string' ? parsed.k : null;
  } catch {
    return null;
  }
}

export function applyKeysetPagination<T>(
  items: T[],
  keyOf: (item: T) => string,
  limit: number,
  cursor?: string,
): { items: T[]; meta: KeysetPaginationMeta } | null {
  const after = cursor ? decodeKeyCursor(cursor) : null;
  if (cursor && after === null) return null;
  const sorted = [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  const remaining = after === null ? sorted : sorted.filter((i) => keyOf(i) > after);
  const page = remaining.slice(0, limit);
  const hasNextPage = remaining.length > limit;
  const last = page[page.length - 1];
  return {
    items: page,
    meta: {
      type: 'cursor',
      limit,
      count: page.length,
      hasNextPage,
      nextCursor: hasNextPage && last ? encodeKeyCursor(keyOf(last)) : null,
    },
  };
}
