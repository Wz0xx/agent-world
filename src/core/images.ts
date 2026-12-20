import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { InboundImage } from './types.ts';
import type { OneBotWsClient } from './onebot-ws.ts';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 25_000;

function extFromContentType(contentType: string | null): string {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return '.jpg';
  if (ct.includes('image/webp')) return '.webp';
  if (ct.includes('image/gif')) return '.gif';
  if (ct.includes('image/bmp')) return '.bmp';
  return '';
}

function safeStem(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'img';
}

export async function downloadInboundImages(options: {
  cacheDir: string;
  messageId: string;
  segments: Array<{ file?: string; url?: string }>;
  ws: OneBotWsClient;
}): Promise<InboundImage[]> {
  if (options.segments.length === 0) return [];
  await mkdir(options.cacheDir, { recursive: true });
  const results: InboundImage[] = [];

  for (let i = 0; i < options.segments.length; i += 1) {
    const seg = options.segments[i]!;
    let url = seg.url;
    if (!url && seg.file) {
      try {
        const info = await options.ws.getImage(seg.file);
        if (info?.url) url = info.url;
      } catch {
        // ignore get_image fallback failure
      }
    }
    if (!url || !/^https?:\/\//i.test(url)) continue;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) continue;
      const contentLen = Number(res.headers.get('content-length') ?? 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_IMAGE_BYTES) continue;

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) continue;

      const urlExt = extname(new URL(url).pathname).toLowerCase();
      const ext = extFromContentType(res.headers.get('content-type')) || (urlExt.length <= 5 ? urlExt : '') || '.png';
      const filename = `${Date.now()}-${safeStem(options.messageId)}-${i}${ext}`;
      const localPath = join(options.cacheDir, filename);
      await writeFile(localPath, buf);
      results.push({ localPath, url, ...(seg.file ? { file: seg.file } : {}) });
    } catch {
      // skip failed image download
    } finally {
      clearTimeout(timer);
    }
  }

  return results;
}
