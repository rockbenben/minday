import { networkInterfaces } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type { Context } from 'hono';
import { readExternalAgentConfig } from './ai/settings.js';
import { DEFAULT_USER_ID } from './db.js';

function lanPriority(ip: string): number {
  if (ip.startsWith('192.168.')) return 0;
  if (ip.startsWith('10.')) return 1;
  const parts = ip.split('.').map(Number);
  if (parts[0] === 172 && (parts[1] ?? 0) >= 16 && (parts[1] ?? 0) <= 31) return 2;
  if (parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127) return 3;
  return 4;
}

export function isDockerBridgeIp(ip: string): boolean {
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(ip.trim());
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 16 && second <= 31;
}

export function detectLanUrls(
  port: number,
  opts: { inDocker?: boolean; ips?: string[] } = {},
): string[] {
  const ips = new Set<string>();
  if (opts.ips) {
    for (const ip of opts.ips) {
      if (!ip || ip.startsWith('169.254.') || ip.startsWith('127.')) continue;
      if (opts.inDocker && isDockerBridgeIp(ip)) continue;
      ips.add(ip);
    }
  } else {
    const nets = networkInterfaces();
    for (const list of Object.values(nets)) {
      if (!list) continue;
      for (const addr of list) {
        if (addr.internal) continue;
        if (addr.family !== 'IPv4') continue;
        if (!addr.address || addr.address.startsWith('169.254.')) continue;
        if (opts.inDocker && isDockerBridgeIp(addr.address)) continue;
        ips.add(addr.address);
      }
    }
  }
  const suffix = port === 80 ? '' : `:${port}`;
  return [...ips]
    .sort((a, b) => lanPriority(a) - lanPriority(b) || a.localeCompare(b))
    .map((ip) => `http://${ip}${suffix}`);
}

export function resolveRequestOrigin(
  c: Context,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  let protocol = 'http:';
  let host = '';
  try {
    const parsed = new URL(c.req.url);
    protocol = parsed.protocol;
    host = parsed.host;
  } catch {
    return undefined;
  }

  if (env.TRUST_PROXY !== '0') {
    const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedProto === 'http' || forwardedProto === 'https') {
      protocol = `${forwardedProto}:`;
    }
    const forwardedHost = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
    if (forwardedHost && !/[\s/\\]/.test(forwardedHost)) {
      host = forwardedHost;
    }
  }

  return host ? `${protocol}//${host}` : undefined;
}

export function resolvePublicBaseUrl(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
  requestOrigin?: string,
  userId: number = DEFAULT_USER_ID,
): string {
  const configured = readExternalAgentConfig(db, userId).publicUrl.trim().replace(/\/+$/, '');
  if (configured) return configured;
  const envPublic = env.PUBLIC_URL?.trim().replace(/\/+$/, '');
  if (envPublic) return envPublic;
  const origin = requestOrigin?.trim().replace(/\/+$/, '');
  if (origin) return origin;
  const port = Number.parseInt(env.PORT ?? '3000', 10) || 3000;
  return `http://127.0.0.1:${port}`;
}
