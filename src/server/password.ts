import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function sha256Buffer(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !password) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  try {
    const derived = scryptSync(password, salt, 64);
    const expected = Buffer.from(hashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateUsername(username: string): string | null {
  if (!username) return '用户名不能为空';
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(username)) {
    return '用户名需为 2–32 位字母或数字开头，仅含小写字母、数字、点、下划线或连字符';
  }
  return null;
}

export function validatePassword(password: string): string | null {
  if (!password || password.length < 6) return '密码至少 6 位';
  if (password.length > 128) return '密码不能超过 128 位';
  return null;
}
