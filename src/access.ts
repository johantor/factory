import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';

const COOKIE = 'factory-key';
const YEAR = 365 * 24 * 60 * 60;

/** Reads the site's access key, and makes one on the first start. Deleting the file logs everyone out. */
export function loadAccessKey(file: string): string {
  if (!existsSync(file)) writeFileSync(file, `${randomBytes(12).toString('hex')}\n`, { mode: 0o600 });
  const key = readFileSync(file, 'utf8').trim();
  if (key.length < 16) throw new Error(`${file} holds no usable key; delete it to get a new one`);
  return key;
}

export function hasAccess(request: IncomingMessage, key: string): boolean {
  const cookies = (request.headers.cookie ?? '').split(/;\s*/);
  return cookies.some((cookie) => cookie.startsWith(`${COOKIE}=`) && isKey(cookie.slice(COOKIE.length + 1), key));
}

export function isKey(given: string, key: string): boolean {
  const [a, b] = [Buffer.from(given.trim()), Buffer.from(key)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** SameSite=Strict: a page on another site cannot make the browser send this cookie. */
export function accessCookie(key: string): string {
  return `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${YEAR}`;
}

/** Browsers name the page behind every change; only the site's own pages may make one. */
export function isSameOrigin(request: IncomingMessage): boolean {
  return request.headers.origin === `http://${request.headers.host}`;
}
