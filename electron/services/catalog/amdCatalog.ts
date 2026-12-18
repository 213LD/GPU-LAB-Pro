import { URL } from 'url';
import { DriverCatalogResult, DriverItem, DriverSeriesOption } from '../../types';
import {
  bestTokenMatch,
  compareVersions,
  decodeHtmlEntities,
  getCpuName,
  getRelation,
  htmlToText,
  isWindows11,
  stripTrademarks,
} from './common';
import { fetchOfficialPageCached } from './http';

// Everything below is read from amd.com at runtime: the product tree from the driver landing page,
// then the product's "drivers" page (latest release) and "previous-drivers" page (history).
const AMD_SITE = 'https://www.amd.com';
export const AMD_OFFICIAL_PAGE = `${AMD_SITE}/en/support/download/drivers.html`;
const AMD_DRIVERS_PREFIX = `${AMD_SITE}/en/support/downloads/drivers.html/`;
const AMD_PREVIOUS_PREFIX = `${AMD_SITE}/en/support/downloads/previous-drivers.html/`;
const AMD_DOWNLOAD_REFERER = 'https://www.amd.com/';

const TREE_TTL_MS = 12 * 60 * 60 * 1000;
const PAGE_TTL_MS = 30 * 60 * 1000;

// Product types on amd.com whose pages carry Windows graphics drivers.
const PRODUCT_KINDS: Record<string, 'graphics' | 'processors'> = {
  Graphics: 'graphics',
  Processors: 'processors',
};

export interface AmdProduct {
  /** Path below drivers.html/, e.g. "graphics/radeon-rx/radeon-rx-7000-series/amd-radeon-rx-7800-xt". */
  id: string;
  name: string;
  seriesId: string;
  kind: 'graphics' | 'processors';
}

export interface AmdProductTree {
  series: DriverSeriesOption[];
  products: AmdProduct[];
}

export interface AmdDriverRow {
  section: string;
  title: string;
  revision: string;
  version: string;
  fileSize: string;
  releaseDate: string;
  downloadUrl: string;
  releaseNotesUrl?: string;
}

interface TreeNode {
  title?: string;
  url?: string;
  items?: TreeNode[];
}

function productIdFromUrl(url: string | undefined): string | null {
  if (!url || !url.startsWith(AMD_DRIVERS_PREFIX)) return null;
  return url.slice(AMD_DRIVERS_PREFIX.length).replace(/\.html$/, '');
}

/** Parse the product selector tree that amd.com embeds as data-json on its driver landing page. */
export function parseAmdProductTree(html: string): AmdProductTree {
  const attr = html.match(/data-json="(\{&#34;productTypes[^"]*)"/);
  if (!attr) {
    throw new Error('AMD 官网产品目录结构已变化（未找到 productTypes 数据）');
  }
  const data = JSON.parse(decodeHtmlEntities(attr[1])) as { productTypes?: TreeNode[] };

  const series: DriverSeriesOption[] = [];
  const products: AmdProduct[] = [];
  const seenSeries = new Set<string>();

  for (const type of data.productTypes || []) {
    const kind = type.title ? PRODUCT_KINDS[type.title] : undefined;
    if (!kind) continue;

    const walk = (node: TreeNode, parent: TreeNode | null) => {
      if (node.items && node.items.length > 0) {
        node.items.forEach((child) => walk(child, node));
        return;
      }
      const id = productIdFromUrl(node.url);
      const seriesId = productIdFromUrl(parent?.url);
      if (!id || !seriesId || !node.title || !parent?.title) return;
      if (!seenSeries.has(seriesId)) {
        seenSeries.add(seriesId);
        series.push({ id: seriesId, name: `${kind === 'graphics' ? '显卡' : '处理器'} · ${stripTrademarks(parent.title)}` });
      }
      products.push({ id, name: stripTrademarks(node.title), seriesId, kind });
    };
    (type.items || []).forEach((child) => walk(child, null));
  }

  if (products.length === 0) {
    throw new Error('AMD 官网产品目录为空');
  }
  return { series, products };
}

/**
 * Discrete cards are matched by the adapter name. Integrated Radeon graphics report generic names
 * ("AMD Radeon(TM) Graphics"), so those are matched by the processor that contains them.
 */
export function matchAmdProduct(gpuName: string, cpuName: string, products: AmdProduct[]): AmdProduct | null {
  const byName = (p: AmdProduct) => p.name;
  const graphics = bestTokenMatch(
    gpuName,
    products.filter((p) => p.kind === 'graphics'),
    byName,
    ['amd']
  );
  if (graphics) return graphics;
  if (!/\bAMD\b/i.test(cpuName)) return null;
  const cpu = cpuName.replace(/\b\d+-Core Processor\b/i, '');
  return bestTokenMatch(
    cpu,
    products.filter((p) => p.kind === 'processors'),
    byName,
    ['amd']
  );
}

/** Parse the driver cards on an amd.com drivers / previous-drivers page. */
export function parseAmdDriverRows(html: string): AmdDriverRow[] {
  const sections: { pos: number; label: string }[] = [];
  const sectionRe = /<button[^>]*class="[^"]*accordion-button[^"]*"[^>]*>([\s\S]*?)<\/button>/g;
  let m: RegExpExecArray | null;
  while ((m = sectionRe.exec(html)) !== null) {
    sections.push({ pos: m.index, label: htmlToText(m[1]) });
  }

  const rows: AmdDriverRow[] = [];
  const articleRe = /<article[^>]*driver-download-details[^>]*>([\s\S]*?)<\/article>/g;
  while ((m = articleRe.exec(html)) !== null) {
    const at = m.index;
    const body = m[1];
    const field = (label: string) => {
      const f = body.match(new RegExp(`<strong>\\s*${label}\\s*</strong>\\s*<p>([\\s\\S]*?)</p>`, 'i'));
      return f ? htmlToText(f[1]) : '';
    };
    const title = htmlToText((body.match(/<h4[^>]*>([\s\S]*?)<\/h4>/i) || [])[1] || '');
    const revision = field('Revision Number');
    const version = (revision.match(/\b(\d{2}\.\d{1,2}\.\d{1,2})\b/) || [])[1];
    const download = (body.match(/href="(https:\/\/drivers\.amd\.com\/[^"]+\.exe)"/i) || [])[1];
    // Skips the auto-detect installer, chipset drivers and Linux packages.
    if (!version || !download || !/AMD Software/i.test(title)) continue;

    const notes = (body.match(/href="([^"]*release-notes[^"]*)"/i) || [])[1];
    let section = '';
    for (const s of sections) {
      if (s.pos < at) section = s.label;
    }
    rows.push({
      section,
      title,
      revision,
      version,
      fileSize: field('File Size'),
      releaseDate: field('Release Date'),
      downloadUrl: decodeHtmlEntities(download),
      releaseNotesUrl: notes ? new URL(decodeHtmlEntities(notes), AMD_SITE).toString() : undefined,
    });
  }
  return rows;
}

function pickWindowsRows(rows: AmdDriverRow[]): AmdDriverRow[] {
  const wanted = isWindows11() ? /Windows 11/i : /Windows 10/i;
  const preferred = rows.filter((r) => wanted.test(r.section));
  return preferred.length > 0 ? preferred : rows.filter((r) => /Windows/i.test(r.section));
}

let parsedTreeCache: { at: number; tree: AmdProductTree } | null = null;

export async function loadAmdProductTree(): Promise<AmdProductTree> {
  if (parsedTreeCache && Date.now() - parsedTreeCache.at < TREE_TTL_MS) return parsedTreeCache.tree;
  const tree = parseAmdProductTree(await fetchOfficialPageCached(AMD_OFFICIAL_PAGE, TREE_TTL_MS));
  parsedTreeCache = { at: Date.now(), tree };
  return tree;
}

export async function getAmdCatalog(params: {
  gpuName: string;
  installedFriendlyVersion: string;
  productId?: string;
  cpuName?: string;
}): Promise<DriverCatalogResult> {
  const { gpuName, installedFriendlyVersion } = params;
  const tree = await loadAmdProductTree();
  const product =
    (params.productId && tree.products.find((p) => p.id === params.productId)) ||
    matchAmdProduct(gpuName, params.cpuName ?? getCpuName(), tree.products);

  const base = {
    vendor: 'amd' as const,
    installedFriendlyVersion,
    seriesList: tree.series,
    productList: tree.products.map((p) => ({ id: p.id, parentId: p.seriesId, name: p.name })),
    source: 'official-site' as const,
  };

  if (!product) {
    return {
      ...base,
      matchedModelName: gpuName,
      drivers: [],
      officialPageUrl: AMD_OFFICIAL_PAGE,
      warning: `未能在 AMD 官网产品库中自动匹配「${gpuName}」，请通过「手动切换查询型号」选择你的显卡或处理器。`,
    };
  }

  const latestUrl = `${AMD_DRIVERS_PREFIX}${product.id}.html`;
  const previousUrl = `${AMD_PREVIOUS_PREFIX}${product.id}.html`;
  const [latest, previous] = await Promise.allSettled([
    fetchOfficialPageCached(latestUrl, PAGE_TTL_MS),
    fetchOfficialPageCached(previousUrl, PAGE_TTL_MS),
  ]);
  if (latest.status === 'rejected' && previous.status === 'rejected') {
    throw latest.reason;
  }

  const rows = pickWindowsRows([
    ...(latest.status === 'fulfilled' ? parseAmdDriverRows(latest.value) : []),
    ...(previous.status === 'fulfilled' ? parseAmdDriverRows(previous.value) : []),
  ]);

  const seen = new Set<string>();
  const unique = rows.filter((r) => (seen.has(r.version) ? false : (seen.add(r.version), true)));
  unique.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || compareVersions(b.version, a.version));

  const drivers: DriverItem[] = unique.map((r) => ({
    id: `amd-${r.version}`,
    vendor: 'amd',
    version: r.version,
    name: `${r.title} ${r.version}`,
    channel: /Optional/i.test(r.revision) ? 'Optional' : /Recommended/i.test(r.revision) ? 'Recommended' : 'Adrenalin',
    isWhql: /WHQL/i.test(r.revision),
    releaseDate: r.releaseDate || '未知',
    fileSize: r.fileSize || '未知',
    downloadUrl: r.downloadUrl,
    referer: AMD_DOWNLOAD_REFERER,
    releaseNotesUrl: r.releaseNotesUrl,
    relation: getRelation(r.version, installedFriendlyVersion),
  }));

  const warnings: string[] = [];
  const failed = latest.status === 'rejected' ? latest : previous.status === 'rejected' ? previous : null;
  if (failed) {
    const reason = failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
    warnings.push(`部分 AMD 官网页面获取失败（${reason}），列表可能不完整。`);
  }
  if (drivers.length === 0) {
    warnings.push(`AMD 官网「${product.name}」页面没有提供 Windows 版 AMD Software 驱动。`);
  }

  return {
    ...base,
    matchedModelName: product.name,
    matchedSeriesId: product.seriesId,
    matchedProductId: product.id,
    drivers,
    officialPageUrl: latestUrl,
    warning: warnings.length > 0 ? warnings.join(' ') : undefined,
  };
}
