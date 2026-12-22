import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';

function digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

/**
 * Requires `Authorization: Bearer <METRICS_AUTH_TOKEN>`. Without a configured
 * token the endpoint is refused in production and open elsewhere.
 */
export function metricsAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.METRICS_AUTH_TOKEN;
  if (!expected) {
    if (process.env.NODE_ENV !== 'production') return next();
    res.status(403).json({
      success: false,
      error: { code: 'METRICS_AUTH_NOT_CONFIGURED', message: 'Metrics access is not configured' },
    });
    return;
  }

  const header = req.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  if (!crypto.timingSafeEqual(digest(presented), digest(expected))) {
    res.set('WWW-Authenticate', 'Bearer');
    res.status(401).json({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'A valid metrics token is required' },
    });
    return;
  }
  next();
}
