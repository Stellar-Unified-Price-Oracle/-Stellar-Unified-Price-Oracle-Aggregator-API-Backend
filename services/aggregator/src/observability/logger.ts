import winston from 'winston';
import { getCorrelation } from '../infrastructure/correlation';

const correlationFormat = winston.format((info) => {
  const ctx = getCorrelation();
  if (ctx) {
    info.requestId = ctx.requestId;
    info.traceId = ctx.traceId;
  }
  return info;
});

const SENSITIVE_KEYS = new Set(['api_key', 'apikey', 'token', 'key', 'authorization', 'secret', 'password']);
export function redactForLog(key: string, value: unknown): unknown {
  if (SENSITIVE_KEYS.has(key.toLowerCase())) return '[REDACTED]';
  if (typeof value === 'string') {
    return value.replace(/([?&](?:api_key|apikey|token|key|secret|password)=)[^&#\s]*/gi, '$1[REDACTED]');
  }
  return value;
}

function safeStringify(obj: unknown): string {
  const seen = new WeakSet();
  return JSON.stringify(obj, (key, value) => {
    value = redactForLog(key, value);
    if (value instanceof Error) {
      return { message: value.message, stack: value.stack?.split('\n').slice(0, 3).join(' ') };
    }
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  });
}

const transports: winston.transport[] = [
  new winston.transports.Console({
    format: winston.format.combine(
      winston.format.colorize(),
      winston.format.printf(({ timestamp, level, message, stack, ...rest }) => {
        const extra = Object.keys(rest).length ? safeStringify(rest) : '';
        const stackTrace = stack ? `\n${stack}` : '';
        return `${timestamp} [${level}]: ${message} ${extra}${stackTrace}`;
      }),
    ),
  }),
];

// File transports are async streams; skip them under test so vitest workers
// tear down cleanly and tests don't pollute logs/.
if (process.env.NODE_ENV !== 'test') {
  transports.push(
    new winston.transports.File({ filename: 'logs/error.log', level: 'error' }),
    new winston.transports.File({ filename: 'logs/combined.log' }),
  );
}

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    correlationFormat(),
    winston.format.timestamp(),
    winston.format.json({ replacer: (key, value) => {
      value = redactForLog(key, value);
      if (value instanceof Error) {
        return { message: value.message, stack: value.stack?.split('\n').slice(0, 3).join(' ') };
      }
      return value;
    }}),
  ),
  defaultMeta: { service: 'stellar-price-oracle' },
  transports,
});
