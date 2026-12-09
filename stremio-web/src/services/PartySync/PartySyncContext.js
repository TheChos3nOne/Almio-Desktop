// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const { useLocation, useNavigate } = require('react-router');
const { useCore } = require('stremio/core');
const useToast = require('stremio/common/Toast/useToast');
const PartySyncClient = require('./PartySyncClient');
const { buildGuestNavigationTarget, getMediaIdentityKey } = require('./mediaSanitizer');

const PartySyncContext = React.createContext(null);

const PLAYBACK_ACTION_KINDS = ['play', 'pause', 'seek', 'rate'];
const ROOM_NOTICE_KINDS = [
    'peer_joined',
    'peer_left',
    'host_changed',
    'media_change',
    'media_cleared',
    'buffering',
    'buffer_ready',
    'force_sync',
    'options',
];

function formatMediaTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0:00';
    const totalSec = Math.floor(ms / 1000);
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

function formatChatTime(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
        return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
        return '';
    }
}

function playJoinChime() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const notes = [
            { freq: 523.25, start: 0.0, dur: 0.11 },
            { freq: 659.25, start: 0.09, dur: 0.16 },
        ];
        notes.forEach(({ freq, start, dur }) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + start);
            gain.gain.setValueAtTime(0.0001, now + start);
            gain.gain.linearRampToValueAtTime(0.12, now + start + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + start);
            osc.stop(now + start + dur + 0.02);
        });
        setTimeout(() => {
            ctx.close().catch(() => {});
        }, 500);
    } catch {
        // Ignore audio playback failures when autoplay is blocked
    }
}

const PartySyncProvider = ({ children }) => {
    const client = React.useMemo(() => new PartySyncClient(), []);
    const core = useCore();
    const navigate = useNavigate();
    const location = useLocation();
    const toast = useToast();

    const [connected, setConnected] = React.useState(client.connected);
    const [connecting, setConnecting] = React.useState(client.connecting);
    const [serverUrl, setServerUrlState] = React.useState(client.serverUrl);
    const [displayName, setDisplayNameState] = React.useState(client.displayName);
    const [room, setRoom] = React.useState(client.room);
    const [error, setError] = React.useState(null);
    const [drawerOpen, setDrawerOpen] = React.useState(false);
    const [chatPopupOpen, setChatPopupOpen] = React.useState(false);
    const [chatMessages, setChatMessages] = React.useState([]);
    const [unreadChatCount, setUnreadChatCount] = React.useState(0);
    const [playerPopups, setPlayerPopups] = React.useState([]);
    const [rttMs, setRttMs] = React.useState(client.rttMs);

    const drawerOpenRef = React.useRef(drawerOpen);
    drawerOpenRef.current = drawerOpen;
    const chatPopupOpenRef = React.useRef(chatPopupOpen);
    chatPopupOpenRef.current = chatPopupOpen;

    const popupTimersRef = React.useRef([]);
    const popupSeqRef = React.useRef(0);

    const clearPlayerPopups = React.useCallback(() => {
        popupTimersRef.current.forEach((id) => clearTimeout(id));
        popupTimersRef.current = [];
        setPlayerPopups([]);
    }, []);

    const pushPlayerPopup = React.useCallback(({ kind = 'notice', title, message, timeLabel = '', timeout = 3000 }) => {
        if (!message) return;
        const id = `popup-${Date.now()}-${++popupSeqRef.current}`;
        setPlayerPopups((prev) => prev.concat({ id, kind, title: title || 'PartySync', message, timeLabel }).slice(-3));
        const timerId = setTimeout(() => {
            popupTimersRef.current = popupTimersRef.current.filter((t) => t !== timerId);
            setPlayerPopups((prev) => prev.filter((item) => item.id !== id));
        }, timeout);
        popupTimersRef.current.push(timerId);
    }, []);

    const locationPathRef = React.useRef(`${location.pathname}${location.search}`);
    locationPathRef.current = `${location.pathname}${location.search}`;
    const lastNonPlayerPathRef = React.useRef(
        location.pathname.startsWith('/player/') ? '/' : (`${location.pathname}${location.search}` || '/')
    );
    const prevLocationPathRef = React.useRef(`${location.pathname}${location.search}`);

    React.useEffect(() => {
        const currentPath = `${location.pathname}${location.search}`;
        const prevPath = prevLocationPathRef.current;
        if (!location.pathname.startsWith('/player/')) {
            lastNonPlayerPathRef.current = currentPath || '/';
        }
        if (prevPath.startsWith('/player/') && !location.pathname.startsWith('/player/')) {
            setChatPopupOpen(false);
            if (client.room?.isHost && client.room?.media) {
                client.sendMediaChange(null);
            }
        }
        prevLocationPathRef.current = currentPath;
    }, [client, location.pathname, location.search]);

    const lastAutoNavigatedKeyRef = React.useRef(null);
    const navigationSeqRef = React.useRef(0);
    const playerControllerRef = React.useRef(null);
    const coreRef = React.useRef(core);
    coreRef.current = core;
    const navigateRef = React.useRef(navigate);
    navigateRef.current = navigate;
    const toastRef = React.useRef(toast);
    toastRef.current = toast;

    const navigateGuestToMedia = React.useCallback((media, forceNavigate = false) => {
        const mediaKey = getMediaIdentityKey(media);
        if (!mediaKey) return Promise.resolve(false);
        if (!forceNavigate && lastAutoNavigatedKeyRef.current === mediaKey) {
            return Promise.resolve(false);
        }

        const seq = navigationSeqRef.current + 1;
        navigationSeqRef.current = seq;
        const encodeStream = (stream) => coreRef.current.transport.encodeStream(stream);

        return buildGuestNavigationTarget(media, encodeStream)
            .then((target) => {
                if (navigationSeqRef.current !== seq) return false;
                if (!target?.path) return false;
                if (forceNavigate && target.isDetailFallback && locationPathRef.current.startsWith('/player/')) {
                    return false;
                }
                lastAutoNavigatedKeyRef.current = mediaKey;
                if (target.path === locationPathRef.current) {
                    return false;
                }
                toastRef.current?.show({
                    type: target.isDetailFallback ? 'info' : 'success',
                    title: 'PartySync',
                    message: target.toastMessage || `Loading ${media.title || 'host stream'}…`,
                    timeout: target.isDetailFallback ? 4200 : 3000,
                });
                navigateRef.current(target.path);
                return true;
            })
            .catch((err) => {
                console.warn('[PartySync] Failed to build guest navigation target', err);
                return false;
            });
    }, []);

    const registerPlayerController = React.useCallback((controller) => {
        playerControllerRef.current = controller;
    }, []);

    React.useEffect(() => {
        if (drawerOpen || chatPopupOpen) {
            setUnreadChatCount(0);
        }
    }, [drawerOpen, chatPopupOpen]);

    React.useEffect(() => {
        const onConnectionState = () => {
            setConnected(client.connected);
            setConnecting(client.connecting);
        };
        const onConfigChanged = () => {
            setServerUrlState(client.serverUrl);
            setDisplayNameState(client.displayName);
        };
        const onClockSync = ({ rttMs: nextRtt }) => {
            setRttMs(nextRtt);
        };
        const onError = (message) => {
            setError(message);
            toastRef.current?.show({
                type: 'error',
                title: 'PartySync',
                message,
                timeout: 4000,
            });
        };
        const onRoomChanged = (nextRoom, notice) => {
            setRoom(nextRoom);
            if (nextRoom) {
                setError(null);
            } else {
                setChatPopupOpen(false);
                setChatMessages([]);
                setUnreadChatCount(0);
                clearPlayerPopups();
                lastAutoNavigatedKeyRef.current = null;
                navigationSeqRef.current += 1;
            }

            if (notice?.kind === 'peer_joined' && nextRoom && notice.actorId !== nextRoom.selfId) {
                playJoinChime();
            }

            if (notice?.text && nextRoom) {
                const isPlaybackAction = PLAYBACK_ACTION_KINDS.includes(notice.kind);
                const isOtherRoomNotice = ROOM_NOTICE_KINDS.includes(notice.kind) && notice.actorId !== nextRoom.selfId;
                if (isPlaybackAction || isOtherRoomNotice) {
                    const popupMessage = notice.kind === 'seek' && Number.isFinite(nextRoom.playback?.positionMs)
                        ? `${notice.text} (${formatMediaTime(nextRoom.playback.positionMs)})`
                        : notice.text;
                    const popupTitle = `Party ${nextRoom.code}`;
                    pushPlayerPopup({
                        kind: isPlaybackAction ? 'playback' : 'notice',
                        title: popupTitle,
                        message: popupMessage,
                        timeout: 2800,
                    });
                    if (!locationPathRef.current.startsWith('/player/') && isOtherRoomNotice) {
                        toastRef.current?.show({
                            type: 'info',
                            title: popupTitle,
                            message: popupMessage,
                            timeout: 2600,
                        });
                    }
                }
            }

            // Auto-load same stream/episode when host changes media (or guest joins active party),
            // and exit player while staying in party if host exits the stream
            if (nextRoom && !nextRoom.isHost) {
                if (nextRoom.media) {
                    navigateGuestToMedia(nextRoom.media, false);
                } else {
                    lastAutoNavigatedKeyRef.current = null;
                    if (notice?.kind === 'media_cleared' && locationPathRef.current.startsWith('/player/')) {
                        navigationSeqRef.current += 1;
                        toastRef.current?.show({
                            type: 'info',
                            title: 'PartySync',
                            message: notice.text || 'Host exited the stream',
                            timeout: 3500,
                        });
                        navigateRef.current(lastNonPlayerPathRef.current || '/', { replace: true });
                    }
                }
            }
        };
        const onSyncTick = (playback, seq) => {
            setRoom((prev) => {
                if (!prev || prev.playback?.status === playback?.status) {
                    return prev;
                }
                return { ...prev, seq: seq ?? prev.seq, playback };
            });
        };
        const onChatMessage = (msg) => {
            const normalizedMsg = {
                ...msg,
                serverTime: Number.isFinite(msg?.serverTime) && msg.serverTime > 0 ? msg.serverTime : Date.now(),
            };
            setChatMessages((prev) => prev.concat(normalizedMsg).slice(-100));
            const isFromOther = normalizedMsg.senderId !== client.clientId;
            if (!drawerOpenRef.current && !chatPopupOpenRef.current) {
                if (isFromOther) {
                    setUnreadChatCount((n) => n + 1);
                }
                if (isFromOther || locationPathRef.current.startsWith('/player/')) {
                    pushPlayerPopup({
                        kind: 'chat',
                        title: normalizedMsg.senderName || 'Party Chat',
                        message: normalizedMsg.text,
                        timeLabel: formatChatTime(normalizedMsg.serverTime),
                        timeout: 4200,
                    });
                }
                if (isFromOther && !locationPathRef.current.startsWith('/player/')) {
                    toastRef.current?.show({
                        type: 'info',
                        title: normalizedMsg.senderName || 'Party Chat',
                        message: normalizedMsg.text,
                        timeout: 3500,
                    });
                }
            }
        };

        client.on('connectionState', onConnectionState);
        client.on('configChanged', onConfigChanged);
        client.on('clockSync', onClockSync);
        client.on('error', onError);
        client.on('roomChanged', onRoomChanged);
        client.on('syncTick', onSyncTick);
        client.on('chatMessage', onChatMessage);

        return () => {
            client.off('connectionState', onConnectionState);
            client.off('configChanged', onConfigChanged);
            client.off('clockSync', onClockSync);
            client.off('error', onError);
            client.off('roomChanged', onRoomChanged);
            client.off('syncTick', onSyncTick);
            client.off('chatMessage', onChatMessage);
            clearPlayerPopups();
            client.disconnect();
        };
    }, [client, clearPlayerPopups, pushPlayerPopup]);

    const toggleDrawer = React.useCallback(() => {
        setDrawerOpen((open) => {
            const next = !open;
            if (next) {
                setChatPopupOpen(false);
            }
            return next;
        });
    }, []);

    const closeDrawer = React.useCallback(() => {
        setDrawerOpen(false);
    }, []);

    const openChatPopup = React.useCallback(() => {
        setDrawerOpen(false);
        setChatPopupOpen(true);
        setUnreadChatCount(0);
    }, []);

    const closeChatPopup = React.useCallback(() => {
        setChatPopupOpen(false);
    }, []);

    const toggleChatPopup = React.useCallback(() => {
        setChatPopupOpen((open) => {
            const next = !open;
            if (next) {
                setDrawerOpen(false);
                setUnreadChatCount(0);
            }
            return next;
        });
    }, []);

    const setServerUrl = React.useCallback((url) => {
        setError(null);
        client.setServerUrl(url);
    }, [client]);

    const setDisplayName = React.useCallback((name) => {
        client.setDisplayName(name);
    }, [client]);

    const createRoom = React.useCallback(async (name) => {
        setError(null);
        try {
            await client.createRoom(name);
        } catch (err) {
            setError(err?.message || 'Could not connect to sync server');
        }
    }, [client]);

    const joinRoom = React.useCallback(async (code, name) => {
        setError(null);
        try {
            await client.joinRoom(code, name);
        } catch (err) {
            setError(err?.message || 'Could not connect to sync server');
        }
    }, [client]);

    const leaveRoom = React.useCallback(() => {
        setError(null);
        client.leaveRoom();
    }, [client]);

    const sendMediaChange = React.useCallback((media) => client.sendMediaChange(media), [client]);
    const sendPlaybackEvent = React.useCallback((action, pos, rate) => client.sendPlaybackEvent(action, pos, rate), [client]);
    const sendBufferState = React.useCallback((buffering, pos) => client.sendBufferState(buffering, pos), [client]);
    const forceSync = React.useCallback((pos, status, playbackRate) => {
        if (pos === undefined && status === undefined && playbackRate === undefined) {
            const snap = playerControllerRef.current?.getPlaybackSnapshot?.();
            client.forceSync(snap?.positionMs, snap?.status, snap?.playbackRate);
            return;
        }
        client.forceSync(pos, status, playbackRate);
    }, [client]);
    const syncToHost = React.useCallback(() => {
        const currentRoom = client.room;
        if (!currentRoom || currentRoom.isHost) return;
        if (currentRoom.media) {
            navigateGuestToMedia(currentRoom.media, true).then((navigated) => {
                if (navigated) return;
                playerControllerRef.current?.syncToHost?.();
                toastRef.current?.show({
                    type: 'info',
                    title: 'PartySync',
                    message: 'Synced to host',
                    timeout: 2200,
                });
            });
            return;
        }
        playerControllerRef.current?.syncToHost?.();
        toastRef.current?.show({
            type: 'info',
            title: 'PartySync',
            message: 'Synced to host',
            timeout: 2200,
        });
    }, [client, navigateGuestToMedia]);
    const setHostOnlyControl = React.useCallback((enabled) => client.setHostOnlyControl(enabled), [client]);
    const transferHost = React.useCallback((peerId) => client.transferHost(peerId), [client]);
    const sendChat = React.useCallback((text) => client.sendChat(text), [client]);

    const value = React.useMemo(() => ({
        client,
        connected,
        connecting,
        error,
        serverUrl,
        setServerUrl,
        displayName,
        setDisplayName,
        room,
        rttMs,
        chatMessages,
        unreadChatCount,
        playerPopups,
        drawerOpen,
        setDrawerOpen,
        toggleDrawer,
        closeDrawer,
        chatPopupOpen,
        openChatPopup,
        closeChatPopup,
        toggleChatPopup,
        createRoom,
        joinRoom,
        leaveRoom,
        sendMediaChange,
        sendPlaybackEvent,
        sendBufferState,
        forceSync,
        syncToHost,
        registerPlayerController,
        setHostOnlyControl,
        transferHost,
        sendChat,
    }), [
        client,
        connected,
        connecting,
        error,
        serverUrl,
        setServerUrl,
        displayName,
        setDisplayName,
        room,
        rttMs,
        chatMessages,
        unreadChatCount,
        playerPopups,
        drawerOpen,
        toggleDrawer,
        closeDrawer,
        chatPopupOpen,
        openChatPopup,
        closeChatPopup,
        toggleChatPopup,
        createRoom,
        joinRoom,
        leaveRoom,
        sendMediaChange,
        sendPlaybackEvent,
        sendBufferState,
        forceSync,
        syncToHost,
        registerPlayerController,
        setHostOnlyControl,
        transferHost,
        sendChat,
    ]);

    return (
        <PartySyncContext.Provider value={value}>
            {children}
        </PartySyncContext.Provider>
    );
};

const usePartySync = () => React.useContext(PartySyncContext);

module.exports = {
    PartySyncProvider,
    usePartySync,
};
