import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { PAGINATION_DEFAULTS } from './pagination';

const normalizeAsset = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  return value.trim().toUpperCase();
};

/** 1-12 character symbol or 56-character Soroban contract ID; no other characters. */
export function isValidAsset(value: string): boolean {
  return /^(?:[A-Z0-9]{1,12}|C[A-Z0-9]{55})$/.test(value);
}

export const assetValidator = z.preprocess(
  normalizeAsset,
  z.string().trim().min(1).refine(
    isValidAsset,
    { message: 'Invalid asset: must be a 1-12 character uppercase symbol (e.g. XLM, USDC) or a 56-character Soroban contract ID starting with C' },
  ),
);

export const AssetQuerySchema = z.object({
  asset: assetValidator.optional(),
});

const ensureValidTimeRange = (data: { from?: number; to?: number }, ctx: z.RefinementCtx) => {
  if (data.from !== undefined && data.to !== undefined && data.from > data.to) {
    ctx.addIssue({
      code: 'custom',
      path: ['to'],
      message: 'to must be greater than or equal to from',
    });
  }
};

export const HistoryQuerySchema = z.object({
  asset: assetValidator,
  from: z.coerce.number().int().positive().optional().describe('Unix timestamp (seconds) for range start'),
  to: z.coerce.number().int().positive().optional().describe('Unix timestamp (seconds) for range end'),
  limit: z.coerce.number().int().min(1, 'limit must be at least 1').max(1000, 'limit cannot exceed 1000').default(100),
}).superRefine(ensureValidTimeRange);

// Cursor-based pagination (history / time-series endpoints)
export const CursorHistoryQuerySchema = z.object({
  asset: assetValidator,
  cursor: z.string().optional().describe('Opaque base64url cursor from a previous response nextCursor'),
  limit: z.coerce
    .number()
    .int()
    .min(1, 'limit must be at least 1')
    .max(PAGINATION_DEFAULTS.MAX_PAGE_SIZE, `limit cannot exceed ${PAGINATION_DEFAULTS.MAX_PAGE_SIZE}`)
    .default(PAGINATION_DEFAULTS.PAGE_SIZE),
  from: z.coerce.number().int().positive().optional().describe('Unix timestamp lower bound (ignored when cursor is provided)'),
  to: z.coerce.number().int().positive().optional().describe('Unix timestamp upper bound'),
  source: z.string().min(1).max(64).optional().describe('Per-source history instead of the aggregate series'),
}).superRefine(ensureValidTimeRange);

// Offset-based pagination (sources, prices list)
export const OffsetQuerySchema = z.object({
  page: z.coerce
    .number()
    .int()
    .min(1, 'page must be at least 1')
    .default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1, 'limit must be at least 1')
    .max(PAGINATION_DEFAULTS.MAX_OFFSET_PAGE_SIZE, `limit cannot exceed ${PAGINATION_DEFAULTS.MAX_OFFSET_PAGE_SIZE}`)
    .default(PAGINATION_DEFAULTS.OFFSET_PAGE_SIZE),
});

export const HealthResponseSchema = z.object({
  service: z.string(),
  status: z.enum(['healthy', 'degraded', 'unhealthy']),
  uptime: z.number(),
  timestamp: z.number(),
});

export interface ValidationError {
  field: string;
  message: string;
  received?: unknown;
}

function receivedType(issue: { input?: unknown; message: string }): string {
  if ('input' in issue) {
    const input = issue.input;
    if (input === null) return 'null';
    if (Array.isArray(input)) return 'array';
    if (typeof input === 'number' && Number.isNaN(input)) return 'nan';
    return typeof input;
  }
  return /received (\w+)/.exec(issue.message)?.[1] ?? 'unknown';
}

export function formatZodErrors(error: ZodError): ValidationError[] {
  return error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : 'body';
    let message = issue.message;

    if (issue.code === 'invalid_type') {
      message = `'${field}' must be ${issue.expected}, received ${receivedType(issue)}`;
    } else if (issue.code === 'too_small') {
      const kind = issue.origin === 'string' ? 'characters' : '';
      message = `'${field}' is too small: minimum is ${issue.minimum} ${kind}`.trim();
    } else if (issue.code === 'too_big') {
      const kind = issue.origin === 'string' ? 'characters' : '';
      message = `'${field}' is too large: maximum is ${issue.maximum} ${kind}`.trim();
    } else if (issue.code === 'invalid_value') {
      message = `'${field}' must be one of: ${issue.values.join(', ')}`;
    } else if (issue.code === 'invalid_format') {
      message = `'${field}' has invalid format: ${issue.message}`;
    }

    return { field, message };
  });
}

export function formatValidationResponse(error: ZodError) {
  const errors = formatZodErrors(error);
  return {
    success: false,
    error: {
      code: 'VALIDATION_ERROR',
      message: `Validation failed: ${errors.map((e) => e.message).join('; ')}`,
      fields: errors,
    },
  };
}

/**
 * `router.param('asset', ...)` handler: rejects an invalid asset with a 400
 * before any route runs and hands routes the normalized symbol.
 */
export function assetParam(envelope: (error: ZodError) => unknown) {
  return (req: Request, res: Response, next: NextFunction, value: string): void => {
    const parsed = z.object({ asset: assetValidator }).safeParse({ asset: value });
    if (!parsed.success) {
      res.status(400).json(envelope(parsed.error));
      return;
    }
    req.params.asset = parsed.data.asset;
    next();
  };
}
