// Unambiguous uppercase alphabet (omits 0, O, 1, I)
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 6;
export const MAX_ROOM_PEERS = 16;
export const BUFFER_SAFETY_TIMEOUT_MS = 15_000;
export const HOST_RECONNECT_GRACE_MS = 8_000;
export const EMPTY_ROOM_GRACE_MS = 20_000;
export const CHAT_MAX_LENGTH = 400;

export function generateRoomCode() {
    const bytes = new Uint8Array(ROOM_CODE_LENGTH);
    crypto.getRandomValues(bytes);
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
        code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    return code;
}

export function normalizeRoomCode(raw) {
    if (typeof raw !== 'string') return '';
    return raw.toUpperCase().replace(/[^2-9A-Z]/g, '').slice(0, ROOM_CODE_LENGTH);
}

export function sanitizeName(raw, fallback = 'Guest') {
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim().replace(/\s+/g, ' ').slice(0, 24);
    return trimmed || fallback;
}

export function sanitizeToken(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return /^[a-zA-Z0-9_-]{8,64}$/.test(trimmed) ? trimmed : null;
}

export function sanitizeChat(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().slice(0, CHAT_MAX_LENGTH);
}

const DEBRID_OR_PRIVATE_URL_RE =
    /(?:real-?debrid|alldebrid|premiumize|debrid-?link|torbox|offcloud|easydebrid|put\.io|easynews|\/resolve\/|\/debrid\/|[?&](?:api[_-]?key|token|auth|key|pass|password|rd|ad|pm|tb)=|(?:realdebrid|alldebrid|premiumize|debridlink|torbox|offcloud|easydebrid)=)/i;

export function isDebridOrPrivateUrl(raw) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (/^[a-z0-9+.-]+:\/\/[^/@\s]+:[^/@\s]+@/i.test(trimmed)) return true;
    let decoded = trimmed;
    try {
        decoded = decodeURIComponent(trimmed);
    } catch {
        // Keep raw string if percent-decoding fails
    }
    return DEBRID_OR_PRIVATE_URL_RE.test(trimmed) || DEBRID_OR_PRIVATE_URL_RE.test(decoded);
}

export function extractTorrentFromUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) {
        return { infoHash: null, fileIdx: null };
    }
    let decoded = raw;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        // Ignore malformed escapes
    }
    const candidate = `${raw} ${decoded}`;
    const hashWithIdx = candidate.match(/([a-f0-9]{40})\/(\d{1,6})(?:\/|$|\?)/i);
    if (hashWithIdx) {
        return {
            infoHash: hashWithIdx[1].toLowerCase(),
            fileIdx: Number.parseInt(hashWithIdx[2], 10),
        };
    }
    const hashOnly = candidate.match(/\b([a-f0-9]{40})\b/i);
    if (hashOnly) {
        return {
            infoHash: hashOnly[1].toLowerCase(),
            fileIdx: null,
        };
    }
    return { infoHash: null, fileIdx: null };
}

export function sanitizeMedia(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const rawStreamUrl =
        typeof raw.streamUrl === 'string' && /^https?:\/\//i.test(raw.streamUrl.trim())
            ? raw.streamUrl.trim().slice(0, 16384)
            : '';
    const rawPlayerPath =
        typeof raw.playerPath === 'string' && raw.playerPath.trim().startsWith('/player/')
            ? raw.playerPath.trim().slice(0, 16384)
            : '';

    const streamUrlPrivate = isDebridOrPrivateUrl(rawStreamUrl);
    const playerPathPrivate = isDebridOrPrivateUrl(rawPlayerPath);

    const candidateHash =
        typeof raw.streamHash === 'string'
            ? raw.streamHash
            : typeof raw.infoHash === 'string'
                ? raw.infoHash
                : '';
    const directHash = /^[a-f0-9]{40}$/i.test(candidateHash.trim())
        ? candidateHash.trim().toLowerCase()
        : null;
    const fromUrl = extractTorrentFromUrl(rawStreamUrl);
    const fromPath = extractTorrentFromUrl(rawPlayerPath);

    const streamHash = directHash || fromUrl.infoHash || fromPath.infoHash || null;
    const explicitFileIdx =
        Number.isInteger(raw.fileIdx) && raw.fileIdx >= 0
            ? raw.fileIdx
            : typeof raw.fileIdx === 'string' && /^\d+$/.test(raw.fileIdx.trim())
                ? Number.parseInt(raw.fileIdx.trim(), 10)
                : null;
    const fileIdx = explicitFileIdx ?? fromUrl.fileIdx ?? fromPath.fileIdx ?? null;

    const isDebridSanitized = Boolean(raw.isDebridSanitized) || streamUrlPrivate || playerPathPrivate;
    const streamUrl = !streamHash && rawStreamUrl && !streamUrlPrivate ? rawStreamUrl : null;
    const playerPath =
        rawPlayerPath && !playerPathPrivate && !isDebridSanitized ? rawPlayerPath : null;

    const rawDetail = typeof raw.detailPath === 'string' ? raw.detailPath.trim().slice(0, 512) : '';
    const detailPath =
        rawDetail.startsWith('/detail/') || rawDetail.startsWith('/metadetails/')
            ? rawDetail
            : null;

    if (!streamHash && !streamUrl && !detailPath && !playerPath) {
        return null;
    }

    return {
        playerPath,
        title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : 'Shared Stream',
        contentType: typeof raw.contentType === 'string' && raw.contentType.trim() ? raw.contentType.trim().slice(0, 32) : null,
        metaId: typeof raw.metaId === 'string' && raw.metaId.trim() ? raw.metaId.trim().slice(0, 128) : null,
        videoId: typeof raw.videoId === 'string' && raw.videoId.trim() ? raw.videoId.trim().slice(0, 128) : null,
        streamHash,
        fileIdx,
        fileName: typeof raw.fileName === 'string' && raw.fileName.trim() ? raw.fileName.trim().slice(0, 260) : null,
        streamUrl,
        streamName: typeof raw.streamName === 'string' && raw.streamName.trim() ? raw.streamName.trim().slice(0, 160) : null,
        detailPath,
        isDebridSanitized,
    };
}

export function mediaIdentityKey(media) {
    if (!media || typeof media !== 'object') return '';
    if (media.streamHash) return `hash:${media.streamHash}:${media.fileIdx ?? ''}`;
    if (media.streamUrl) return `url:${media.streamUrl}`;
    if (media.playerPath) return `path:${media.playerPath}`;
    if (media.detailPath) return `detail:${media.detailPath}`;
    return `video:${media.videoId || media.metaId || ''}`;
}

export function estimatePositionMs(playback, nowMs = Date.now()) {
    const base = Number.isFinite(playback.positionMs) ? Math.max(0, playback.positionMs) : 0;
    if (playback.status !== 'playing') {
        return Math.round(base);
    }
    const elapsed = Math.max(0, nowMs - playback.updatedAtServerMs);
    const rate = Number.isFinite(playback.playbackRate) && playback.playbackRate > 0 ? playback.playbackRate : 1;
    return Math.round(base + elapsed * rate);
}
