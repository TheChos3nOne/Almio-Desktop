// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const { useLocation } = require('react-router');
const { usePartySync } = require('./PartySyncContext');
const { buildSafeMediaPayload, getMediaIdentityKey } = require('./mediaSanitizer');
const {
    computeAdaptiveSyncThresholds,
    shouldReconcileSelfEcho,
    shouldAdoptHostInitialPlay,
} = require('./syncThresholds');

const SUPPRESS_OUTGOING_MS = 1500;
const HARD_SEEK_SUPPRESS_MS = 2500;
const GUEST_STARTUP_GRACE_MS = 4000;
const SEEK_DETECT_DELTA_MS = 2500;
const PAUSE_ALIGN_DIFF_MS = 150;
const HEARTBEAT_INTERVAL_MS = 1500;

const usePartySyncPlayer = ({ video, player, isCurrentStreamLoaded }) => {
    const partySync = usePartySync();
    const location = useLocation();
    const room = partySync?.room || null;
    const client = partySync?.client || null;
    const sendMediaChange = partySync?.sendMediaChange;
    const sendPlaybackEvent = partySync?.sendPlaybackEvent;
    const sendBufferState = partySync?.sendBufferState;
    const registerPlayerController = partySync?.registerPlayerController;
    const { setPaused, setTime, setPlaybackSpeed } = video;

    const suppressPauseUntilRef = React.useRef(0);
    const suppressSeekUntilRef = React.useRef(0);
    const suppressRateUntilRef = React.useRef(0);
    const prevPausedRef = React.useRef(null);
    const prevTimeRef = React.useRef(null);
    const prevTimeTsRef = React.useRef(0);
    const prevRateRef = React.useRef(null);
    const prevBufferingRef = React.useRef(false);
    const bufferTimerRef = React.useRef(null);
    const lastBroadcastPathRef = React.useRef(null);
    const lastAppliedSeqRef = React.useRef(null);
    const initialPlaySyncedPathRef = React.useRef(null);
    const lastTimeUpdateTsRef = React.useRef(Date.now());
    const pausedPositionRef = React.useRef(null);
    const guestStartupGuardUntilRef = React.useRef(0);
    const postLoadAlignTimersRef = React.useRef([]);
    const activeNudgeRateRef = React.useRef(null);
    const lastHardSeekAtRef = React.useRef(0);
    const pendingRemotePausedTargetRef = React.useRef(null);
    const startupGraceAppliedKeyRef = React.useRef(null);
    const prevIsHostRef = React.useRef(Boolean(room?.isHost));
    const roomMediaKey = React.useMemo(
        () => (room?.media ? (getMediaIdentityKey(room.media) || '__media__') : ''),
        [room?.media]
    );

    const clearPostLoadAlignTimers = React.useCallback(() => {
        postLoadAlignTimersRef.current.forEach((id) => clearTimeout(id));
        postLoadAlignTimersRef.current = [];
    }, []);

    const videoStateRef = React.useRef(video.state);
    videoStateRef.current = video.state;

    const roomRef = React.useRef(room);
    roomRef.current = room;

    const locationPath = `${location.pathname}${location.search}`;
    const streamLoaded = typeof isCurrentStreamLoaded === 'boolean'
        ? isCurrentStreamLoaded
        : (
            Boolean(video.state.manifest) &&
            video.state.loaded === true &&
            Number.isFinite(video.state.time)
        );
    const streamLoadedRef = React.useRef(streamLoaded);
    streamLoadedRef.current = streamLoaded;

    React.useEffect(() => {
        lastTimeUpdateTsRef.current = Date.now();
        pausedPositionRef.current = null;
    }, [video.state.time]);

    const isPauseSuppressed = () => Date.now() < suppressPauseUntilRef.current;
    const isSeekSuppressed = () => Date.now() < suppressSeekUntilRef.current;
    const isRateSuppressed = () => Date.now() < suppressRateUntilRef.current;

    const getLiveTimeMs = React.useCallback((forceExtrapolate = false) => {
        const state = videoStateRef.current;
        if (!Number.isFinite(state.time)) return 0;
        if ((state.paused === false || forceExtrapolate) && !state.buffering) {
            const extra = Math.min(1500, Math.max(0, Date.now() - lastTimeUpdateTsRef.current));
            const rate = Number.isFinite(state.playbackSpeed) && state.playbackSpeed > 0 ? state.playbackSpeed : 1;
            return Math.max(0, Math.round(state.time + extra * rate));
        }
        if (state.paused === true && Number.isFinite(pausedPositionRef.current)) {
            return pausedPositionRef.current;
        }
        return Math.max(0, Math.round(state.time));
    }, []);

    const applyRemotePlayback = React.useCallback((playback, seq, forceAlign = false) => {
        if (!playback || !client || !videoStateRef.current.manifest) return;

        // Do not pause a buffering peer on its own buffer consensus event; let MPV/HTMLVideo finish loading
        if (playback.status === 'buffering') {
            const currentRoom = roomRef.current;
            const selfPeer = currentRoom?.peers?.find((p) => p.id === currentRoom.selfId);
            if (selfPeer?.buffering) {
                return;
            }
        }

        const state = videoStateRef.current;
        const localTime = getLiveTimeMs();
        const targetMs = client.estimateTargetPositionMs(playback);
        const shouldBePaused = playback.status !== 'playing';
        const baseRate = Number.isFinite(playback.playbackRate) && playback.playbackRate > 0 ? playback.playbackRate : 1;
        const isHost = Boolean(roomRef.current?.isHost);
        const { hardSeekDriftMs, softRateDriftMs, hardSeekCooldownMs } = computeAdaptiveSyncThresholds(client.rttMs);

        if (shouldBePaused) {
            const shouldTogglePause = forceAlign
                ? state.paused !== true
                : (typeof state.paused === 'boolean' && state.paused !== true);
            if (shouldTogglePause) {
                suppressPauseUntilRef.current = Math.max(suppressPauseUntilRef.current, Date.now() + SUPPRESS_OUTGOING_MS);
                pendingRemotePausedTargetRef.current = { target: true, until: Date.now() + 4500 };
                setPaused(true);
                prevPausedRef.current = true;
            }
            const diff = Math.abs(localTime - playback.positionMs);
            if (diff > PAUSE_ALIGN_DIFF_MS || forceAlign) {
                suppressSeekUntilRef.current = Math.max(suppressSeekUntilRef.current, Date.now() + HARD_SEEK_SUPPRESS_MS);
                pausedPositionRef.current = null;
                lastHardSeekAtRef.current = Date.now();
                setTime(playback.positionMs);
                prevTimeRef.current = playback.positionMs;
                prevTimeTsRef.current = Date.now();
            }
            activeNudgeRateRef.current = null;
            if (typeof state.playbackSpeed === 'number' && Math.abs(state.playbackSpeed - baseRate) > 0.01) {
                suppressRateUntilRef.current = Math.max(suppressRateUntilRef.current, Date.now() + SUPPRESS_OUTGOING_MS);
                setPlaybackSpeed(baseRate);
                prevRateRef.current = baseRate;
            }
            if (seq) {
                lastAppliedSeqRef.current = seq;
            }
            return;
        }

        // Playing: drift correction (seek BEFORE unpausing so playback starts aligned)
        const driftMs = localTime - targetMs;
        const absDrift = Math.abs(driftMs);
        const nowMs = Date.now();
        const allowHardSeek = forceAlign || (nowMs - lastHardSeekAtRef.current) >= hardSeekCooldownMs;

        if (forceAlign || (absDrift >= hardSeekDriftMs && allowHardSeek)) {
            suppressSeekUntilRef.current = Math.max(suppressSeekUntilRef.current, nowMs + HARD_SEEK_SUPPRESS_MS);
            pausedPositionRef.current = null;
            lastHardSeekAtRef.current = nowMs;
            setTime(targetMs);
            prevTimeRef.current = targetMs;
            prevTimeTsRef.current = nowMs;
            activeNudgeRateRef.current = null;
            if (typeof state.playbackSpeed === 'number' && Math.abs(state.playbackSpeed - baseRate) > 0.01) {
                suppressRateUntilRef.current = Math.max(suppressRateUntilRef.current, nowMs + SUPPRESS_OUTGOING_MS);
                setPlaybackSpeed(baseRate);
                prevRateRef.current = baseRate;
            }
        } else if (!isHost && driftMs <= -softRateDriftMs && typeof state.playbackSpeed === 'number') {
            const mag = Math.min(0.08, Math.max(0.04, absDrift / 8000));
            const adjustedRate = Math.min(4, Number((baseRate + mag).toFixed(2)));
            activeNudgeRateRef.current = adjustedRate;
            if (Math.abs(state.playbackSpeed - adjustedRate) > 0.01) {
                suppressRateUntilRef.current = Math.max(suppressRateUntilRef.current, Date.now() + SUPPRESS_OUTGOING_MS);
                setPlaybackSpeed(adjustedRate);
                prevRateRef.current = adjustedRate;
            }
        } else {
            activeNudgeRateRef.current = null;
            if (typeof state.playbackSpeed === 'number' && Math.abs(state.playbackSpeed - baseRate) > 0.01) {
                suppressRateUntilRef.current = Math.max(suppressRateUntilRef.current, Date.now() + SUPPRESS_OUTGOING_MS);
                setPlaybackSpeed(baseRate);
                prevRateRef.current = baseRate;
            }
        }

        const shouldUnpause = forceAlign
            ? state.paused !== false
            : (typeof state.paused === 'boolean' && state.paused !== false);
        if (shouldUnpause) {
            suppressPauseUntilRef.current = Math.max(suppressPauseUntilRef.current, Date.now() + SUPPRESS_OUTGOING_MS);
            pendingRemotePausedTargetRef.current = { target: false, until: Date.now() + 4500 };
            setPaused(false);
            prevPausedRef.current = false;
        }

        if (seq) {
            lastAppliedSeqRef.current = seq;
        }
    }, [client, setPaused, setTime, setPlaybackSpeed, getLiveTimeMs]);

    // Register player snapshot + manual sync controller for PartySyncDrawer
    React.useEffect(() => {
        if (!registerPlayerController) return undefined;
        registerPlayerController({
            getPlaybackSnapshot: () => {
                const state = videoStateRef.current;
                return {
                    positionMs: getLiveTimeMs(),
                    status: state.paused === false ? 'playing' : 'paused',
                    playbackRate: Number.isFinite(state.playbackSpeed) && state.playbackSpeed > 0 ? state.playbackSpeed : 1,
                };
            },
            syncToHost: () => {
                const latestRoom = client?.room || roomRef.current;
                if (!latestRoom?.playback) return;
                applyRemotePlayback(latestRoom.playback, latestRoom.seq, true);
            },
        });
        return () => {
            registerPlayerController(null);
        };
    }, [registerPlayerController, client, getLiveTimeMs, applyRemotePlayback]);

    // Reset transient sync tracking when leaving room or switching stream path
    React.useEffect(() => {
        prevPausedRef.current = null;
        prevTimeRef.current = null;
        prevTimeTsRef.current = 0;
        prevRateRef.current = null;
        lastAppliedSeqRef.current = null;
        initialPlaySyncedPathRef.current = null;
        pausedPositionRef.current = null;
        pendingRemotePausedTargetRef.current = null;
        lastHardSeekAtRef.current = 0;
        guestStartupGuardUntilRef.current = 0;
        clearPostLoadAlignTimers();
        if (!room?.code) {
            if (activeNudgeRateRef.current !== null && videoStateRef.current.manifest) {
                suppressRateUntilRef.current = Math.max(suppressRateUntilRef.current, Date.now() + SUPPRESS_OUTGOING_MS);
                setPlaybackSpeed(1);
                prevRateRef.current = 1;
            }
            activeNudgeRateRef.current = null;
            lastBroadcastPathRef.current = null;
            startupGraceAppliedKeyRef.current = null;
            clearTimeout(bufferTimerRef.current);
            prevBufferingRef.current = false;
        } else {
            activeNudgeRateRef.current = null;
            if (!roomMediaKey) {
                lastBroadcastPathRef.current = null;
                startupGraceAppliedKeyRef.current = null;
            }
        }
    }, [room?.code, roomMediaKey, locationPath, clearPostLoadAlignTimers, setPlaybackSpeed]);

    // Re-align cleanly after WebSocket reconnects or if role flips from host to guest mid-stream
    React.useEffect(() => {
        const isHostNow = Boolean(room?.isHost);
        if (prevIsHostRef.current && !isHostNow) {
            lastAppliedSeqRef.current = null;
        }
        prevIsHostRef.current = isHostNow;
    }, [room?.isHost]);

    React.useEffect(() => {
        if (!client) return undefined;
        const onRoomJoined = (rejoinedRoom) => {
            lastAppliedSeqRef.current = null;
            pausedPositionRef.current = null;
            const targetRoom = rejoinedRoom || client.room || roomRef.current;
            if (
                targetRoom?.playback &&
                streamLoadedRef.current &&
                videoStateRef.current.manifest &&
                Number.isFinite(videoStateRef.current.time)
            ) {
                const localPaused = videoStateRef.current.paused;
                const remotePaused = targetRoom.playback.status !== 'playing';
                if (!targetRoom.isHost || (typeof localPaused === 'boolean' && localPaused !== remotePaused)) {
                    applyRemotePlayback(targetRoom.playback, targetRoom.seq, !targetRoom.isHost);
                }
            }
        };
        const onPlaybackRejected = () => {
            const latestRoom = client.room || roomRef.current;
            if (latestRoom?.playback && videoStateRef.current.manifest) {
                applyRemotePlayback(latestRoom.playback, latestRoom.seq, true);
            }
        };
        client.on('roomJoined', onRoomJoined);
        client.on('playbackRejected', onPlaybackRejected);
        return () => {
            client.off('roomJoined', onRoomJoined);
            client.off('playbackRejected', onPlaybackRejected);
        };
    }, [client, applyRemotePlayback]);

    React.useEffect(() => {
        if (!streamLoaded || !room?.code) {
            clearPostLoadAlignTimers();
        }
        return () => {
            clearPostLoadAlignTimers();
        };
    }, [streamLoaded, room?.code, locationPath, clearPostLoadAlignTimers]);

    // 1. Host broadcasts sanitized media metadata to room (and live state if already playing)
    React.useEffect(() => {
        if (!room?.code || !room.isHost || !locationPath.startsWith('/player/') || !sendMediaChange) return;
        if (!player?.selected) return;

        const mediaPayload = buildSafeMediaPayload({ player, locationPath });
        const mediaKey = getMediaIdentityKey(mediaPayload);
        if (!mediaPayload || !mediaKey) return;

        const key = `${room.code}:${mediaKey}`;
        if (lastBroadcastPathRef.current === key) return;
        lastBroadcastPathRef.current = key;

        if (streamLoaded) {
            mediaPayload.initialStatus = videoStateRef.current.paused === false ? 'playing' : 'paused';
            mediaPayload.initialPositionMs = getLiveTimeMs();
            mediaPayload.initialPlaybackRate = videoStateRef.current.playbackSpeed || 1;
        }
        sendMediaChange(mediaPayload);
    }, [room?.code, room?.isHost, locationPath, player?.selected, player?.title, streamLoaded, getLiveTimeMs, sendMediaChange]);

    // 2. Apply incoming room_state playback changes (deduplicated by seq, never echo own events)
    React.useEffect(() => {
        const currentRoom = roomRef.current;
        if (!currentRoom?.playback || !streamLoaded) return;

        const seq = currentRoom.seq || 0;
        if (lastAppliedSeqRef.current === seq) return;

        const isInitialApply = lastAppliedSeqRef.current === null;
        lastAppliedSeqRef.current = seq;

        const eventKind = currentRoom.lastEventKind;
        if (eventKind === 'options') return;
        const membershipEvent =
            eventKind === 'peer_joined' ||
            eventKind === 'peer_left' ||
            eventKind === 'host_changed';
        if (currentRoom.isHost && (eventKind === 'room_created' || membershipEvent)) return;
        if (!currentRoom.isHost && !isInitialApply && membershipEvent) return;
        const latestPlayback = client?.room?.playback || currentRoom.playback;
        if (
            currentRoom.lastActorId &&
            currentRoom.lastActorId === currentRoom.selfId &&
            eventKind !== 'force_sync' &&
            eventKind !== 'buffer_ready'
        ) {
            const pendingOps = client?.hasPendingPlaybackOps?.() || false;
            const localPaused = videoStateRef.current.paused;
            const remotePaused = latestPlayback.status !== 'playing';
            if (!shouldReconcileSelfEcho({
                isHost: currentRoom.isHost,
                eventKind,
                hasPendingOps: pendingOps,
                localPaused,
                remotePaused,
            })) {
                return;
            }
        }

        const startupKey = `${currentRoom.code}:${locationPath}`;
        if (isInitialApply && !currentRoom.isHost && startupGraceAppliedKeyRef.current !== startupKey) {
            startupGraceAppliedKeyRef.current = startupKey;
            const graceUntil = Date.now() + GUEST_STARTUP_GRACE_MS;
            guestStartupGuardUntilRef.current = graceUntil;
            suppressPauseUntilRef.current = Math.max(suppressPauseUntilRef.current, graceUntil);
            suppressSeekUntilRef.current = Math.max(suppressSeekUntilRef.current, graceUntil);
            suppressRateUntilRef.current = Math.max(suppressRateUntilRef.current, graceUntil);
            applyRemotePlayback(latestPlayback, seq, true);
            clearPostLoadAlignTimers();
            postLoadAlignTimersRef.current = [1500, 3500].map((delayMs) => setTimeout(() => {
                const refreshedRoom = client?.room || roomRef.current;
                if (!refreshedRoom || refreshedRoom.isHost || !refreshedRoom.playback) return;
                applyRemotePlayback(
                    refreshedRoom.playback,
                    refreshedRoom.seq,
                    refreshedRoom.playback.status !== 'playing'
                );
            }, delayMs));
            return;
        }

        applyRemotePlayback(
            latestPlayback,
            seq,
            isInitialApply || eventKind === 'force_sync'
        );
    }, [room?.code, room?.seq, room?.isHost, locationPath, streamLoaded, client, applyRemotePlayback, clearPostLoadAlignTimers]);

    // 2b. Host initial-play adoption: let Host's stream start playing naturally and broadcast initial play position
    React.useEffect(() => {
        if (
            !sendPlaybackEvent ||
            !shouldAdoptHostInitialPlay({
                isHost: room?.isHost,
                streamLoaded,
                localPaused: video.state.paused,
                roomPlaybackStatus: room?.playback?.status,
                lastEventKind: room?.lastEventKind,
                alreadySynced: initialPlaySyncedPathRef.current === locationPath,
            })
        ) {
            return;
        }
        initialPlaySyncedPathRef.current = locationPath;
        sendPlaybackEvent('play', getLiveTimeMs(), videoStateRef.current.playbackSpeed || 1);
    }, [
        room?.code,
        room?.isHost,
        room?.playback?.status,
        room?.lastEventKind,
        locationPath,
        streamLoaded,
        video.state.paused,
        getLiveTimeMs,
        sendPlaybackEvent,
    ]);

    // 3. Apply lightweight host heartbeats for drift correction
    React.useEffect(() => {
        if (!client) return undefined;
        const onSyncTick = (playback, seq) => {
            const currentRoom = roomRef.current;
            if (!currentRoom || currentRoom.isHost || !streamLoaded) return;
            applyRemotePlayback(playback, seq, false);
        };
        client.on('syncTick', onSyncTick);
        return () => {
            client.off('syncTick', onSyncTick);
        };
    }, [client, room?.code, room?.isHost, streamLoaded, applyRemotePlayback]);

    // 4. Outbound pause / play changes
    React.useEffect(() => {
        if (!room || !streamLoaded || !sendPlaybackEvent || typeof video.state.paused !== 'boolean') {
            prevPausedRef.current = video.state.paused;
            return;
        }
        if (!room.isHost && video.state.paused === false && Date.now() < guestStartupGuardUntilRef.current) {
            const latestRoom = client?.room || roomRef.current;
            if (latestRoom?.playback && latestRoom.playback.status !== 'playing') {
                prevPausedRef.current = true;
                applyRemotePlayback(latestRoom.playback, latestRoom.seq, true);
                return;
            }
        }
        if (prevPausedRef.current === null) {
            prevPausedRef.current = video.state.paused;
            return;
        }
        if (prevPausedRef.current === video.state.paused) return;

        prevPausedRef.current = video.state.paused;
        const pendingTarget = pendingRemotePausedTargetRef.current;
        if (pendingTarget) {
            if (Date.now() < pendingTarget.until && video.state.paused === pendingTarget.target) {
                pendingRemotePausedTargetRef.current = null;
                suppressPauseUntilRef.current = 0;
                return;
            }
            if (Date.now() >= pendingTarget.until) {
                pendingRemotePausedTargetRef.current = null;
            }
        }
        if (isPauseSuppressed()) return;
        if (room.hostOnlyControl && !room.isHost) {
            const latestRoom = client?.room || roomRef.current;
            if (latestRoom?.playback) {
                applyRemotePlayback(latestRoom.playback, latestRoom.seq, true);
            }
            return;
        }

        if (video.state.paused) {
            const posMs = getLiveTimeMs(true);
            pausedPositionRef.current = posMs;
            sendPlaybackEvent('pause', posMs, videoStateRef.current.playbackSpeed || 1);
        } else {
            const posMs = Number.isFinite(pausedPositionRef.current)
                ? pausedPositionRef.current
                : getLiveTimeMs(false);
            pausedPositionRef.current = null;
            lastTimeUpdateTsRef.current = Date.now();
            sendPlaybackEvent('play', posMs, videoStateRef.current.playbackSpeed || 1);
        }
    }, [room?.code, room?.isHost, room?.hostOnlyControl, streamLoaded, video.state.paused, client, applyRemotePlayback, getLiveTimeMs, sendPlaybackEvent]);

    // 5. Outbound manual seek detection
    React.useEffect(() => {
        const currentTime = video.state.time;
        if (!room || !streamLoaded || !sendPlaybackEvent || !Number.isFinite(currentTime)) {
            prevTimeRef.current = currentTime;
            prevTimeTsRef.current = Date.now();
            return;
        }

        const now = Date.now();
        const prevTime = prevTimeRef.current;
        const prevTs = prevTimeTsRef.current;
        prevTimeRef.current = currentTime;
        prevTimeTsRef.current = now;

        if (!Number.isFinite(prevTime) || !prevTs) return;
        if (isSeekSuppressed()) return;

        const wallDelta = Math.max(0, now - prevTs);
        const rate = video.state.playbackSpeed || 1;
        const expectedDelta = video.state.paused ? 0 : wallDelta * rate;
        const jumpDelta = Math.abs((currentTime - prevTime) - expectedDelta);

        if (jumpDelta >= SEEK_DETECT_DELTA_MS) {
            if (room.hostOnlyControl && !room.isHost) {
                const latestRoom = client?.room || roomRef.current;
                if (latestRoom?.playback) {
                    applyRemotePlayback(latestRoom.playback, latestRoom.seq, true);
                }
                return;
            }
            sendPlaybackEvent('seek', getLiveTimeMs(), rate);
        }
    }, [room?.code, room?.isHost, room?.hostOnlyControl, streamLoaded, video.state.time, video.state.paused, video.state.playbackSpeed, client, applyRemotePlayback, getLiveTimeMs, sendPlaybackEvent]);

    // 6. Outbound playback rate changes (only explicit changes when not nudged by drift control)
    React.useEffect(() => {
        const rate = video.state.playbackSpeed;
        if (!room || !streamLoaded || !sendPlaybackEvent || typeof rate !== 'number') {
            prevRateRef.current = rate;
            return;
        }
        if (prevRateRef.current === null) {
            prevRateRef.current = rate;
            return;
        }
        if (Math.abs(prevRateRef.current - rate) < 0.01) return;
        prevRateRef.current = rate;

        if (activeNudgeRateRef.current !== null && Math.abs(rate - activeNudgeRateRef.current) < 0.01) return;
        if (isRateSuppressed()) return;
        if (room.hostOnlyControl && !room.isHost) {
            const latestRoom = client?.room || roomRef.current;
            if (latestRoom?.playback) {
                applyRemotePlayback(latestRoom.playback, latestRoom.seq, true);
            }
            return;
        }

        activeNudgeRateRef.current = null;
        sendPlaybackEvent('rate', getLiveTimeMs(), rate);
    }, [room?.code, room?.isHost, room?.hostOnlyControl, streamLoaded, video.state.playbackSpeed, client, applyRemotePlayback, getLiveTimeMs, sendPlaybackEvent]);

    // 7. Outbound buffering state (only in 2+ peer active playback; debounced true, immediate false)
    React.useEffect(() => {
        const isBuffering = Boolean(video.state.buffering);
        const peerCount = room?.peers?.length || 0;
        if (!room || !streamLoaded || !sendBufferState) {
            clearTimeout(bufferTimerRef.current);
            if (prevBufferingRef.current && sendBufferState && room) {
                prevBufferingRef.current = false;
                sendBufferState(false, getLiveTimeMs());
            } else {
                prevBufferingRef.current = false;
            }
            return undefined;
        }

        if (isBuffering) {
            if (prevBufferingRef.current || peerCount < 2 || room.playback?.status !== 'playing') {
                return undefined;
            }
            clearTimeout(bufferTimerRef.current);
            const { bufferDebounceMs } = computeAdaptiveSyncThresholds(client?.rttMs);
            bufferTimerRef.current = setTimeout(() => {
                prevBufferingRef.current = true;
                sendBufferState(true, getLiveTimeMs());
            }, bufferDebounceMs);
        } else {
            clearTimeout(bufferTimerRef.current);
            if (prevBufferingRef.current) {
                prevBufferingRef.current = false;
                sendBufferState(false, getLiveTimeMs());
            }
        }

        return () => {
            clearTimeout(bufferTimerRef.current);
        };
    }, [room?.code, room?.peers?.length, room?.playback?.status, streamLoaded, video.state.buffering, getLiveTimeMs, sendBufferState]);

    // 8. Host heartbeat every 2.5s while playing
    React.useEffect(() => {
        if (
            !room?.code ||
            !room.isHost ||
            !streamLoaded ||
            !sendPlaybackEvent ||
            video.state.paused !== false ||
            room.playback?.status !== 'playing'
        ) {
            return undefined;
        }
        const interval = setInterval(() => {
            const state = videoStateRef.current;
            if (!state.paused && Number.isFinite(state.time)) {
                const safeRate = activeNudgeRateRef.current !== null
                    ? (roomRef.current?.playback?.playbackRate || 1)
                    : (state.playbackSpeed || 1);
                sendPlaybackEvent('heartbeat', getLiveTimeMs(), safeRate);
            }
        }, HEARTBEAT_INTERVAL_MS);
        return () => clearInterval(interval);
    }, [room?.code, room?.isHost, room?.playback?.status, streamLoaded, video.state.paused, getLiveTimeMs, sendPlaybackEvent]);
};

module.exports = usePartySyncPlayer;
