// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const { useLocation, useNavigate } = require('react-router');
const useToast = require('stremio/common/Toast/useToast');
const PartySyncClient = require('./PartySyncClient');

const PartySyncContext = React.createContext(null);

const PartySyncProvider = ({ children }) => {
    const client = React.useMemo(() => new PartySyncClient(), []);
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
    const [chatMessages, setChatMessages] = React.useState([]);
    const [unreadChatCount, setUnreadChatCount] = React.useState(0);
    const [rttMs, setRttMs] = React.useState(client.rttMs);

    const drawerOpenRef = React.useRef(drawerOpen);
    drawerOpenRef.current = drawerOpen;

    const locationPathRef = React.useRef(`${location.pathname}${location.search}`);
    locationPathRef.current = `${location.pathname}${location.search}`;

    const lastAutoNavigatedPathRef = React.useRef(null);
    const playerControllerRef = React.useRef(null);
    const navigateRef = React.useRef(navigate);
    navigateRef.current = navigate;
    const toastRef = React.useRef(toast);
    toastRef.current = toast;

    const registerPlayerController = React.useCallback((controller) => {
        playerControllerRef.current = controller;
    }, []);

    React.useEffect(() => {
        if (drawerOpen) {
            setUnreadChatCount(0);
        }
    }, [drawerOpen]);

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
                setChatMessages([]);
                setUnreadChatCount(0);
                lastAutoNavigatedPathRef.current = null;
            }

            if (notice?.text && nextRoom && notice.actorId !== nextRoom.selfId) {
                if (['peer_joined', 'peer_left', 'host_changed', 'media_change', 'buffering', 'buffer_ready', 'force_sync', 'options'].includes(notice.kind)) {
                    toastRef.current?.show({
                        type: 'info',
                        title: `Party ${nextRoom.code}`,
                        message: notice.text,
                        timeout: 2600,
                    });
                }
            }

            // Auto-load same stream/episode when host changes media (or guest joins active party)
            const targetPath = nextRoom?.media?.playerPath;
            if (
                nextRoom &&
                !nextRoom.isHost &&
                typeof targetPath === 'string' &&
                targetPath.startsWith('/player/') &&
                targetPath !== locationPathRef.current &&
                lastAutoNavigatedPathRef.current !== targetPath
            ) {
                lastAutoNavigatedPathRef.current = targetPath;
                toastRef.current?.show({
                    type: 'success',
                    title: 'PartySync',
                    message: `Loading ${nextRoom.media.title || 'host stream'}…`,
                    timeout: 3000,
                });
                navigateRef.current(targetPath);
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
            setChatMessages((prev) => prev.concat(msg).slice(-100));
            if (!drawerOpenRef.current && msg.senderId !== client.clientId) {
                setUnreadChatCount((n) => n + 1);
                toastRef.current?.show({
                    type: 'info',
                    title: msg.senderName || 'Party Chat',
                    message: msg.text,
                    timeout: 3500,
                });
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
            client.disconnect();
        };
    }, [client]);

    const toggleDrawer = React.useCallback(() => {
        setDrawerOpen((open) => !open);
    }, []);

    const closeDrawer = React.useCallback(() => {
        setDrawerOpen(false);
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
        const targetPath = currentRoom.media?.playerPath;
        if (typeof targetPath === 'string' && targetPath.startsWith('/player/') && targetPath !== locationPathRef.current) {
            lastAutoNavigatedPathRef.current = targetPath;
            navigateRef.current(targetPath);
            return;
        }
        playerControllerRef.current?.syncToHost?.();
        toastRef.current?.show({
            type: 'info',
            title: 'PartySync',
            message: 'Synced to host',
            timeout: 2200,
        });
    }, [client]);
    const setHostOnlyControl = React.useCallback((enabled) => client.setHostOnlyControl(enabled), [client]);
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
        drawerOpen,
        setDrawerOpen,
        toggleDrawer,
        closeDrawer,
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
        drawerOpen,
        toggleDrawer,
        closeDrawer,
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
