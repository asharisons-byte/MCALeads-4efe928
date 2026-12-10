export interface SmsMediaAttachment {
  url: string;
  content_type?: string;
  filename?: string;
  size?: number;
  sha256?: string;
}

const EXTENSION_MIME_MAP: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  amr: 'audio/amr',
  pdf: 'application/pdf',
  vcf: 'text/vcard',
  csv: 'text/csv',
  txt: 'text/plain',
};

const INLINE_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);

/**
 * Strictly validates external media URLs to prevent XSS (javascript:/data:/vbscript:)
 * and malformed scheme injection.
 */
export function sanitizeMediaUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Checks whether a hostname targets loopback, private network ranges, or cloud metadata IPs
 * so server-side proxy fetches cannot be abused for SSRF.
 */
export function isPrivateOrRestrictedHostname(hostname: string): boolean {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd')
  ) {
    return true;
  }

  // IPv4 numeric check
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((n) => Number(n));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }

  return false;
}

function inferFilenameFromUrl(urlStr: string): string | undefined {
  try {
    const parsed = new URL(urlStr);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (!last) return undefined;
    const decoded = decodeURIComponent(last).replace(/[\r\n\t]/g, '').trim();
    return decoded ? decoded.slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
}

function inferContentType(urlStr: string, filename?: string): string | undefined {
  const candidate = filename || urlStr.split('?')[0] || '';
  const match = candidate.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  if (!match) return undefined;
  return EXTENSION_MIME_MAP[match[1]];
}

export function normalizeSmsMediaList(input: unknown): SmsMediaAttachment[] {
  if (!input) return [];

  let items: unknown[] = [];
  if (Array.isArray(input)) {
    items = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        return [];
      }
    } else {
      const single = sanitizeMediaUrl(trimmed);
      if (single) items = [{ url: single }];
    }
  } else if (typeof input === 'object') {
    items = [input];
  }

  const seenUrls = new Set<string>();
  const out: SmsMediaAttachment[] = [];

  for (const raw of items) {
    if (out.length >= 20) break;
    let rawUrl: unknown;
    let rawContentType: unknown;
    let rawFilename: unknown;
    let rawSize: unknown;
    let rawSha256: unknown;

    if (typeof raw === 'string') {
      rawUrl = raw;
    } else if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      rawUrl = obj.url ?? obj.media_url ?? obj.mediaUrl ?? obj.href ?? obj.src;
      rawContentType = obj.content_type ?? obj.contentType ?? obj.mime_type ?? obj.mimeType;
      rawFilename = obj.filename ?? obj.file_name ?? obj.name;
      rawSize = obj.size;
      rawSha256 = obj.sha256;
    }

    const cleanUrl = sanitizeMediaUrl(rawUrl);
    if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);

    const filename =
      typeof rawFilename === 'string' && rawFilename.trim()
        ? rawFilename.trim().slice(0, 120)
        : inferFilenameFromUrl(cleanUrl);

    const contentTypeRaw =
      typeof rawContentType === 'string' && rawContentType.trim()
        ? rawContentType.trim().toLowerCase().split(';')[0]
        : inferContentType(cleanUrl, filename);

    const sizeNum = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0
      ? Math.floor(rawSize)
      : undefined;

    const shaStr = typeof rawSha256 === 'string' && rawSha256.trim() ? rawSha256.trim().slice(0, 128) : undefined;

    out.push({
      url: cleanUrl,
      ...(contentTypeRaw ? { content_type: contentTypeRaw } : {}),
      ...(filename ? { filename } : {}),
      ...(sizeNum !== undefined ? { size: sizeNum } : {}),
      ...(shaStr ? { sha256: shaStr } : {}),
    });
  }

  return out;
}

/**
 * Extracts Telnyx (or Twilio-style) inbound MMS attachments from a webhook message/payload object.
 */
export function extractInboundMmsMediaFromWebhook(
  message: Record<string, any> | null | undefined,
  rootPayload?: Record<string, any> | null
): SmsMediaAttachment[] {
  const candidates: unknown[] = [];

  if (message && typeof message === 'object') {
    if (Array.isArray(message.media)) candidates.push(...message.media);
    if (Array.isArray(message.media_urls)) candidates.push(...message.media_urls);
    if (Array.isArray(message.mediaUrls)) candidates.push(...message.mediaUrls);
    if (Array.isArray(message.attachments)) candidates.push(...message.attachments);
  }

  // Fallback for Twilio-style MediaUrl0 / MediaContentType0 payloads
  if (rootPayload && typeof rootPayload === 'object') {
    const numMedia = Number(rootPayload.NumMedia ?? rootPayload.num_media ?? 0);
    if (Number.isFinite(numMedia) && numMedia > 0) {
      const cap = Math.min(numMedia, 20);
      for (let i = 0; i < cap; i++) {
        const u = rootPayload[`MediaUrl${i}`];
        const ct = rootPayload[`MediaContentType${i}`];
        if (u) {
          candidates.push({ url: u, content_type: ct });
        }
      }
    }
  }

  return normalizeSmsMediaList(candidates);
}

export function getSmsMediaKind(item: SmsMediaAttachment): 'image' | 'video' | 'audio' | 'file' {
  const ct = String(item.content_type || '').toLowerCase();
  if (INLINE_IMAGE_MIMES.has(ct)) return 'image';
  if (ct.startsWith('image/')) {
    // Render standard browser-safe raster images inline; treat svg/heic cautiously as file fallback if needed
    if (ct === 'image/svg+xml') return 'file';
    return 'image';
  }
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'audio';

  const inferred = inferContentType(item.url, item.filename);
  if (inferred) {
    if (inferred.startsWith('image/')) return 'image';
    if (inferred.startsWith('video/')) return 'video';
    if (inferred.startsWith('audio/')) return 'audio';
  }
  return 'file';
}

export function formatMmsPreviewText(
  text?: string | null,
  media?: SmsMediaAttachment[] | null
): string {
  const trimmed = String(text || '').trim();
  if (trimmed) return trimmed;

  const list = Array.isArray(media) ? media : [];
  if (list.length === 0) return '';

  if (list.length === 1) {
    const kind = getSmsMediaKind(list[0]);
    if (kind === 'image') return '📷 Image attachment';
    if (kind === 'video') return '🎥 Video attachment';
    if (kind === 'audio') return '🎵 Audio attachment';
    return list[0].filename ? `📎 ${list[0].filename}` : '📎 MMS attachment';
  }

  const allImages = list.every((item) => getSmsMediaKind(item) === 'image');
  if (allImages) return `📷 ${list.length} image attachments`;
  return `📎 ${list.length} MMS attachments`;
}

export function formatMediaFileSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
