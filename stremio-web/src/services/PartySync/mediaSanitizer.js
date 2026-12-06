// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const CINEMETA_MANIFEST = 'https://v3-cinemeta.strem.io/manifest.json';

const DEBRID_OR_PRIVATE_URL_RE =
    /(?:real-?debrid|alldebrid|premiumize|debrid-?link|torbox|offcloud|easydebrid|put\.io|easynews|\/resolve\/|\/debrid\/|[?&](?:api[_-]?key|token|auth|key|pass|password|rd|ad|pm|tb)=|(?:realdebrid|alldebrid|premiumize|debridlink|torbox|offcloud|easydebrid)=)/i;

function isDebridOrPrivateUrl(raw) {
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

function extractTorrentFromUrl(raw) {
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

function getMediaIdentityKey(media) {
    if (!media || typeof media !== 'object') return '';
    if (media.streamHash) return `hash:${media.streamHash}:${media.fileIdx ?? ''}`;
    if (media.streamUrl) return `url:${media.streamUrl}`;
    if (media.playerPath) return `path:${media.playerPath}`;
    if (media.detailPath) return `detail:${media.detailPath}`;
    return `video:${media.videoId || media.metaId || ''}`;
}

function buildCleanPlayerPath(encodedStream, media) {
    if (!encodedStream || typeof encodedStream !== 'string') return null;
    const encoded = encodeURIComponent(encodedStream);
    if (media?.contentType && media?.metaId && media?.videoId) {
        return `/player/${encoded}/${encodeURIComponent(CINEMETA_MANIFEST)}/${encodeURIComponent(CINEMETA_MANIFEST)}/${encodeURIComponent(media.contentType)}/${encodeURIComponent(media.metaId)}/${encodeURIComponent(media.videoId)}`;
    }
    return `/player/${encoded}`;
}

function buildSafeMediaPayload({ player, locationPath }) {
    const selected = player?.selected || null;
    if (!selected) return null;

    const stream = selected.stream || {};
    const contentType = selected.metaRequest?.path?.type || selected.streamRequest?.path?.type || null;
    const metaId = selected.metaRequest?.path?.id || null;
    const videoId = selected.streamRequest?.path?.id || null;
    const detailPath = contentType && metaId
        ? `/detail/${encodeURIComponent(contentType)}/${encodeURIComponent(metaId)}${videoId ? `/${encodeURIComponent(videoId)}` : ''}`
        : null;

    const rawUrl = typeof stream.url === 'string' && stream.url.trim() ? stream.url.trim() : null;
    const fromUrl = extractTorrentFromUrl(rawUrl || '');
    const directHash = typeof stream.infoHash === 'string' && /^[a-f0-9]{40}$/i.test(stream.infoHash.trim())
        ? stream.infoHash.trim().toLowerCase()
        : null;
    const streamHash = directHash || fromUrl.infoHash || null;
    const explicitFileIdx = Number.isInteger(stream.fileIdx) && stream.fileIdx >= 0 ? stream.fileIdx : null;
    const fileIdx = explicitFileIdx ?? fromUrl.fileIdx ?? null;

    const rawAddonBase = typeof selected.streamRequest?.base === 'string' ? selected.streamRequest.base : '';
    const isDebridSanitized = Boolean(
        (rawUrl && isDebridOrPrivateUrl(rawUrl)) ||
        (rawAddonBase && isDebridOrPrivateUrl(rawAddonBase)) ||
        (locationPath && isDebridOrPrivateUrl(locationPath))
    );
    const streamUrl = !streamHash && rawUrl && !isDebridOrPrivateUrl(rawUrl) ? rawUrl : null;

    if (!streamHash && !streamUrl && !detailPath) {
        return null;
    }

    return {
        playerPath: null,
        title: player?.title || stream.title || 'Shared Stream',
        contentType,
        metaId,
        videoId,
        streamHash,
        fileIdx,
        fileName: stream.behaviorHints?.filename || null,
        streamUrl,
        streamName: stream.name || null,
        detailPath,
        isDebridSanitized,
    };
}

async function buildGuestNavigationTarget(media, encodeStream) {
    if (!media || typeof media !== 'object') return null;
    const title = media.title || 'host stream';

    if (media.streamHash && typeof encodeStream === 'function') {
        const cleanStream = {
            infoHash: media.streamHash,
            ...(Number.isInteger(media.fileIdx) && media.fileIdx >= 0 ? { fileIdx: media.fileIdx } : {}),
            title,
            ...(media.fileName ? { behaviorHints: { filename: media.fileName } } : {}),
        };
        const encoded = await encodeStream(cleanStream);
        const path = buildCleanPlayerPath(encoded, media);
        if (path) {
            return {
                path,
                isDetailFallback: false,
                toastMessage: media.isDebridSanitized
                    ? `Loading ${title} via P2P match…`
                    : `Loading ${title}…`,
            };
        }
    }

    if (media.streamUrl && typeof encodeStream === 'function') {
        const cleanStream = {
            url: media.streamUrl,
            title,
        };
        const encoded = await encodeStream(cleanStream);
        const path = buildCleanPlayerPath(encoded, media);
        if (path) {
            return {
                path,
                isDetailFallback: false,
                toastMessage: `Loading ${title}…`,
            };
        }
    }

    if (typeof media.playerPath === 'string' && media.playerPath.startsWith('/player/')) {
        return {
            path: media.playerPath,
            isDetailFallback: false,
            toastMessage: `Loading ${title}…`,
        };
    }

    if (typeof media.detailPath === 'string' && (media.detailPath.startsWith('/detail/') || media.detailPath.startsWith('/metadetails/'))) {
        return {
            path: media.detailPath,
            isDetailFallback: true,
            toastMessage: 'Host started a Debrid/private stream — pick your own stream to sync',
        };
    }

    return null;
}

module.exports = {
    isDebridOrPrivateUrl,
    extractTorrentFromUrl,
    getMediaIdentityKey,
    buildCleanPlayerPath,
    buildSafeMediaPayload,
    buildGuestNavigationTarget,
};
