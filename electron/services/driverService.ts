import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';
import { URL } from 'url';
import {
  ActionResult,
  DriverCatalogResult,
  DownloadTask,
  GpuVendor,
  LocalDriverStoreItem,
} from '../types';
import { ensureDir, loadConfig } from './configService';
import { isProcessAdmin, runCommandSimple, runPowerShell } from './psRunner';
import { AMD_OFFICIAL_PAGE, getAmdCatalog } from './catalog/amdCatalog';
import { DEFAULT_UA } from './catalog/http';
import { INTEL_DRIVER_INDEX_URL, getIntelCatalog } from './catalog/intelCatalog';
import { NVIDIA_OFFICIAL_PAGE, getNvidiaCatalog } from './catalog/nvidiaCatalog';

export { httpGetText } from './catalog/http';
export { compareVersions } from './catalog/common';

interface ActiveDownloadHandle {
  task: DownloadTask;
  abort: () => void;
}

const activeDownloads = new Map<string, ActiveDownloadHandle>();
const recentDownloads = new Map<string, DownloadTask>();

const VENDOR_SOURCES = {
  nvidia: { label: 'NVIDIA', officialPageUrl: NVIDIA_OFFICIAL_PAGE, source: 'live-api' },
  amd: { label: 'AMD', officialPageUrl: AMD_OFFICIAL_PAGE, source: 'official-site' },
  intel: { label: 'Intel', officialPageUrl: INTEL_DRIVER_INDEX_URL, source: 'official-site' },
} as const;

/**
 * Driver lists come only from the vendors' live official sources. When a source cannot be read the
 * list stays empty with the reason shown; there is deliberately no bundled offline catalog.
 */
export async function getDriverCatalog(params: {
  vendor: GpuVendor;
  gpuName: string;
  installedFriendlyVersion: string;
  seriesId?: string;
  productId?: string;
  cpuName?: string;
}): Promise<DriverCatalogResult> {
  const { vendor, gpuName, installedFriendlyVersion } = params;

  if (vendor !== 'nvidia' && vendor !== 'amd' && vendor !== 'intel') {
    return {
      vendor,
      matchedModelName: gpuName,
      installedFriendlyVersion,
      drivers: [],
      officialPageUrl: NVIDIA_OFFICIAL_PAGE,
      source: 'official-site',
      warning: '当前选择的是虚拟显示适配器，请选择 NVIDIA / AMD / Intel 物理显卡以管理官方驱动。',
    };
  }

  try {
    if (vendor === 'nvidia') return await getNvidiaCatalog(params);
    if (vendor === 'amd') return await getAmdCatalog(params);
    return await getIntelCatalog(params);
  } catch (err) {
    const meta = VENDOR_SOURCES[vendor];
    return {
      vendor,
      matchedModelName: gpuName,
      installedFriendlyVersion,
      drivers: [],
      officialPageUrl: meta.officialPageUrl,
      source: meta.source,
      warning: `获取 ${meta.label} 官网驱动列表失败: ${err instanceof Error ? err.message : String(err)}。请点击「刷新驱动目录」重试，或前往「官方驱动官网」下载。`,
    };
  }
}

function buildDownloadHeaders(referer?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Accept: '*/*',
  };
  if (referer) {
    headers.Referer = referer;
  }
  return headers;
}

/**
 * Request only the first byte of a download with exactly the headers startDownload sends,
 * so catalog links can be verified without pulling the whole installer.
 */
export function probeDownloadUrl(
  url: string,
  referer?: string,
  timeoutMs = 15000
): Promise<{ status: number; finalUrl: string; totalBytes: number }> {
  return new Promise((resolve, reject) => {
    const request = (target: string, redirectsLeft: number) => {
      const u = new URL(target);
      const client = u.protocol === 'https:' ? https : http;
      const req = client.request(
        u,
        {
          method: 'GET',
          headers: { ...buildDownloadHeaders(referer), Range: 'bytes=0-0' },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.resume();
          if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
            request(new URL(res.headers.location, u).toString(), redirectsLeft - 1);
            return;
          }
          const range = String(res.headers['content-range'] || '');
          const totalBytes = parseInt(range.split('/')[1] || String(res.headers['content-length'] || '0'), 10) || 0;
          resolve({ status, finalUrl: target, totalBytes });
        }
      );
      req.on('timeout', () => req.destroy(new Error(`Request timeout (${timeoutMs}ms)`)));
      req.on('error', reject);
      req.end();
    };
    request(url, 6);
  });
}

export function startDownload(
  params: {
    url: string;
    filename?: string;
    category: 'driver' | 'ddu' | 'tool';
    referer?: string;
    destDir?: string;
  },
  onProgress: (task: DownloadTask) => void
): Promise<DownloadTask> {
  const cfg = loadConfig();
  const targetDir = ensureDir(params.destDir || cfg.downloadDir);
  const urlObj = new URL(params.url);
  const rawBase = params.filename || decodeURIComponent(path.basename(urlObj.pathname)) || `download-${Date.now()}.exe`;
  const safeName = rawBase.replace(/[<>:"/\\|?*]/g, '_');
  const finalPath = path.join(targetDir, safeName);
  const partPath = `${finalPath}.part`;
  const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const task: DownloadTask = {
    id,
    filename: safeName,
    url: params.url,
    category: params.category,
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    status: 'downloading',
    filePath: finalPath,
  };

  recentDownloads.set(id, { ...task });
  onProgress({ ...task });

  return new Promise((resolve) => {
    let activeReq: http.ClientRequest | null = null;
    let fileStream: fs.WriteStream | null = null;
    let cancelled = false;
    let settled = false;

    const cleanupPart = () => {
      try {
        if (fileStream) {
          fileStream.destroy();
          fileStream = null;
        }
        if (fs.existsSync(partPath)) {
          fs.unlinkSync(partPath);
        }
      } catch {
        // ignore
      }
    };

    const finish = (status: DownloadTask['status'], errorMsg?: string) => {
      if (settled) return;
      settled = true;
      activeDownloads.delete(id);
      task.status = status;
      if (errorMsg) task.error = errorMsg;
      if (status === 'completed') {
        task.percent = 100;
        task.speedBps = 0;
      } else {
        task.speedBps = 0;
        cleanupPart();
      }
      recentDownloads.set(id, { ...task });
      onProgress({ ...task });
      resolve({ ...task });
    };

    activeDownloads.set(id, {
      task,
      abort: () => {
        cancelled = true;
        try {
          activeReq?.destroy();
        } catch {
          // ignore
        }
        finish('cancelled', '用户已取消下载');
      },
    });

    const beginRequest = (targetUrl: string, redirectsLeft: number) => {
      if (cancelled) return;
      const u = new URL(targetUrl);
      const client = u.protocol === 'https:' ? https : http;
      const headers = buildDownloadHeaders(params.referer);

      const req = client.request(
        u,
        {
          method: 'GET',
          headers,
          timeout: 30000,
        },
        (res) => {
          const code = res.statusCode ?? 0;
          if (code >= 300 && code < 400 && res.headers.location && redirectsLeft > 0) {
            const next = new URL(res.headers.location, u).toString();
            res.resume();
            beginRequest(next, redirectsLeft - 1);
            return;
          }

          if (code < 200 || code >= 400) {
            res.resume();
            const hint =
              code === 403
                ? '（被 CDN 防盗链拦截，可点击该版本右侧「浏览器下载」）'
                : code === 567
                  ? '（AMD CDN 对连续请求临时限流，稍等片刻重试或点击「浏览器下载」）'
                  : '';
            finish('failed', `服务器返回 HTTP ${code}${hint}`);
            return;
          }

          task.totalBytes = parseInt(String(res.headers['content-length'] || '0'), 10) || 0;
          fileStream = fs.createWriteStream(partPath);
          let lastEmitTime = Date.now();
          let lastBytes = 0;

          res.on('data', (chunk: Buffer) => {
            if (cancelled) return;
            task.receivedBytes += chunk.length;
            const now = Date.now();
            const dt = now - lastEmitTime;
            if (dt >= 180) {
              const deltaBytes = task.receivedBytes - lastBytes;
              task.speedBps = Math.round((deltaBytes * 1000) / Math.max(dt, 1));
              task.percent =
                task.totalBytes > 0
                  ? Math.min(99, Math.round((task.receivedBytes / task.totalBytes) * 100))
                  : 0;
              lastEmitTime = now;
              lastBytes = task.receivedBytes;
              recentDownloads.set(id, { ...task });
              onProgress({ ...task });
            }
          });

          fileStream.on('error', (err) => {
            finish('failed', `写入文件失败: ${err.message}`);
          });

          res.on('error', (err) => {
            finish('failed', `下载中断: ${err.message}`);
          });

          res.pipe(fileStream);

          fileStream.on('finish', () => {
            if (cancelled || settled) return;
            fileStream?.close(() => {
              try {
                if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
                fs.renameSync(partPath, finalPath);
                finish('completed');
              } catch (err) {
                finish('failed', `保存文件失败: ${err instanceof Error ? err.message : String(err)}`);
              }
            });
          });
        }
      );

      activeReq = req;
      req.on('timeout', () => {
        req.destroy(new Error('连接超时'));
      });
      req.on('error', (err) => {
        if (!cancelled) {
          finish('failed', `网络错误: ${err.message}`);
        }
      });
      req.end();
    };

    beginRequest(params.url, 6);
  });
}

export function cancelDownload(id: string): boolean {
  const handle = activeDownloads.get(id);
  if (!handle) return false;
  handle.abort();
  return true;
}

export function listDownloads(): DownloadTask[] {
  return Array.from(recentDownloads.values()).reverse();
}

export async function getLocalDriverStore(): Promise<LocalDriverStoreItem[]> {
  const res = await runPowerShell('pnputil /enum-drivers /class Display', 10000);
  if (res.exitCode !== 0 || !res.stdout) {
    return [];
  }

  const blocks = res.stdout.split(/\r?\n\s*\r?\n/);
  const items: LocalDriverStoreItem[] = [];

  const extractVal = (lines: string[], patterns: RegExp[]): string => {
    for (const line of lines) {
      for (const p of patterns) {
        const m = line.match(p);
        if (m) return m[1].trim();
      }
    }
    return '';
  };

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const publishedName = extractVal(lines, [/^Published Name:\s*(.+)$/i, /^发布名称:\s*(.+)$/]);
    if (!publishedName) continue;

    const originalName = extractVal(lines, [/^Original Name:\s*(.+)$/i, /^原始名称:\s*(.+)$/]);
    const providerName = extractVal(lines, [/^Provider Name:\s*(.+)$/i, /^提供程序名称:\s*(.+)$/]);
    const rawVer = extractVal(lines, [/^Driver Version:\s*(.+)$/i, /^驱动程序版本:\s*(.+)$/]);
    const signerName = extractVal(lines, [/^Signer Name:\s*(.+)$/i, /^签名者名称:\s*(.+)$/]);
    const attributes = extractVal(lines, [/^Attributes:\s*(.+)$/i, /^属性:\s*(.+)$/]);

    // rawVer looks like "11/07/2026 32.0.16.2124" or "02/28/2026 15.6.5.199"
    let driverDate = '';
    let driverVersion = rawVer;
    const verMatch = rawVer.match(/^(\d{2}\/\d{2}\/\d{4})\s+(.+)$/);
    if (verMatch) {
      driverDate = verMatch[1];
      driverVersion = verMatch[2].trim();
    }

    items.push({
      publishedName,
      originalName,
      providerName,
      driverDate,
      driverVersion,
      signerName,
      attributes,
    });
  }

  return items;
}

export async function installLocalDriver(publishedName: string): Promise<ActionResult> {
  if (!/^oem\d+\.inf$/i.test(publishedName)) {
    return { success: false, message: '无效的驱动包名称' };
  }

  const infPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'INF', publishedName);
  if (!fs.existsSync(infPath)) {
    return { success: false, message: `在 Windows INF 目录未找到 ${publishedName}` };
  }

  const admin = await isProcessAdmin();
  if (admin) {
    const res = await runCommandSimple('pnputil', ['/add-driver', infPath, '/install'], 30000);
    if (res.exitCode === 0) {
      return {
        success: true,
        message: `已触发安装本地驱动存储包 ${publishedName}`,
        detail: res.stdout,
      };
    }
    return {
      success: false,
      message: `安装驱动包失败 (Exit ${res.exitCode})`,
      detail: res.stderr || res.stdout,
    };
  }

  const escaped = infPath.replace(/'/g, "''");
  const psRes = await runPowerShell(
    `$p = Start-Process pnputil.exe -ArgumentList '/add-driver','${escaped}','/install' -Verb RunAs -PassThru -Wait; $p.ExitCode`,
    35000
  );
  if (psRes.exitCode === 0 && psRes.stdout.trim() === '0') {
    return { success: true, message: `已以管理员身份安装本地驱动包 ${publishedName}` };
  }
  return {
    success: false,
    message: '需要管理员权限或用户取消了 UAC 授权',
    detail: psRes.stderr || psRes.stdout,
  };
}
