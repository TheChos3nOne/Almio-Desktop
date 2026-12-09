// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const { useLocation } = require('react-router');
const classnames = require('classnames');
const { usePartySync } = require('./PartySyncContext');
const PartyChatMessages = require('./PartyChatMessages');
const styles = require('./styles');

const stopKeyPropagation = (event) => {
    event.stopPropagation();
    if (event.nativeEvent && typeof event.nativeEvent.stopImmediatePropagation === 'function') {
        event.nativeEvent.stopImmediatePropagation();
    }
};

const PartySyncDrawer = () => {
    const location = useLocation();
    const inPlayer = location.pathname.startsWith('/player/');
    const partySync = usePartySync();
    const {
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
        drawerOpen,
        closeDrawer,
        createRoom,
        joinRoom,
        leaveRoom,
        forceSync,
        syncToHost,
        setHostOnlyControl,
        transferHost,
        openChatPopup,
        sendChat,
    } = partySync;

    const [nameInput, setNameInput] = React.useState(displayName);
    const [joinCode, setJoinCode] = React.useState('');
    const [serverInput, setServerInput] = React.useState(serverUrl);
    const [showAdvanced, setShowAdvanced] = React.useState(false);
    const [chatText, setChatText] = React.useState('');
    const [copied, setCopied] = React.useState(false);
    const chatEndRef = React.useRef(null);

    React.useEffect(() => {
        setNameInput(displayName);
    }, [displayName]);

    React.useEffect(() => {
        setServerInput(serverUrl);
    }, [serverUrl]);

    React.useEffect(() => {
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatMessages, drawerOpen]);

    if (!drawerOpen) return null;

    const handleCreate = (e) => {
        e.preventDefault();
        if (serverInput !== serverUrl) setServerUrl(serverInput);
        createRoom(nameInput);
    };

    const handleJoin = (e) => {
        e.preventDefault();
        if (serverInput !== serverUrl) setServerUrl(serverInput);
        joinRoom(joinCode, nameInput);
    };

    const handleCopyCode = () => {
        if (!room?.code) return;
        navigator.clipboard?.writeText(room.code).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
    };

    const handleSendChat = (e) => {
        e.preventDefault();
        if (!chatText.trim()) return;
        sendChat(chatText);
        setChatText('');
    };

    const statusLabel = !room
        ? (connecting ? 'Connecting' : connected ? 'Ready' : 'Offline')
        : (room.playback?.status === 'buffering' ? 'Buffering' : room.playback?.status === 'playing' ? 'Synced' : 'Paused');

    return (
        <div
            className={styles['party-sync-drawer-backdrop']}
            onMouseDown={(e) => {
                if (e.target === e.currentTarget) closeDrawer();
            }}
        >
            <aside
                className={styles['party-sync-drawer']}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={stopKeyPropagation}
                onKeyUp={stopKeyPropagation}
            >
                <div className={styles['drawer-header']}>
                    <div className={styles['drawer-title-group']}>
                        <span className={styles['drawer-title']}>PartySync</span>
                        <span
                            className={classnames(styles['status-pill'], {
                                [styles['online']]: Boolean(room && room.playback?.status !== 'buffering'),
                                [styles['buffering']]: room?.playback?.status === 'buffering',
                            })}
                        >
                            {statusLabel}
                        </span>
                    </div>
                    <button type="button" className={styles['close-btn']} onClick={closeDrawer} title="Close">
                        ✕
                    </button>
                </div>

                {error ? <div className={styles['error-banner']}>{error}</div> : null}

                <div className={styles['drawer-body']}>
                    {!room ? (
                        <>
                            <div className={styles['section-card']}>
                                <div className={styles['section-label']}>Your Profile</div>
                                <input
                                    type="text"
                                    className={styles['text-input']}
                                    placeholder="Display name"
                                    value={nameInput}
                                    onChange={(e) => setNameInput(e.target.value)}
                                    onBlur={() => setDisplayName(nameInput)}
                                    onKeyDown={stopKeyPropagation}
                                />
                                <button
                                    type="button"
                                    className={styles['secondary-btn']}
                                    onClick={() => setShowAdvanced((v) => !v)}
                                >
                                    {showAdvanced ? 'Hide Server Settings' : `Sync Server: ${serverUrl}`}
                                </button>
                                {showAdvanced ? (
                                    <div className={styles['row']}>
                                        <input
                                            type="text"
                                            className={styles['text-input']}
                                            placeholder="ws://localhost:8787"
                                            value={serverInput}
                                            onChange={(e) => setServerInput(e.target.value)}
                                            onKeyDown={stopKeyPropagation}
                                        />
                                        <button
                                            type="button"
                                            className={styles['secondary-btn']}
                                            onClick={() => setServerUrl(serverInput)}
                                        >
                                            Save
                                        </button>
                                    </div>
                                ) : null}
                            </div>

                            <div className={styles['section-card']}>
                                <div className={styles['section-label']}>Start a Watch Party</div>
                                <div className={styles['help-text']}>
                                    Create a room, share the 6-character code, and start any movie or episode — friends will auto-load and stay synced.
                                </div>
                                <button
                                    type="button"
                                    className={styles['primary-btn']}
                                    disabled={connecting}
                                    onClick={handleCreate}
                                >
                                    {connecting ? 'Connecting…' : 'Create Watch Party'}
                                </button>
                            </div>

                            <form className={styles['section-card']} onSubmit={handleJoin}>
                                <div className={styles['section-label']}>Join Existing Party</div>
                                <div className={styles['row']}>
                                    <input
                                        type="text"
                                        className={styles['text-input']}
                                        placeholder="Room code (e.g. 7K2M9P)"
                                        value={joinCode}
                                        onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                                        onKeyDown={stopKeyPropagation}
                                    />
                                    <button
                                        type="submit"
                                        className={styles['primary-btn']}
                                        disabled={connecting || !joinCode.trim()}
                                    >
                                        Join
                                    </button>
                                </div>
                            </form>
                        </>
                    ) : (
                        <>
                            <div className={styles['section-card']}>
                                <div className={styles['row']}>
                                    <span className={styles['section-label']}>Room Code</span>
                                    {rttMs !== null ? (
                                        <span className={styles['peer-meta']}>{rttMs} ms ping</span>
                                    ) : null}
                                </div>
                                <div className={styles['row']}>
                                    <span className={styles['room-code-box']}>{room.code}</span>
                                    <button type="button" className={styles['secondary-btn']} onClick={handleCopyCode}>
                                        {copied ? 'Copied!' : 'Copy'}
                                    </button>
                                    <button type="button" className={styles['danger-btn']} onClick={leaveRoom}>
                                        Leave
                                    </button>
                                </div>
                                {room.media?.title ? (
                                    <div className={styles['help-text']}>
                                        Now playing: <strong>{room.media.title}</strong>
                                    </div>
                                ) : (
                                    <div className={styles['help-text']}>
                                        {room.isHost
                                            ? 'Pick any stream to watch — everyone in the room will auto-load it.'
                                            : 'Waiting for the host to start a stream…'}
                                    </div>
                                )}
                                <div className={styles['row']}>
                                    {room.isHost ? (
                                        <button
                                            type="button"
                                            className={styles['secondary-btn']}
                                            onClick={() => forceSync()}
                                        >
                                            Sync Everyone to Me
                                        </button>
                                    ) : room.media ? (
                                        <button
                                            type="button"
                                            className={styles['secondary-btn']}
                                            onClick={() => {
                                                if (!inPlayer) {
                                                    closeDrawer();
                                                }
                                                syncToHost();
                                            }}
                                        >
                                            {inPlayer ? 'Sync to Host' : 'Return to Stream'}
                                        </button>
                                    ) : null}
                                </div>
                                {room.isHost ? (
                                    <label className={styles['toggle-row']}>
                                        <span>Only host can play / pause / seek</span>
                                        <input
                                            type="checkbox"
                                            className={styles['checkbox-input']}
                                            checked={Boolean(room.hostOnlyControl)}
                                            onChange={(e) => setHostOnlyControl(e.target.checked)}
                                        />
                                    </label>
                                ) : null}
                            </div>

                            <div className={styles['section-card']}>
                                <div className={styles['section-label']}>
                                    Participants ({room.peers?.length || 0})
                                </div>
                                <div className={styles['peers-list']}>
                                    {(room.peers || []).map((peer) => (
                                        <div key={peer.id} className={styles['peer-row']}>
                                            <span className={styles['peer-name']}>
                                                <span>{peer.name}</span>
                                                {peer.isHost ? <span className={styles['host-badge']}>HOST</span> : null}
                                                {peer.id === room.selfId ? <span className={styles['peer-meta']}>(you)</span> : null}
                                            </span>
                                            <span className={styles['peer-actions']}>
                                                {room.isHost && !peer.isHost && peer.id !== room.selfId ? (
                                                    <button
                                                        type="button"
                                                        className={styles['mini-btn']}
                                                        title={`Transfer host to ${peer.name}`}
                                                        onClick={() => transferHost(peer.id)}
                                                    >
                                                        Make Host
                                                    </button>
                                                ) : null}
                                                <span
                                                    className={classnames(styles['peer-meta'], {
                                                        [styles['is-buffering']]: peer.buffering,
                                                    })}
                                                >
                                                    {peer.buffering ? 'Buffering…' : peer.rttMs !== null ? `${peer.rttMs} ms` : 'Ready'}
                                                </span>
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            <form className={styles['chat-card']} onSubmit={handleSendChat}>
                                <div className={styles['section-header-row']}>
                                    <div className={styles['section-label']}>Party Chat</div>
                                    {inPlayer ? (
                                        <button
                                            type="button"
                                            className={styles['mini-btn']}
                                            title="Open compact corner chat pop-up"
                                            onClick={openChatPopup}
                                        >
                                            Pop-up
                                        </button>
                                    ) : null}
                                </div>
                                <PartyChatMessages
                                    messages={chatMessages}
                                    emptyLabel="Say hi to start chatting"
                                    endRef={chatEndRef}
                                />
                                <div className={styles['row']}>
                                    <input
                                        type="text"
                                        className={styles['text-input']}
                                        placeholder="Send a message…"
                                        value={chatText}
                                        onChange={(e) => setChatText(e.target.value)}
                                        onKeyDown={stopKeyPropagation}
                                    />
                                    <button
                                        type="submit"
                                        className={styles['primary-btn']}
                                        disabled={!chatText.trim()}
                                    >
                                        Send
                                    </button>
                                </div>
                            </form>
                        </>
                    )}
                </div>
            </aside>
        </div>
    );
};

module.exports = PartySyncDrawer;
