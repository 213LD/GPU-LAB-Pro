import os from 'os';
import { DriverRelation } from '../../types';

export function compareVersions(a: string, b: string): number {
  const clean = (v: string) =>
    (v || '')
      .replace(/[^\d.]/g, '')
      .split('.')
      .filter(Boolean)
      .map((n) => parseInt(n, 10));

  const pa = clean(a);
  const pb = clean(b);
  if (pa.length === 0 || pb.length === 0) return 0;

  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function getRelation(candidateVersion: string, installedVersion: string): DriverRelation {
  if (!installedVersion || installedVersion === '未知') return 'unknown';
  const cmp = compareVersions(candidateVersion, installedVersion);
  if (cmp > 0) return 'newer';
  if (cmp < 0) return 'older';
  return 'current';
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&trade;/g, '™')
    .replace(/&reg;/g, '®')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Visible text of an HTML fragment, whitespace (including zero-width spaces) collapsed. */
export function htmlToText(html: string): string {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(stripped)
    .replace(/[\s​]+/g, ' ')
    .trim();
}

/** Drop trademark marks so official product names compare as plain text. */
export function stripTrademarks(name: string): string {
  return name
    .replace(/[®™*]/g, '')
    .replace(/\((?:R|TM)\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function nameTokens(name: string, ignore: string[]): string[] {
  return stripTrademarks(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((t) => t && !ignore.includes(t));
}

/**
 * The candidate whose name tokens all appear in `name`, preferring the most specific (longest)
 * name; `bonus` (< 1) only breaks ties. Whole-token matching keeps "RTX 4070" from matching
 * "RTX 4070 Ti SUPER" and "9950X" from "9950X3D". Names without a model number never match.
 */
export function bestTokenMatch<T>(
  name: string,
  candidates: T[],
  nameOf: (candidate: T) => string,
  ignore: string[] = [],
  bonus: (candidate: T) => number = () => 0
): T | null {
  const available = new Set(nameTokens(name, ignore));
  let best: T | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const tokens = nameTokens(nameOf(candidate), ignore);
    if (tokens.length === 0 || !tokens.some((t) => /\d/.test(t))) continue;
    if (!tokens.every((t) => available.has(t))) continue;
    const score = tokens.length + bonus(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "December 11, 2026", "8/14/2026" or "2026-9-2" -> "2026-12-11"; anything else unchanged. */
export function toIsoDate(raw: string): string {
  const text = raw.trim();
  const pad = (n: number) => String(n).padStart(2, '0');
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return `${iso[1]}-${pad(+iso[2])}-${pad(+iso[3])}`;
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${pad(+us[1])}-${pad(+us[2])}`;
  const long = text.match(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/);
  if (long) {
    const month = MONTHS.indexOf(long[1].toLowerCase());
    if (month >= 0) return `${long[3]}-${pad(month + 1)}-${pad(+long[2])}`;
  }
  return text;
}

export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Processor brand string, e.g. "AMD Ryzen 9 9950X3D 16-Core Processor". */
export function getCpuName(): string {
  return (os.cpus()[0]?.model || '').trim();
}

export function isWindows11(): boolean {
  const build = parseInt(os.release().split('.')[2] || '0', 10);
  return build >= 22000;
}
