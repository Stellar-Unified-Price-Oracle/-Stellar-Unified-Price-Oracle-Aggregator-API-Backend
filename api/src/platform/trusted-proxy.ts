import type { IncomingMessage } from 'http';
import { BlockList, isIP } from 'net';
import { logger } from '../observability/logger';

/**
 * Trust model for forwarded and edge-injected headers (issue #594).
 *
 * Headers such as `X-Forwarded-For`, `x-geo-region` or `cf-ipcountry` arrive
 * with the request either from the client (fully attacker-controlled) or from
 * a proxy that stripped and rewrote them. They are only honoured when the TCP
 * peer itself is listed in `TRUSTED_PROXY_IPS`; otherwise the connection is
 * treated as direct and the headers are ignored.
 *
 * The setting is read from the environment on every call so operators and
 * tests can change it without rebuilding the process image.
 */

let compiled: { raw: string; list: BlockList } | null = null;

function normalizeIp(ip: string): string {
  return ip.trim().replace(/^::ffff:(?=\d+\.)/i, '');
}

function addProxyEntry(list: BlockList, entry: string): boolean {
  const [rawAddress, bits, ...rest] = entry.split('/');
  const address = normalizeIp(rawAddress);
  const version = isIP(address);
  if (!version || rest.length > 0) return false;

  const family = version === 6 ? 'ipv6' : 'ipv4';
  if (bits === undefined) {
    list.addAddress(address, family);
    return true;
  }
  if (!/^\d+$/.test(bits) || Number(bits) > (version === 6 ? 128 : 32)) return false;
  list.addSubnet(address, Number(bits), family);
  return true;
}

function trustedProxies(): BlockList {
  const raw = process.env.TRUSTED_PROXY_IPS || '';
  if (compiled?.raw === raw) return compiled.list;

  const list = new BlockList();
  for (const entry of raw.split(',').map((value) => value.trim()).filter(Boolean)) {
    if (!addProxyEntry(list, entry)) {
      logger.warn(`Ignoring invalid TRUSTED_PROXY_IPS entry: ${entry}`);
    }
  }
  compiled = { raw, list };
  return list;
}

/** Whether an address is one of the configured proxies (IPv4 or IPv6). */
export function isTrustedProxyAddress(ip: string): boolean {
  const address = normalizeIp(ip);
  const version = isIP(address);
  if (!version) return false;
  return trustedProxies().check(address, version === 6 ? 'ipv6' : 'ipv4');
}

/** Extracts the IP from a forwarded hop, tolerating `1.2.3.4:80` and `[::1]:80`. */
function parseHop(hop: string): string | null {
  const value = hop.trim();
  const withPort = value.match(/^\[([^\]]+)\](?::\d+)?$/) ?? value.match(/^([\d.]+):\d+$/);
  const address = normalizeIp(withPort ? withPort[1] : value);
  return isIP(address) ? address : null;
}

export function peerAddress(req: IncomingMessage): string {
  return normalizeIp(req.socket?.remoteAddress || '');
}

export function isTrustedProxy(req: IncomingMessage): boolean {
  return isTrustedProxyAddress(peerAddress(req));
}

/**
 * Real client address. Proxies append the peer they saw, so only the right end
 * of `X-Forwarded-For` is trustworthy: walk from the right past our own
 * proxies and return the first other address. A malformed hop ends the walk,
 * because nothing to its left can be vouched for.
 */
export function clientIp(req: IncomingMessage): string {
  let client = peerAddress(req);
  if (!isTrustedProxyAddress(client)) return client || 'unknown';

  const header = req.headers['x-forwarded-for'];
  const hops = (Array.isArray(header) ? header.join(',') : header || '').split(',');
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = parseHop(hops[i]);
    if (!hop) break;
    client = hop;
    if (!isTrustedProxyAddress(hop)) break;
  }
  return client;
}

/** Edge-injected header value, or `undefined` when the peer is not a trusted proxy. */
export function trustedHeader(req: IncomingMessage, name: string): string | undefined {
  if (!isTrustedProxy(req)) return undefined;
  const value = req.headers[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
