// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const { useLocation } = require('react-router');
const { usePartySync } = require('./PartySyncContext');
const PartySyncDrawer = require('./PartySyncDrawer');
const styles = require('./styles');

const PartySyncOverlay = () => {
    const partySync = usePartySync();
    const location = useLocation();
    const room = partySync?.room;
    const playerPopups = partySync?.playerPopups || [];
    const isPlayerRoute = location.pathname.startsWith('/player/');

    const bufferingPeers = React.useMemo(() => {
        if (!room?.peers) return [];
        return room.peers.filter((p) => p.buffering).map((p) => p.name);
    }, [room?.peers]);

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
            <PartySyncDrawer />
        </>
    );
};

module.exports = PartySyncOverlay;
