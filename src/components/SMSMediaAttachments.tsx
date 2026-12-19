import React, { useEffect, useState } from 'react';
import {
  FileText,
  Film,
  Image as ImageIcon,
  Music,
  Paperclip,
  ExternalLink,
  X,
  Download,
} from 'lucide-react';
import {
  SmsMediaAttachment,
  sanitizeMediaUrl,
  getSmsMediaKind,
  formatMediaFileSize,
} from '../utils/smsMedia';
import { getAuthToken } from '../services/messagingService';

interface SMSMediaAttachmentsProps {
  media?: SmsMediaAttachment[];
  smsDbId?: number;
  variant?: 'bubble' | 'compact';
  isOutbound?: boolean;
}

const SingleMediaAttachment: React.FC<{
  item: SmsMediaAttachment;
  idx: number;
  smsDbId?: number;
  variant: 'bubble' | 'compact';
  isOutbound?: boolean;
  onPreview?: (src: string, item: SmsMediaAttachment) => void;
}> = ({ item, idx, smsDbId, variant, isOutbound, onPreview }) => {
  const cleanUrl = sanitizeMediaUrl(item.url);
  const kind = getSmsMediaKind(item);
  const [proxyBlobUrl, setProxyBlobUrl] = useState<string | null>(null);
  const [attemptedProxy, setAttemptedProxy] = useState(false);
  const [mediaError, setMediaError] = useState(false);

  useEffect(() => {
    setProxyBlobUrl(null);
    setAttemptedProxy(false);
    setMediaError(false);
  }, [cleanUrl, smsDbId, idx]);

  useEffect(() => {
    return () => {
      if (proxyBlobUrl) {
        URL.revokeObjectURL(proxyBlobUrl);
      }
    };
  }, [proxyBlobUrl]);

  if (!cleanUrl) return null;

  const activeSrc = proxyBlobUrl || cleanUrl;
  const sizeLabel = formatMediaFileSize(item.size);
  const displayName = item.filename || (kind === 'image' ? 'Image' : kind === 'video' ? 'Video' : kind === 'audio' ? 'Audio' : 'Attachment');

  async function tryProxyFallback() {
    if (attemptedProxy || typeof smsDbId !== 'number') {
      setMediaError(true);
      return;
    }
    setAttemptedProxy(true);
    try {
      const token = await getAuthToken();
      if (!token) {
        setMediaError(true);
        return;
      }
      const res = await fetch(`/api/sms/media-proxy?smsId=${smsDbId}&idx=${idx}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setMediaError(true);
        return;
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      setProxyBlobUrl(objUrl);
    } catch {
      setMediaError(true);
    }
  }

  async function handleOpenOrDownload(e: React.MouseEvent) {
    e.stopPropagation();
    if (proxyBlobUrl) {
      const a = document.createElement('a');
      a.href = proxyBlobUrl;
      a.download = displayName;
      a.click();
      return;
    }
    if (typeof smsDbId === 'number') {
      try {
        const token = await getAuthToken();
        if (token) {
          const res = await fetch(`/api/sms/media-proxy?smsId=${smsDbId}&idx=${idx}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const blob = await res.blob();
            const objUrl = URL.createObjectURL(blob);
            setProxyBlobUrl(objUrl);
            const a = document.createElement('a');
            a.href = objUrl;
            a.download = displayName;
            a.click();
            return;
          }
        }
      } catch {
        // Fallback to clean external link
      }
    }
    window.open(cleanUrl, '_blank', 'noopener,noreferrer');
  }

  if (variant === 'compact') {
    if (kind === 'image' && !mediaError) {
      return (
        <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/80 p-1 pr-2">
          <img
            src={activeSrc}
            alt={displayName}
            onError={() => void tryProxyFallback()}
            className="w-8 h-8 rounded object-cover shrink-0 bg-slate-800"
            loading="lazy"
          />
          <span className="text-[11px] text-slate-300 truncate max-w-[130px]">{displayName}</span>
        </div>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-slate-700/70 bg-slate-900/80 text-[11px] text-slate-300">
        {kind === 'video' ? (
          <Film className="w-3.5 h-3.5 text-sky-400 shrink-0" />
        ) : kind === 'audio' ? (
          <Music className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        ) : kind === 'image' ? (
          <ImageIcon className="w-3.5 h-3.5 text-sky-400 shrink-0" />
        ) : (
          <Paperclip className="w-3.5 h-3.5 text-amber-400 shrink-0" />
        )}
        <span className="truncate max-w-[140px]">{displayName}</span>
      </span>
    );
  }

  if (kind === 'image' && !mediaError) {
    return (
      <div className="group relative rounded-xl overflow-hidden border border-white/10 bg-slate-950/60 max-w-[260px]">
        <button
          type="button"
          onClick={() => onPreview?.(activeSrc, item)}
          className="block w-full text-left focus:outline-none"
          title="Click to enlarge image"
        >
          <img
            src={activeSrc}
            alt={displayName}
            onError={() => void tryProxyFallback()}
            className="max-h-60 w-full object-cover bg-slate-900 transition-transform duration-200 group-hover:scale-[1.02]"
            loading="lazy"
          />
        </button>
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[10px] bg-slate-950/80 text-slate-300">
          <span className="truncate">{displayName}{sizeLabel ? ` • ${sizeLabel}` : ''}</span>
          <button
            type="button"
            onClick={(e) => void handleOpenOrDownload(e)}
            className="text-sky-300 hover:text-white shrink-0 inline-flex items-center gap-1"
            title="Download image"
           aria-label="Download image">
            <Download className="w-3 h-3" />
          </button>
        </div>
      </div>
    );
  }

  if (kind === 'video' && !mediaError) {
    return (
      <div className="rounded-xl overflow-hidden border border-white/10 bg-slate-950/70 max-w-[280px]">
        <video
          src={activeSrc}
          controls
          playsInline
          preload="metadata"
          onError={() => void tryProxyFallback()}
          className="max-h-56 w-full bg-black"
        />
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[10px] text-slate-300">
          <span className="truncate">{displayName}{sizeLabel ? ` • ${sizeLabel}` : ''}</span>
          <button
            type="button"
            onClick={(e) => void handleOpenOrDownload(e)}
            className="text-sky-300 hover:text-white shrink-0 inline-flex items-center gap-1"
           aria-label="Download">
            <Download className="w-3 h-3" />
          </button>
        </div>
      </div>
    );
  }

  if (kind === 'audio' && !mediaError) {
    return (
      <div className="rounded-xl border border-white/10 bg-slate-950/70 p-2.5 max-w-[280px] space-y-1.5">
        <audio
          src={activeSrc}
          controls
          preload="metadata"
          onError={() => void tryProxyFallback()}
          className="w-full h-8"
        />
        <div className="flex items-center justify-between gap-2 text-[10px] text-slate-300">
          <span className="truncate">{displayName}{sizeLabel ? ` • ${sizeLabel}` : ''}</span>
          <button
            type="button"
            onClick={(e) => void handleOpenOrDownload(e)}
            className="text-sky-300 hover:text-white shrink-0 inline-flex items-center gap-1"
           aria-label="Download">
            <Download className="w-3 h-3" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => void handleOpenOrDownload(e)}
      className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors max-w-[280px] ${
        isOutbound
          ? 'bg-sky-950/40 border-sky-300/30 hover:bg-sky-950/60 text-white'
          : 'bg-slate-900/90 border-slate-700 hover:bg-slate-800 text-slate-100'
      }`}
    >
      <div className="w-8 h-8 rounded-lg bg-slate-800 flex items-center justify-center shrink-0">
        {kind === 'image' ? (
          <ImageIcon className="w-4 h-4 text-sky-400" />
        ) : (
          <FileText className="w-4 h-4 text-amber-400" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-semibold truncate">{displayName}</div>
        <div className="text-[10px] text-slate-400 truncate">
          {item.content_type || 'MMS Attachment'}{sizeLabel ? ` • ${sizeLabel}` : ''}
        </div>
      </div>
      <ExternalLink className="w-3.5 h-3.5 text-slate-400 shrink-0" />
    </button>
  );
};

export const SMSMediaAttachments: React.FC<SMSMediaAttachmentsProps> = ({
  media,
  smsDbId,
  variant = 'bubble',
  isOutbound = false,
}) => {
  const [lightbox, setLightbox] = useState<{ src: string; item: SmsMediaAttachment } | null>(null);

  if (!Array.isArray(media) || media.length === 0) return null;

  const validItems = media.filter((m) => Boolean(sanitizeMediaUrl(m?.url)));
  if (validItems.length === 0) return null;

  return (
    <>
      <div
        className={
          variant === 'compact'
            ? 'flex flex-wrap items-center gap-1.5 mt-1.5'
            : 'flex flex-col gap-2 mb-1.5'
        }
      >
        {validItems.map((item, idx) => (
          <SingleMediaAttachment
            key={`${item.url}-${idx}`}
            item={item}
            idx={idx}
            smsDbId={smsDbId}
            variant={variant}
            isOutbound={isOutbound}
            onPreview={(src, att) => setLightbox({ src, item: att })}
          />
        ))}
      </div>

      {lightbox && (
        <div
          className="fixed inset-0 z-[100] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setLightbox(null)}
        >
          <div
            className="relative max-w-4xl max-h-[90vh] flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-full flex items-center justify-between gap-4 text-white">
              <span className="text-xs font-medium truncate max-w-md">
                {lightbox.item.filename || 'MMS Attachment'}
              </span>
              <div className="flex items-center gap-2">
                <a
                  href={lightbox.src}
                  target="_blank"
                  rel="noopener noreferrer"
                  download={lightbox.item.filename || 'mms-attachment'}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Open / Save</span>
                </a>
                <button
                  type="button"
                  onClick={() => setLightbox(null)}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
                  aria-label="Close preview"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <img
              src={lightbox.src}
              alt={lightbox.item.filename || 'MMS Attachment'}
              className="max-h-[80vh] max-w-full rounded-xl object-contain shadow-2xl border border-white/10"
            />
          </div>
        </div>
      )}
    </>
  );
};
