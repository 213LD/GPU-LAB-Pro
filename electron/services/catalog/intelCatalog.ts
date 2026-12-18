import { URL } from 'url';
import { DriverCatalogResult, DriverItem } from '../../types';
import {
  compareVersions,
  decodeHtmlEntities,
  getCpuName,
  getRelation,
  htmlToText,
  mapWithConcurrency,
  stripTrademarks,
  toIsoDate,
} from './common';
import { fetchOfficialPageCached } from './http';

// Everything below is read from intel.com at runtime: the official "List of Drivers for Intel
// Graphics" article says which driver package serves which products, each package page lists its
// latest release and previous versions, and each version's own page holds its installer link.
// intel.com sits behind Akamai bot protection, so these pages are fetched via Electron's net module.
const INTEL_SITE = 'https://www.intel.com';
export const INTEL_DRIVER_INDEX_URL = `${INTEL_SITE}/content/www/us/en/support/articles/000090440.html`;
const INTEL_DOWNLOAD_REFERER = 'https://www.intel.com/';
const INTEL_SERIES_ID = 'intel-packages';

const INDEX_TTL_MS = 12 * 60 * 60 * 1000;
const PAGE_TTL_MS = 30 * 60 * 1000;
// A released version's page never changes, so it can be cached for the whole session.
const RELEASE_TTL_MS = 24 * 60 * 60 * 1000;

export interface IntelPackage {
  /** "<downloadId>/<slug>", e.g. "785597/intel-arc-iris-xe-graphics-windows". */
  id: string;
  downloadId: string;
  title: string;
  supported: string;
  pageUrl: string;
}

export interface IntelRelease {
  version: string;
  whql: boolean;
  releaseDate: string;
  downloadUrl?: string;
  fileSize?: string;
  releaseNotesUrl?: string;
  pageUrl: string;
}

const tableCells = (rowHtml: string) =>
  Array.from(rowHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi), (c) => htmlToText(c[1]));

/** Parse the Windows 10/11 table of the official "List of Drivers for Intel Graphics" article. */
export function parseIntelDriverIndex(html: string): IntelPackage[] {
  const table = (html.match(/<table[\s\S]*?<\/table>/gi) || []).find((t) => /Supported Intel/i.test(htmlToText(t)));
  if (!table) {
    throw new Error('Intel 官网驱动对照表结构已变化（未找到 Supported Intel Products 表格）');
  }
  const packages: IntelPackage[] = [];
  for (const row of table.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const cells = tableCells(row);
    const link = row.match(/href="([^"]*\/download\/(\d+)\/([a-z0-9-]+)\.html[^"]*)"/i);
    if (!link || cells.length < 3 || packages.some((p) => p.downloadId === link[2])) continue;
    packages.push({
      id: `${link[2]}/${link[3]}`,
      downloadId: link[2],
      title: stripTrademarks(cells[0].replace(/\(latest\)/i, '')).replace(/\s*-\s*Windows\s*$/i, ''),
      supported: stripTrademarks(cells[2]),
      pageUrl: `${INTEL_SITE}/content/www/us/en/download/${link[2]}/${link[3]}.html`,
    });
  }
  if (packages.length === 0) {
    throw new Error('Intel 官网驱动对照表为空');
  }
  return packages;
}

/** Core generation from a processor brand string, or null when it does not follow Intel's Core naming. */
export function intelCoreGeneration(cpuName: string): number | null {
  const explicit = cpuName.match(/\b(\d{1,2})(?:st|nd|rd|th) Gen\b/i);
  if (explicit) return parseInt(explicit[1], 10);
  const model = cpuName.match(/\bi[3579]-(\d{4,5})/i);
  if (!model) return null;
  const digits = model[1];
  // i7-10700K / i7-1065G7 are 10th gen; i7-9700K is 9th gen.
  if (digits.length === 5 || digits.startsWith('10')) return parseInt(digits.slice(0, 2), 10);
  return parseInt(digits[0], 10);
}

/** Choose the package whose official "Supported Intel Products" text covers this GPU / CPU. */
export function selectIntelPackage(gpuName: string, cpuName: string, packages: IntelPackage[]): IntelPackage | null {
  const gpu = stripTrademarks(gpuName);
  const cpu = stripTrademarks(cpuName);
  const consumer = packages.filter((p) => !/\bPro\b/i.test(p.title));
  const supporting = (pattern: RegExp, pool = consumer) => pool.find((p) => pattern.test(p.supported)) || null;

  if (/\bArc\b.*\bPro\b/i.test(gpu)) {
    return supporting(/Arc Pro Graphics family/i, packages);
  }
  if (/\bArc\b/i.test(gpu) || /Core Ultra/i.test(cpu)) {
    return supporting(/Arc Graphics family|Core Ultra processor family/i);
  }
  if (/Iris Xe MAX/i.test(gpu)) {
    return supporting(/Iris Xe Dedicated Graphics family/i);
  }
  const gen = intelCoreGeneration(cpu);
  if (gen) {
    return supporting(new RegExp(`\\b${gen}(?:st|nd|rd|th) Gen Intel Core processor family`, 'i'));
  }
  return null;
}

/** The release a package or version page describes, plus its "Previous Versions" table. */
export function parseIntelReleasePage(
  html: string,
  pageUrl: string
): { release: IntelRelease | null; previous: { version: string; whql: boolean; releaseDate: string; pageUrl: string }[] } {
  const text = htmlToText(html);
  const head = text.match(/Version (\d+\.\d+\.\d+\.\d+)( WHQL Certified)? ([A-Z][a-z]+ \d{1,2}, \d{4})/);
  const exe = html.match(/href="(https:\/\/downloadmirror\.intel\.com\/\d+\/[^"]+\.exe)"/i);
  const size = html.match(/meta-type">\s*EXE\s*<\/span>\s*([\d.]+\s*[KMG]B)/i);
  const notes = html.match(/href="(https:\/\/downloadmirror\.intel\.com\/\d+\/[^"]*Release_?Notes[^"]*\.pdf)"/i);

  const release: IntelRelease | null = head
    ? {
        version: head[1],
        whql: Boolean(head[2]),
        releaseDate: toIsoDate(head[3]),
        downloadUrl: exe ? decodeHtmlEntities(exe[1]) : undefined,
        fileSize: size ? size[1].replace(/\s+/g, ' ') : undefined,
        releaseNotesUrl: notes ? decodeHtmlEntities(notes[1]) : undefined,
        pageUrl,
      }
    : null;

  const previous: { version: string; whql: boolean; releaseDate: string; pageUrl: string }[] = [];
  const marker = html.indexOf('Previous Versions');
  const tableStart = marker >= 0 ? html.indexOf('<table', marker) : -1;
  if (tableStart >= 0) {
    const table = html.slice(tableStart, html.indexOf('</table>', tableStart));
    for (const row of table.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
      const cells = tableCells(row);
      const version = (cells[0] || '').match(/\d+\.\d+\.\d+\.\d+/);
      const link = row.match(/href="([^"]*\/download\/\d+\/\d+\/[^"]+\.html)"/i);
      if (!version || !link) continue;
      previous.push({
        version: version[0],
        whql: /WHQL/i.test(cells[0]),
        releaseDate: toIsoDate(cells[1] || ''),
        pageUrl: new URL(decodeHtmlEntities(link[1]), INTEL_SITE).toString(),
      });
    }
  }
  return { release, previous };
}

/** Installed Intel versions are reported as "101.9261"; catalog versions as "32.0.101.9261". */
const intelBuild = (version: string) => version.split('.').slice(-2).join('.');

export async function getIntelCatalog(params: {
  gpuName: string;
  installedFriendlyVersion: string;
  productId?: string;
  cpuName?: string;
}): Promise<DriverCatalogResult> {
  const { gpuName, installedFriendlyVersion } = params;
  const packages = parseIntelDriverIndex(await fetchOfficialPageCached(INTEL_DRIVER_INDEX_URL, INDEX_TTL_MS));
  const pkg =
    (params.productId && packages.find((p) => p.id === params.productId)) ||
    selectIntelPackage(gpuName, params.cpuName ?? getCpuName(), packages);

  const base = {
    vendor: 'intel' as const,
    installedFriendlyVersion,
    seriesList: [{ id: INTEL_SERIES_ID, name: 'Intel 官方显卡驱动包' }],
    productList: packages.map((p) => ({ id: p.id, parentId: INTEL_SERIES_ID, name: p.title })),
    matchedSeriesId: INTEL_SERIES_ID,
    source: 'official-site' as const,
  };

  if (!pkg) {
    return {
      ...base,
      matchedModelName: gpuName,
      drivers: [],
      officialPageUrl: INTEL_DRIVER_INDEX_URL,
      warning: `未能根据「${gpuName}」和处理器型号判断适用的 Intel 驱动包，请通过「手动切换查询型号」选择。`,
    };
  }

  const packagePage = parseIntelReleasePage(await fetchOfficialPageCached(pkg.pageUrl, PAGE_TTL_MS), pkg.pageUrl);
  const releases: IntelRelease[] = packagePage.release ? [packagePage.release] : [];

  // The installer link of an older version is only published on that version's own page.
  let failedReleases = 0;
  const older = await mapWithConcurrency(packagePage.previous, 3, async (row) => {
    try {
      const page = parseIntelReleasePage(await fetchOfficialPageCached(row.pageUrl, RELEASE_TTL_MS), row.pageUrl);
      return page.release && page.release.downloadUrl ? page.release : null;
    } catch {
      failedReleases += 1;
      return null;
    }
  });
  releases.push(...older.filter((r): r is IntelRelease => r !== null));

  const seen = new Set<string>();
  const drivers: DriverItem[] = releases
    .filter((r) => r.downloadUrl && (seen.has(r.version) ? false : (seen.add(r.version), true)))
    .sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || compareVersions(b.version, a.version))
    .map((r) => ({
      id: `intel-${r.version}`,
      vendor: 'intel',
      version: r.version,
      name: `${pkg.title} ${r.version}`,
      channel: pkg.title.replace(/^Intel\s+/i, ''),
      isWhql: r.whql,
      releaseDate: r.releaseDate,
      fileSize: r.fileSize || '未知',
      downloadUrl: r.downloadUrl!,
      referer: INTEL_DOWNLOAD_REFERER,
      releaseNotesUrl: r.releaseNotesUrl || r.pageUrl,
      relation: getRelation(intelBuild(r.version), installedFriendlyVersion),
    }));

  const warnings: string[] = [];
  if (failedReleases > 0) {
    warnings.push(`${failedReleases} 个历史版本的 Intel 官网页面获取失败，列表可能不完整。`);
  }
  if (drivers.length === 0) {
    warnings.push(`Intel 官网「${pkg.title}」页面未提供可下载的安装包。`);
  }

  return {
    ...base,
    matchedModelName: pkg.title,
    matchedProductId: pkg.id,
    drivers,
    officialPageUrl: pkg.pageUrl,
    warning: warnings.length > 0 ? warnings.join(' ') : undefined,
  };
}
