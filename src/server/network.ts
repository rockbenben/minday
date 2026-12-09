import { networkInterfaces } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { readExternalAgentConfig } from './ai/settings.js';

function lanPriority(ip: string): number {
  if (ip.startsWith('192.168.')) return 0;
  if (ip.startsWith('10.')) return 1;
  const parts = ip.split('.').map(Number);
  if (parts[0] === 172 && (parts[1] ?? 0) >= 16 && (parts[1] ?? 0) <= 31) return 2;
  if (parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127) return 3;
  return 4;
}

export function detectLanUrls(port: number): string[] {
  const nets = networkInterfaces();
  const ips = new Set<string>();
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.internal) continue;
      if (addr.family !== 'IPv4') continue;
      if (!addr.address || addr.address.startsWith('169.254.')) continue;
      ips.add(addr.address);
    }
  }
  const suffix = port === 80 ? '' : `:${port}`;
  return [...ips]
    .sort((a, b) => lanPriority(a) - lanPriority(b) || a.localeCompare(b))
    .map((ip) => `http://${ip}${suffix}`);
}

export function resolvePublicBaseUrl(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
  requestOrigin?: string,
): string {
  const configured = readExternalAgentConfig(db).publicUrl.trim().replace(/\/+$/, '');
  if (configured) return configured;
  const envPublic = env.PUBLIC_URL?.trim().replace(/\/+$/, '');
  if (envPublic) return envPublic;
  const origin = requestOrigin?.trim().replace(/\/+$/, '');
  if (origin) return origin;
  const port = Number.parseInt(env.PORT ?? '3000', 10) || 3000;
  return `http://127.0.0.1:${port}`;
}
