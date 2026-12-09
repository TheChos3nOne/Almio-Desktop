// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const React = require('react');
const PropTypes = require('prop-types');
const styles = require('./styles');

const formatTimeStr = (serverTime) => {
    if (!serverTime) return '';
    try {
        return new Date(serverTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
        return '';
    }
};

const PartyChatMessages = ({ messages, emptyLabel, listClassName, endRef }) => {
    return (
        <div className={listClassName || styles['chat-messages']}>
            {messages.length === 0 ? (
                <div className={styles['chat-empty']}>{emptyLabel}</div>
            ) : (
                messages.map((msg) => {
                    const timeStr = formatTimeStr(msg.serverTime);
                    return (
                        <div key={msg.id} className={styles['chat-msg']}>
                            <span className={styles['chat-sender']}>
                                {msg.senderName}
                                {msg.isHost ? ' (Host)' : ''}:
                            </span>
                            <span className={styles['chat-text']}>{msg.text}</span>
                            {timeStr ? (
                                <span className={styles['chat-time']}>{timeStr}</span>
                            ) : null}
                        </div>
                    );
                })
            )}
            <div ref={endRef} />
        </div>
    );
};

PartyChatMessages.propTypes = {
    messages: PropTypes.array.isRequired,
    emptyLabel: PropTypes.string,
    listClassName: PropTypes.string,
    endRef: PropTypes.shape({ current: PropTypes.any }),
};

module.exports = PartyChatMessages;
