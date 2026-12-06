import crypto from 'node:crypto';

// Unambiguous uppercase alphabet (omits 0, O, 1, I)
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 6;
export const MAX_ROOM_PEERS = 16;
export const BUFFER_SAFETY_TIMEOUT_MS = 15_000;
export const CHAT_MAX_LENGTH = 400;

export function generateRoomCode(existingRooms) {
    for (let attempt = 0; attempt < 32; attempt += 1) {
        let code = '';
        for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
            const idx = crypto.randomInt(0, ROOM_CODE_ALPHABET.length);
            code += ROOM_CODE_ALPHABET[idx];
        }
        if (!existingRooms || !existingRooms.has(code)) {
            return code;
        }
    }
    throw new Error('Failed to allocate unique room code');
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

export function sanitizeChat(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().slice(0, CHAT_MAX_LENGTH);
}

export function sanitizeMedia(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const playerPath = typeof raw.playerPath === 'string' ? raw.playerPath.trim().slice(0, 16384) : '';
    if (!playerPath) return null;
    return {
        playerPath,
        title: typeof raw.title === 'string' ? raw.title.trim().slice(0, 160) : 'Shared Stream',
        metaId: typeof raw.metaId === 'string' ? raw.metaId.slice(0, 128) : null,
        videoId: typeof raw.videoId === 'string' ? raw.videoId.slice(0, 128) : null,
        streamHash: typeof raw.streamHash === 'string' ? raw.streamHash.slice(0, 128) : null,
        streamName: typeof raw.streamName === 'string' ? raw.streamName.slice(0, 160) : null,
    };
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
