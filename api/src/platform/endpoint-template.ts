import type { Request } from 'express';

interface RouterLayer {
  regexp: RegExp & { fast_slash?: boolean };
  keys: unknown[];
  handle: { stack?: RouterLayer[] };
  route?: { path: unknown; methods: Record<string, boolean> };
}

const UNMATCHED = 'unmatched';

/**
 * Resolves a path to its Express route template (`/api/v1/prices/:asset`)
 * before routing has happened, by walking the registered router stack. Results
 * come only from registered routes and static mount paths, never from
 * caller-controlled segments, so the set of possible values is bounded.
 */
function findTemplate(
  stack: RouterLayer[],
  path: string,
  method: string,
  prefix: string,
  mounts: string[],
): string | null {
  for (const layer of stack) {
    if (layer.route) {
      const { methods } = layer.route;
      const handles = methods._all || methods[method] || (method === 'head' && methods.get);
      if (handles && layer.regexp.test(path)) return `${prefix}${String(layer.route.path)}`;
      continue;
    }

    let mount = '';
    let rest = path;
    if (!layer.regexp.fast_slash) {
      const match = layer.regexp.exec(path);
      if (!match) continue;
      mount = layer.keys.length > 0 ? '/:mount' : match[0].toLowerCase().replace(/\/$/, '');
      rest = path.slice(match[0].length);
      if (!rest.startsWith('/')) rest = `/${rest}`;
    }

    if (layer.handle.stack) {
      const found = findTemplate(layer.handle.stack, rest, method, prefix + mount, mounts);
      if (found) return found;
    } else if (mount) {
      mounts.push(`${prefix}${mount}/*`);
    }
  }
  return null;
}

export function endpointTemplate(req: Request): string {
  if (req.route?.path) return `${req.method}:${String(req.route.path)}`;

  const router = (req.app as unknown as { _router?: { stack: RouterLayer[] } } | undefined)?._router;
  const mounts: string[] = [];
  const template = router
    ? findTemplate(router.stack, req.path, req.method.toLowerCase(), '', mounts)
    : null;
  return `${req.method}:${template ?? mounts[0] ?? UNMATCHED}`;
}
