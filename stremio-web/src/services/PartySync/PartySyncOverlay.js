// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const { useLocation } = require('react-router');
const { usePartySync } = require('./PartySyncContext');
const PartySyncDrawer = require('./PartySyncDrawer');
const PartyChatMessages = require('./PartyChatMessages');
const styles = require('./styles');

const stopPropagation = (event) => {
    event.stopPropagation();
    if (event.nativeEvent && typeof event.nativeEvent.stopImmediatePropagation === 'function') {
        event.nativeEvent.stopImmediatePropagation();
    }
};

const PartySyncOverlay = () => {
    const partySync = usePartySync();
    const location = useLocation();
    const room = partySync?.room;
    const chatMessages = React.useMemo(
        () => partySync?.chatMessages || [],
        [partySync?.chatMessages]
    );
    const chatPopupOpen = Boolean(partySync?.chatPopupOpen);
    const openDrawer = partySync?.toggleDrawer;
    const closeChatPopup = partySync?.closeChatPopup;
    const sendChat = partySync?.sendChat;
    const playerPopups = partySync?.playerPopups || [];
    const isPlayerRoute = location.pathname.startsWith('/player/');
    const [popupText, setPopupText] = React.useState('');
    const popupEndRef = React.useRef(null);

    const bufferingPeers = React.useMemo(() => {
        if (!room?.peers) return [];
        return room.peers.filter((p) => p.buffering).map((p) => p.name);
    }, [room?.peers]);

    React.useEffect(() => {
        if (chatPopupOpen) {
            popupEndRef.current?.scrollIntoView({ behavior: 'smooth' });
        }
    }, [chatMessages, chatPopupOpen]);

    const handlePopupSubmit = (e) => {
        e.preventDefault();
        const cleaned = popupText.trim();
        if (!cleaned || !sendChat) return;
        sendChat(cleaned);
        setPopupText('');
    };

    const handlePopupKeyDown = (e) => {
        stopPropagation(e);
        if (e.key === 'Escape' && closeChatPopup) {
            closeChatPopup();
        }
    };

    return (
        <>
            {isPlayerRoute && room?.playback?.status === 'buffering' && bufferingPeers.length > 0 ? (
                <div className={styles['buffering-banner']}>
                    Waiting for {bufferingPeers.join(', ')} to buffer…
                </div>
            ) : null}
            {isPlayerRoute && playerPopups.length > 0 ? (
                <div className={styles['popup-stack']}>
                    {playerPopups.map((popup) => (
                        <div
                            key={popup.id}
                            className={`${styles['popup-card']} ${popup.kind === 'chat' ? styles['is-chat'] : ''}`}
                        >
                            <div className={styles['popup-header']}>
                                <span className={styles['popup-title']}>{popup.title}</span>
                                {popup.timeLabel ? (
                                    <span className={styles['popup-time']}>{popup.timeLabel}</span>
                                ) : null}
                            </div>
                            <div className={styles['popup-message']}>{popup.message}</div>
                        </div>
                    ))}
                </div>
            ) : null}
            {isPlayerRoute && room && chatPopupOpen ? (
                <form
                    className={styles['chat-popup']}
                    data-partysync-interactive="true"
                    onSubmit={handlePopupSubmit}
                    onMouseDown={stopPropagation}
                    onMouseUp={stopPropagation}
                    onClick={stopPropagation}
                    onDoubleClick={stopPropagation}
                    onWheel={stopPropagation}
                    onKeyDown={handlePopupKeyDown}
                    onKeyUp={stopPropagation}
                >
                    <div className={styles['chat-popup-header']}>
                        <span className={styles['chat-popup-title']}>Party Chat · {room.code}</span>
                        <div className={styles['chat-popup-actions']}>
                            <button
                                type="button"
                                className={styles['mini-btn']}
                                title="Open full PartySync drawer"
                                onClick={openDrawer}
                            >
                                Room
                            </button>
                            <button
                                type="button"
                                className={styles['mini-btn']}
                                aria-label="Close chat pop-up"
                                onClick={closeChatPopup}
                            >
                                ×
                            </button>
                        </div>
                    </div>
                    <PartyChatMessages
                        messages={chatMessages}
                        emptyLabel="Say hi to start chatting"
                        listClassName={styles['chat-popup-messages']}
                        endRef={popupEndRef}
                    />
                    <div className={styles['chat-popup-input-row']}>
                        <input
                            type="text"
                            className={styles['chat-popup-input']}
                            placeholder="Message party…"
                            value={popupText}
                            onChange={(e) => setPopupText(e.target.value)}
                            onKeyDown={handlePopupKeyDown}
                            onKeyUp={stopPropagation}
                        />
                        <button
                            type="submit"
                            className={styles['chat-popup-send']}
                            disabled={!popupText.trim()}
                        >
                            Send
                        </button>
                    </div>
                </form>
            ) : null}
            <PartySyncDrawer />
        </>
    );
};

module.exports = PartySyncOverlay;
