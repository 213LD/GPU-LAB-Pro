import { DriverCatalogResult, DriverItem, DriverProductOption, DriverSeriesOption } from '../../types';
import { bestTokenMatch, decodeHtmlEntities, getRelation, isWindows11, toIsoDate } from './common';
import { httpGetText } from './http';

export const NVIDIA_OFFICIAL_PAGE = 'https://www.nvidia.cn/geforce/drivers/';

// Requests from mainland China IPs are 301-redirected by Akamai to *.download.nvidia.cn, whose CDN
// rejects any request without an NVIDIA Referer (HTTP 403). This is the origin the official
// driver details page sends, so in-app downloads look exactly like clicking "下载" there.
const NVIDIA_DOWNLOAD_REFERER = 'https://www.nvidia.cn/';

let nvidiaCatalogCache: {
  fetchedAt: number;
  series: DriverSeriesOption[];
  products: DriverProductOption[];
} | null = null;

function parseLookupValues(xml: string): { id: string; parentId: string; name: string }[] {
  const results: { id: string; parentId: string; name: string }[] = [];
  const itemRegex = /<LookupValue([^>]*)>([\s\S]*?)<\/LookupValue>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRegex.exec(xml)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const parentMatch = attrs.match(/ParentID="([^"]*)"/i);
    const nameMatch = inner.match(/<Name>([\s\S]*?)<\/Name>/i);
    const valMatch = inner.match(/<Value>([\s\S]*?)<\/Value>/i);
    if (nameMatch && valMatch) {
      results.push({
        id: valMatch[1].trim(),
        parentId: parentMatch ? parentMatch[1].trim() : '',
        name: decodeHtmlEntities(nameMatch[1].trim()),
      });
    }
  }
  return results;
}

export async function getNvidiaCatalogLists(): Promise<{
  series: DriverSeriesOption[];
  products: DriverProductOption[];
}> {
  if (nvidiaCatalogCache && Date.now() - nvidiaCatalogCache.fetchedAt < 30 * 60 * 1000) {
    return {
      series: nvidiaCatalogCache.series,
      products: nvidiaCatalogCache.products,
    };
  }

  const [seriesXml, productsXml] = await Promise.all([
    httpGetText('https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=2', {}, 12000),
    httpGetText('https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=3', {}, 15000),
  ]);

  const series = parseLookupValues(seriesXml)
    .filter((s) => s.parentId === '1' || /GeForce|RTX|GTX|Titan/i.test(s.name))
    .map((s) => ({ id: s.id, name: s.name }));

  const products = parseLookupValues(productsXml).map((p) => ({
    id: p.id,
    parentId: p.parentId,
    name: p.name,
  }));

  nvidiaCatalogCache = {
    fetchedAt: Date.now(),
    series,
    products,
  };

  return { series, products };
}

/**
 * The GeForce product named by the adapter, or null. Never substitutes a "popular" model: an
 * unmatched card is left for the user to pick, since a wrong model would list the wrong drivers.
 */
export function matchNvidiaProduct(
  gpuName: string,
  series: DriverSeriesOption[],
  products: DriverProductOption[]
): DriverProductOption | null {
  const isNotebook = /Laptop|Mobile|Max-Q/i.test(gpuName);
  const seriesById = new Map(series.map((s) => [s.id, s]));
  const geForceProducts = products.filter((p) => seriesById.has(p.parentId));
  return bestTokenMatch(
    gpuName,
    geForceProducts,
    (p) => p.name,
    ['nvidia'],
    (p) => (/Notebooks?/i.test(seriesById.get(p.parentId)?.name || '') === isNotebook ? 0.5 : 0)
  );
}

interface NvidiaAjaxItem {
  downloadInfo?: {
    ID?: string;
    Version?: string;
    NameLocalized?: string;
    Name?: string;
    ReleaseDateTime?: string;
    DownloadURL?: string;
    DownloadURLFileSize?: string;
    IsWHQL?: string;
    IsCRD?: string;
    DetailsURL?: string;
  };
}

export async function getNvidiaCatalog(params: {
  gpuName: string;
  installedFriendlyVersion: string;
  seriesId?: string;
  productId?: string;
}): Promise<DriverCatalogResult> {
  const { gpuName, installedFriendlyVersion } = params;
  const { series, products } = await getNvidiaCatalogLists();
  const productList = products.filter((p) => series.some((s) => s.id === p.parentId));
  const picked = params.productId
    ? productList.find((p) => p.id === params.productId && (!params.seriesId || p.parentId === params.seriesId)) ||
      productList.find((p) => p.id === params.productId)
    : undefined;
  const selectedProduct = picked || matchNvidiaProduct(gpuName, series, products);

  if (!selectedProduct) {
    return {
      vendor: 'nvidia',
      matchedModelName: gpuName,
      installedFriendlyVersion,
      drivers: [],
      seriesList: series,
      productList,
      officialPageUrl: NVIDIA_OFFICIAL_PAGE,
      source: 'live-api',
      warning: `未能在 NVIDIA 官方产品库中匹配「${gpuName}」，请通过「手动切换查询型号」选择你的显卡。`,
    };
  }

  const psid = selectedProduct.parentId;
  const pfid = selectedProduct.id;
  const osId = isWindows11() ? '135' : '57'; // 135 = Windows 11, 57 = Windows 10 64-bit

  const apiUrl =
    `https://gfwsl.geforce.com/services_toolkit/services/com/nvidia/services/AjaxDriverService.php` +
    `?func=DriverManualLookup&psid=${encodeURIComponent(psid)}&pfid=${encodeURIComponent(pfid)}` +
    `&osID=${osId}&languageCode=2052&beta=null&isWHQL=1&dltype=-1&dch=1&upCRD=null&qnf=0&ctk=null&sort1=1&numberOfResults=25`;

  const rawJson = await httpGetText(apiUrl, {}, 15000);
  const parsed = JSON.parse(rawJson) as { Success?: string; IDS?: NvidiaAjaxItem[] };

  const drivers: DriverItem[] = (parsed.IDS || [])
    .map((entry) => entry.downloadInfo)
    .filter((info): info is NonNullable<typeof info> => Boolean(info && info.DownloadURL && info.Version))
    .map((info) => {
      const version = String(info.Version).trim();
      const rawName = decodeURIComponent((info.NameLocalized || info.Name || 'GeForce 驱动程序').replace(/\+/g, ' '));
      const isStudio = info.IsCRD === '1' || /Studio/i.test(rawName);
      return {
        id: `nv-${info.ID || version}-${isStudio ? 'sd' : 'grd'}`,
        vendor: 'nvidia' as const,
        version,
        name: rawName,
        channel: isStudio ? 'Studio' : 'Game Ready',
        isWhql: info.IsWHQL === '1',
        releaseDate: info.ReleaseDateTime ? toIsoDate(info.ReleaseDateTime) : '未知',
        fileSize: info.DownloadURLFileSize || '未知',
        downloadUrl: info.DownloadURL!,
        referer: NVIDIA_DOWNLOAD_REFERER,
        releaseNotesUrl: info.DetailsURL || undefined,
        relation: getRelation(version, installedFriendlyVersion),
      };
    });

  return {
    vendor: 'nvidia',
    matchedModelName: selectedProduct.name,
    matchedSeriesId: psid,
    matchedProductId: pfid,
    installedFriendlyVersion,
    drivers,
    seriesList: series,
    productList,
    officialPageUrl: NVIDIA_OFFICIAL_PAGE,
    source: 'live-api',
  };
}
