// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const BASE_HARD_SEEK_DRIFT_MS = 1000;
const BASE_SOFT_RATE_DRIFT_MS = 120;
const BASE_HARD_SEEK_COOLDOWN_MS = 4000;
const BASE_BUFFER_DEBOUNCE_MS = 450;
const BASE_PENDING_OP_TIMEOUT_MS = 2500;

const computeAdaptiveSyncThresholds = (rttMs) => {
    const safeRtt = Number.isFinite(rttMs) && rttMs > 0 ? Math.min(rttMs, 3000) : 0;
    const extraOneWay = Math.max(0, safeRtt / 2 - 100);
    return {
        hardSeekDriftMs: Math.min(3000, Math.round(BASE_HARD_SEEK_DRIFT_MS + extraOneWay * 3)),
        softRateDriftMs: Math.min(600, Math.round(BASE_SOFT_RATE_DRIFT_MS + extraOneWay)),
        hardSeekCooldownMs: Math.min(10000, Math.round(BASE_HARD_SEEK_COOLDOWN_MS + extraOneWay * 6)),
        bufferDebounceMs: Math.min(1500, Math.round(BASE_BUFFER_DEBOUNCE_MS + extraOneWay * 2)),
    };
};

const computePendingOpTimeoutMs = (rttMs) => {
    const safeRtt = Number.isFinite(rttMs) && rttMs > 0 ? Math.min(rttMs, 3000) : 0;
    return Math.min(8000, Math.max(BASE_PENDING_OP_TIMEOUT_MS, Math.round(safeRtt * 3 + 1200)));
};

const shouldReconcileSelfEcho = ({ isHost, eventKind, hasPendingOps, localPaused, remotePaused }) => {
    if (hasPendingOps || typeof localPaused !== 'boolean' || localPaused === remotePaused) {
        return false;
    }
    if (isHost && eventKind === 'media_change') {
        return false;
    }
    return true;
};

const shouldAdoptHostInitialPlay = ({
    isHost,
    streamLoaded,
    localPaused,
    roomPlaybackStatus,
    lastEventKind,
    alreadySynced,
}) => {
    if (!isHost || !streamLoaded || localPaused !== false || roomPlaybackStatus !== 'paused' || alreadySynced) {
        return false;
    }
    return lastEventKind === 'media_change' || lastEventKind === 'room_created';
};

const shouldReportPlaybackTime = ({ isCurrentStreamLoaded, seeking, livePlayback, time, duration }) => {
    if (!isCurrentStreamLoaded || seeking || typeof time !== 'number' || !Number.isFinite(time)) {
        return false;
    }
    if (!livePlayback && (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0)) {
        return false;
    }
    return true;
};

module.exports = {
    BASE_HARD_SEEK_DRIFT_MS,
    BASE_SOFT_RATE_DRIFT_MS,
    BASE_HARD_SEEK_COOLDOWN_MS,
    BASE_BUFFER_DEBOUNCE_MS,
    BASE_PENDING_OP_TIMEOUT_MS,
    computeAdaptiveSyncThresholds,
    computePendingOpTimeoutMs,
    shouldReconcileSelfEcho,
    shouldAdoptHostInitialPlay,
    shouldReportPlaybackTime,
};
