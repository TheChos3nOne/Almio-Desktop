// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only

const EventEmitter = require('eventemitter3');

const STORAGE_KEYS = {
    SERVER_URL: 'almio_partysync_server_url',
    DISPLAY_NAME: 'almio_partysync_display_name',
};

const DEFAULT_SERVER_URL = process.env.PARTYSYNC_SERVER_URL || 'wss://almio-party-sync.almio-partysync.workers.dev';

class PartySyncClient extends EventEmitter {
    constructor() {
        super();
        this.ws = null;
        this._activeWsUrl = null;
        this._connectPromise = null;
        this.clientId = null;
        this.room = null;
        this.connected = false;
        this.connecting = false;
        this.clockOffsetMs = 0; // serverTime - clientTime
        this.rttMs = null;
        this._hasClockSample = false;
        this._pingInterval = null;
        this._reconnectTimer = null;
        this._desiredRoomCode = null;
        this._shouldRejoinOnOpen = false;
        this._manualClose = false;
        this.serverUrl = this._loadStorage(STORAGE_KEYS.SERVER_URL, DEFAULT_SERVER_URL);
        this.displayName = this._loadStorage(STORAGE_KEYS.DISPLAY_NAME, 'Viewer');
    }

    _loadStorage(key, fallback) {
        try {
            const val = window.localStorage?.getItem(key);
            return val && val.trim() ? val.trim() : fallback;
        } catch {
            return fallback;
        }
    }

    _saveStorage(key, value) {
        try {
            window.localStorage?.setItem(key, value);
        } catch {
            // ignore storage quota/privacy errors
        }
    }

    setServerUrl(url) {
        const cleaned = typeof url === 'string' && url.trim() ? url.trim() : DEFAULT_SERVER_URL;
        if (cleaned === this.serverUrl) return;
        this.serverUrl = cleaned;
        this._saveStorage(STORAGE_KEYS.SERVER_URL, cleaned);
        if (this.ws) {
            this.disconnect();
        }
        this.emit('configChanged');
    }

    setDisplayName(name) {
        const cleaned = typeof name === 'string' && name.trim() ? name.trim().slice(0, 24) : 'Viewer';
        this.displayName = cleaned;
        this._saveStorage(STORAGE_KEYS.DISPLAY_NAME, cleaned);
        if (this.connected) {
            this.send({ type: 'update_name', name: cleaned });
        }
        this.emit('configChanged');
    }

    _buildConnectUrl(params = {}) {
        const base = this.serverUrl || DEFAULT_SERVER_URL;
        try {
            const url = new URL(base);
            for (const [k, v] of Object.entries(params)) {
                if (v !== undefined && v !== null && v !== '') {
                    url.searchParams.set(k, String(v));
                }
            }
            return url.toString();
        } catch {
            const sep = base.includes('?') ? '&' : '?';
            const qs = Object.entries(params)
                .filter(([, v]) => v !== undefined && v !== null && v !== '')
                .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
                .join('&');
            return qs ? `${base}${sep}${qs}` : base;
        }
    }

    _closeSocketSilently() {
        this._stopPingLoop();
        this._connectPromise = null;
        this._activeWsUrl = null;
        if (this.ws) {
            const oldWs = this.ws;
            oldWs.onopen = null;
            oldWs.onmessage = null;
            oldWs.onerror = null;
            oldWs.onclose = null;
            try {
                oldWs.close();
            } catch {
                // ignore
            }
            this.ws = null;
        }
        this.connected = false;
        this.connecting = false;
    }

    connect(targetUrl = this.serverUrl, { forceReconnect = false } = {}) {
        if (!forceReconnect && this.ws && this._activeWsUrl === targetUrl) {
            if (this.ws.readyState === WebSocket.OPEN) {
                return Promise.resolve();
            }
            if (this.ws.readyState === WebSocket.CONNECTING && this._connectPromise) {
                return this._connectPromise;
            }
        }

        if (this.ws) {
            this._closeSocketSilently();
        }

        this._manualClose = false;
        this._activeWsUrl = targetUrl;
        this.connecting = true;
        this.emit('connectionState');

        const promise = new Promise((resolve, reject) => {
            let settled = false;
            let ws;
            try {
                ws = new WebSocket(targetUrl);
            } catch (err) {
                this._activeWsUrl = null;
                this._connectPromise = null;
                this.connecting = false;
                this.connected = false;
                this.emit('connectionState');
                this.emit('error', err?.message || 'Invalid WebSocket URL');
                reject(err);
                return;
            }

            this.ws = ws;

            ws.onopen = () => {
                if (this.ws !== ws) return;
                this.connecting = false;
                this.connected = true;
                this._connectPromise = null;
                this.emit('connectionState');
                this._startPingLoop();
                this._sendPing();

                if (this._shouldRejoinOnOpen && this._desiredRoomCode) {
                    this._shouldRejoinOnOpen = false;
                    this.send({
                        type: 'join_room',
                        code: this._desiredRoomCode,
                        name: this.displayName,
                    });
                }

                if (!settled) {
                    settled = true;
                    resolve();
                }
            };

            ws.onmessage = (event) => {
                if (this.ws !== ws) return;
                let msg;
                try {
                    msg = JSON.parse(event.data);
                } catch {
                    return;
                }
                if (!msg || typeof msg.type !== 'string') return;
                this._handleMessage(msg);
            };

            ws.onerror = () => {
                if (this.ws !== ws) return;
                if (!settled) {
                    settled = true;
                    this._connectPromise = null;
                    reject(new Error(`Could not connect to ${targetUrl}`));
                }
                this.emit('error', `Connection error with ${this.serverUrl}`);
            };

            ws.onclose = () => {
                if (this.ws !== ws) return;
                this._stopPingLoop();
                this.ws = null;
                this._activeWsUrl = null;
                this._connectPromise = null;
                this.connecting = false;
                this.connected = false;
                this.emit('connectionState');

                if (!settled) {
                    settled = true;
                    reject(new Error('WebSocket closed before opening'));
                }

                if (!this._manualClose && this._desiredRoomCode) {
                    this._shouldRejoinOnOpen = true;
                    clearTimeout(this._reconnectTimer);
                    this._reconnectTimer = setTimeout(() => {
                        const rejoinUrl = this._buildConnectUrl({ room: this._desiredRoomCode });
                        this.connect(rejoinUrl).catch(() => {});
                    }, 2500);
                }
            };
        });

        this._connectPromise = promise;
        return promise;
    }

    disconnect() {
        this._manualClose = true;
        this._desiredRoomCode = null;
        this._shouldRejoinOnOpen = false;
        clearTimeout(this._reconnectTimer);
        this._closeSocketSilently();
        this.room = null;
        this.emit('connectionState');
        this.emit('roomChanged', null, null);
    }

    send(payload) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
        this.ws.send(JSON.stringify(payload));
        return true;
    }

    async createRoom(name) {
        if (name) this.setDisplayName(name);
        this._desiredRoomCode = null;
        this._shouldRejoinOnOpen = false;
        const url = this._buildConnectUrl({ action: 'create' });
        await this.connect(url, { forceReconnect: true });
        this.send({ type: 'create_room', name: this.displayName });
    }

    async joinRoom(code, name) {
        if (name) this.setDisplayName(name);
        const normalized = String(code || '').toUpperCase().replace(/[^2-9A-Z]/g, '');
        if (!normalized) {
            this.emit('error', 'Enter a valid room code.');
            return;
        }
        this._shouldRejoinOnOpen = false;
        const url = this._buildConnectUrl({ room: normalized });
        await this.connect(url);
        this._desiredRoomCode = normalized;
        this.send({ type: 'join_room', code: normalized, name: this.displayName });
    }

    leaveRoom() {
        this._desiredRoomCode = null;
        this._shouldRejoinOnOpen = false;
        this.send({ type: 'leave_room' });
        this.room = null;
        this.emit('roomChanged', null, null);
    }

    sendMediaChange(media) {
        if (!this.room?.isHost) return;
        this.send({ type: 'media_change', media });
    }

    sendPlaybackEvent(action, positionMs, playbackRate = 1) {
        if (!this.room) return;
        this.send({
            type: 'playback_event',
            action,
            positionMs,
            playbackRate,
        });
    }

    sendBufferState(buffering, positionMs) {
        if (!this.room) return;
        this.send({
            type: 'buffer_state',
            buffering: Boolean(buffering),
            positionMs,
        });
    }

    forceSync(positionMs, status, playbackRate) {
        if (!this.room?.isHost) return;
        this.send({ type: 'force_sync', positionMs, status, playbackRate });
    }

    setHostOnlyControl(hostOnlyControl) {
        if (!this.room?.isHost) return;
        this.send({ type: 'set_room_options', hostOnlyControl: Boolean(hostOnlyControl) });
    }

    sendChat(text) {
        if (!this.room) return;
        const cleaned = typeof text === 'string' ? text.trim() : '';
        if (!cleaned) return;
        this.send({ type: 'chat_message', text: cleaned });
    }

    estimateTargetPositionMs(playback = this.room?.playback) {
        if (!playback) return 0;
        const base = Number.isFinite(playback.positionMs) ? playback.positionMs : 0;
        if (playback.status !== 'playing') {
            return base;
        }
        const approxServerNow = Date.now() + this.clockOffsetMs;
        const elapsed = Math.max(0, approxServerNow - playback.updatedAtServerMs);
        const rate = Number.isFinite(playback.playbackRate) && playback.playbackRate > 0 ? playback.playbackRate : 1;
        return Math.max(0, Math.round(base + elapsed * rate));
    }

    _startPingLoop() {
        this._stopPingLoop();
        this._pingInterval = setInterval(() => {
            this._sendPing();
        }, 5000);
    }

    _stopPingLoop() {
        if (this._pingInterval) {
            clearInterval(this._pingInterval);
            this._pingInterval = null;
        }
    }

    _sendPing() {
        this.send({
            type: 'ping',
            clientTime: Date.now(),
            rttMs: this.rttMs,
        });
    }

    _handleMessage(msg) {
        switch (msg.type) {
            case 'welcome':
                this.clientId = msg.clientId;
                break;
            case 'pong': {
                const now = Date.now();
                const rtt = Math.max(0, now - (msg.clientTime || now));
                const oneWay = rtt / 2;
                const sampleOffset = (msg.serverTime || now) + oneWay - now;
                this.rttMs = this.rttMs === null ? Math.round(rtt) : Math.round(this.rttMs * 0.7 + rtt * 0.3);
                if (!this._hasClockSample) {
                    this.clockOffsetMs = sampleOffset;
                    this._hasClockSample = true;
                } else {
                    this.clockOffsetMs = this.clockOffsetMs * 0.8 + sampleOffset * 0.2;
                }
                this.emit('clockSync', { rttMs: this.rttMs, clockOffsetMs: this.clockOffsetMs });
                break;
            }
            case 'room_created':
            case 'room_joined':
            case 'room_state':
                this.room = msg.room;
                this._desiredRoomCode = msg.room?.code || null;
                this.emit('roomChanged', this.room, msg.notice || null);
                break;
            case 'room_left':
                this.room = null;
                this._desiredRoomCode = null;
                this.emit('roomChanged', null, null);
                break;
            case 'sync_tick':
                if (this.room && msg.playback) {
                    this.room = {
                        ...this.room,
                        seq: msg.seq ?? this.room.seq,
                        playback: msg.playback,
                    };
                    this.emit('syncTick', this.room.playback, msg.seq);
                }
                break;
            case 'chat_message':
                this.emit('chatMessage', msg);
                break;
            case 'error':
                if (msg.code === 'ROOM_NOT_FOUND') {
                    this._desiredRoomCode = null;
                    this._shouldRejoinOnOpen = false;
                    if (this.room) {
                        this.room = null;
                        this.emit('roomChanged', null, null);
                    }
                }
                this.emit('error', msg.message || 'PartySync error');
                break;
            default:
                break;
        }
    }
}

module.exports = PartySyncClient;
