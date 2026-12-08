import { DurableObject } from 'cloudflare:workers';
import {
    BUFFER_SAFETY_TIMEOUT_MS,
    MAX_ROOM_PEERS,
    ROOM_CODE_LENGTH,
    estimatePositionMs,
    generateRoomCode,
    mediaIdentityKey,
    normalizeRoomCode,
    sanitizeChat,
    sanitizeMedia,
    sanitizeName,
} from './protocol.js';

export class PartyRoom extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.roomCache = null;
        this.ctx.blockConcurrencyWhile(async () => {
            this.ctx.storage.sql.exec(
                'CREATE TABLE IF NOT EXISTS room_state (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)'
            );
        });
    }

    loadRoom() {
        if (this.roomCache) {
            return this.roomCache;
        }
        const rows = this.ctx.storage.sql
            .exec('SELECT data FROM room_state WHERE id = 1')
            .toArray();
        if (rows.length === 0) {
            return null;
        }
        try {
            this.roomCache = JSON.parse(rows[0].data);
            return this.roomCache;
        } catch {
            return null;
        }
    }

    saveRoom(room) {
        this.roomCache = room;
        this.ctx.storage.sql.exec(
            'INSERT INTO room_state (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data',
            JSON.stringify(room)
        );
    }

    deleteRoom() {
        this.roomCache = null;
        this.ctx.storage.sql.exec('DELETE FROM room_state WHERE id = 1');
    }

    sendWs(ws, payload) {
        try {
            ws.send(JSON.stringify(payload));
        } catch {
            // socket may already be closing
        }
    }

    getPeerAttachment(ws) {
        try {
            return ws.deserializeAttachment() || null;
        } catch {
            return null;
        }
    }

    setPeerAttachment(ws, peer) {
        try {
            ws.serializeAttachment(peer);
        } catch {
            // ignore if socket is already closed
        }
    }

    getActiveRoomSockets(excludeId = null) {
        const list = [];
        for (const ws of this.ctx.getWebSockets()) {
            const peer = this.getPeerAttachment(ws);
            if (!peer || !peer.inRoom) continue;
            if (excludeId && peer.id === excludeId) continue;
            list.push({ ws, peer });
        }
        list.sort((a, b) => (a.peer.joinedAt || 0) - (b.peer.joinedAt || 0));
        return list;
    }

    broadcast(payload, excludeClientId = null) {
        const serialized = JSON.stringify(payload);
        for (const { ws, peer } of this.getActiveRoomSockets()) {
            if (excludeClientId && peer.id === excludeClientId) continue;
            try {
                ws.send(serialized);
            } catch {
                // ignore closing sockets
            }
        }
    }

    serializeRoom(room, activePeers, forClientId = null) {
        const now = Date.now();
        const peers = activePeers.map(({ peer }) => ({
            id: peer.id,
            name: peer.name,
            isHost: peer.id === room.hostId,
            buffering: Boolean(peer.buffering),
            rttMs: peer.rttMs ?? null,
            joinedAt: peer.joinedAt,
        }));
        return {
            code: room.code,
            hostId: room.hostId,
            selfId: forClientId,
            isHost: forClientId ? forClientId === room.hostId : false,
            hostOnlyControl: Boolean(room.hostOnlyControl),
            seq: room.seq,
            lastActorId: room.lastActorId ?? null,
            lastEventKind: room.lastEventKind ?? null,
            serverTime: now,
            media: room.media,
            playback: {
                status: room.playback.status,
                positionMs: room.playback.positionMs,
                playbackRate: room.playback.playbackRate,
                updatedAtServerMs: room.playback.updatedAtServerMs,
                resumeAfterBuffer: Boolean(room.playback.resumeAfterBuffer),
            },
            peers,
        };
    }

    broadcastRoomState(room, notice = null) {
        const now = Date.now();
        const activePeers = this.getActiveRoomSockets();
        for (const { ws, peer } of activePeers) {
            this.sendWs(ws, {
                type: 'room_state',
                serverTime: now,
                room: this.serializeRoom(room, activePeers, peer.id),
                notice,
            });
        }
    }

    async syncAlarm() {
        let minDeadline = null;
        for (const { peer } of this.getActiveRoomSockets()) {
            if (peer.buffering && Number.isFinite(peer.bufferDeadlineMs)) {
                if (minDeadline === null || peer.bufferDeadlineMs < minDeadline) {
                    minDeadline = peer.bufferDeadlineMs;
                }
            }
        }
        if (minDeadline === null) {
            await this.ctx.storage.deleteAlarm();
        } else {
            await this.ctx.storage.setAlarm(minDeadline);
        }
    }

    clearAllBuffering(room, activePeers) {
        for (const { ws, peer } of activePeers) {
            if (peer.buffering || peer.bufferDeadlineMs !== null) {
                peer.buffering = false;
                peer.bufferDeadlineMs = null;
                this.setPeerAttachment(ws, peer);
            }
        }
        if (room?.playback) {
            room.playback.resumeAfterBuffer = false;
        }
    }

    async evaluateBufferingConsensus(room, fallbackNotice = null) {
        const activePeers = this.getActiveRoomSockets();
        const anyBuffering = activePeers.some(({ peer }) => peer.buffering);
        if (!anyBuffering && room.playback.status === 'buffering' && room.playback.resumeAfterBuffer) {
            const now = Date.now();
            room.playback = {
                ...room.playback,
                status: 'playing',
                updatedAtServerMs: now,
                resumeAfterBuffer: false,
            };
            room.seq += 1;
            room.lastActorId = null;
            room.lastEventKind = 'buffer_ready';
            this.saveRoom(room);
            await this.syncAlarm();
            this.broadcastRoomState(room, {
                kind: 'buffer_ready',
                text: 'Everyone ready — resuming playback',
            });
            return;
        }
        this.saveRoom(room);
        this.broadcastRoomState(room, fallbackNotice);
    }

    async leaveCurrentRoom(ws, peer, notifyLeft = false) {
        if (!peer || !peer.inRoom) return;
        const leftId = peer.id;
        const leftName = peer.name || 'Someone';

        peer.inRoom = false;
        peer.buffering = false;
        peer.bufferDeadlineMs = null;
        this.setPeerAttachment(ws, peer);

        if (notifyLeft) {
            this.sendWs(ws, { type: 'room_left', serverTime: Date.now() });
        }

        const room = this.loadRoom();
        if (!room) {
            await this.syncAlarm();
            return;
        }

        const remaining = this.getActiveRoomSockets(leftId);
        if (remaining.length === 0) {
            this.deleteRoom();
            await this.ctx.storage.deleteAlarm();
            return;
        }

        let notice = {
            kind: 'peer_left',
            actorId: leftId,
            actorName: leftName,
            text: `${leftName} left the party`,
        };

        if (room.hostId === leftId) {
            const nextHost = remaining[0].peer;
            room.hostId = nextHost.id;
            notice = {
                kind: 'host_changed',
                actorId: nextHost.id,
                actorName: nextHost.name,
                text: `${leftName} left — ${nextHost.name} is now host`,
            };
        }

        await this.syncAlarm();
        await this.evaluateBufferingConsensus(room, notice);
    }

    async fetch(request) {
        const upgrade = request.headers.get('Upgrade');
        if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
            return new Response('Expected Upgrade: websocket', { status: 426 });
        }

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);

        const assignedCode = normalizeRoomCode(request.headers.get('X-Party-Room-Code') || '');
        const now = Date.now();
        const peer = {
            id: crypto.randomUUID(),
            name: 'Guest',
            joinedAt: now,
            buffering: false,
            bufferDeadlineMs: null,
            rttMs: null,
            inRoom: false,
            chatTimestamps: [],
            assignedCode,
        };

        this.ctx.acceptWebSocket(server);
        this.setPeerAttachment(server, peer);
        this.sendWs(server, {
            type: 'welcome',
            clientId: peer.id,
            serverTime: now,
        });

        return new Response(null, {
            status: 101,
            webSocket: client,
        });
    }

    async webSocketMessage(ws, raw) {
        const peer = this.getPeerAttachment(ws);
        if (!peer) return;

        let msg;
        try {
            const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
            msg = JSON.parse(text);
        } catch {
            this.sendWs(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON payload' });
            return;
        }
        if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

        const now = Date.now();

        switch (msg.type) {
            case 'ping': {
                if (Number.isFinite(msg.rttMs) && msg.rttMs >= 0 && msg.rttMs < 10_000) {
                    peer.rttMs = Math.round(msg.rttMs);
                    this.setPeerAttachment(ws, peer);
                }
                this.sendWs(ws, {
                    type: 'pong',
                    clientTime: msg.clientTime ?? now,
                    serverTime: now,
                });
                break;
            }
            case 'update_name': {
                peer.name = sanitizeName(msg.name, peer.name || 'Guest');
                this.setPeerAttachment(ws, peer);
                if (peer.inRoom) {
                    const room = this.loadRoom();
                    if (room) {
                        this.broadcastRoomState(room);
                    }
                }
                break;
            }
            case 'create_room': {
                if (peer.inRoom) {
                    await this.leaveCurrentRoom(ws, peer, false);
                }
                const assigned = normalizeRoomCode(peer.assignedCode);
                const code = assigned.length === ROOM_CODE_LENGTH ? assigned : generateRoomCode();
                peer.name = sanitizeName(msg.name, peer.name || 'Host');
                peer.inRoom = true;
                peer.joinedAt = now;
                peer.buffering = false;
                peer.bufferDeadlineMs = null;

                const room = {
                    code,
                    hostId: peer.id,
                    createdAt: now,
                    hostOnlyControl: false,
                    seq: 1,
                    lastActorId: peer.id,
                    lastEventKind: 'room_created',
                    media: null,
                    playback: {
                        status: 'paused',
                        positionMs: 0,
                        playbackRate: 1,
                        updatedAtServerMs: now,
                        resumeAfterBuffer: false,
                    },
                };

                this.setPeerAttachment(ws, peer);
                this.saveRoom(room);
                await this.ctx.storage.deleteAlarm();

                const activePeers = this.getActiveRoomSockets();
                this.sendWs(ws, {
                    type: 'room_created',
                    serverTime: now,
                    room: this.serializeRoom(room, activePeers, peer.id),
                });
                break;
            }
            case 'join_room': {
                const requestedCode = normalizeRoomCode(msg.code || peer.assignedCode);
                const room = this.loadRoom();
                const activePeers = this.getActiveRoomSockets();

                if (!room || activePeers.length === 0 || !requestedCode || requestedCode !== room.code) {
                    this.sendWs(ws, {
                        type: 'error',
                        code: 'ROOM_NOT_FOUND',
                        message: `Room "${requestedCode || msg.code || ''}" was not found.`,
                    });
                    return;
                }

                if (activePeers.length >= MAX_ROOM_PEERS && !peer.inRoom) {
                    this.sendWs(ws, {
                        type: 'error',
                        code: 'ROOM_FULL',
                        message: `Room ${room.code} is full (max ${MAX_ROOM_PEERS} viewers).`,
                    });
                    return;
                }

                peer.name = sanitizeName(msg.name, peer.name || 'Guest');
                peer.inRoom = true;
                peer.buffering = false;
                peer.bufferDeadlineMs = null;
                if (!peer.joinedAt) {
                    peer.joinedAt = now;
                }
                this.setPeerAttachment(ws, peer);

                const updatedPeers = this.getActiveRoomSockets();
                this.sendWs(ws, {
                    type: 'room_joined',
                    serverTime: now,
                    room: this.serializeRoom(room, updatedPeers, peer.id),
                });
                this.broadcastRoomState(room, {
                    kind: 'peer_joined',
                    actorId: peer.id,
                    actorName: peer.name,
                    text: `${peer.name} joined the party`,
                });
                break;
            }
            case 'leave_room': {
                await this.leaveCurrentRoom(ws, peer, true);
                break;
            }
            case 'media_change': {
                if (!peer.inRoom) return;
                const room = this.loadRoom();
                if (!room) return;
                if (peer.id !== room.hostId) {
                    this.sendWs(ws, {
                        type: 'error',
                        code: 'HOST_ONLY',
                        message: 'Only the room host can change the stream.',
                    });
                    return;
                }

                const rawMedia = msg.media;
                if (rawMedia === null) {
                    if (!room.media) return;
                    room.media = null;
                    room.playback = {
                        status: 'paused',
                        positionMs: 0,
                        playbackRate: 1,
                        updatedAtServerMs: now,
                        resumeAfterBuffer: false,
                    };
                    this.clearAllBuffering(room, this.getActiveRoomSockets());
                    await this.ctx.storage.deleteAlarm();
                    room.seq += 1;
                    room.lastActorId = peer.id;
                    room.lastEventKind = 'media_cleared';
                    this.saveRoom(room);

                    this.broadcastRoomState(room, {
                        kind: 'media_cleared',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: `${peer.name} exited the stream`,
                    });
                    break;
                }

                const media = sanitizeMedia(rawMedia);
                if (!media) return;

                const sameStream = Boolean(
                    room.media && mediaIdentityKey(room.media) === mediaIdentityKey(media)
                );
                room.media = media;
                if (!sameStream) {
                    const initialStatus = rawMedia?.initialStatus === 'playing' ? 'playing' : 'paused';
                    const initialPositionMs =
                        Number.isFinite(rawMedia?.initialPositionMs) && rawMedia.initialPositionMs >= 0
                            ? Math.round(rawMedia.initialPositionMs)
                            : 0;
                    const initialPlaybackRate =
                        Number.isFinite(rawMedia?.initialPlaybackRate) &&
                        rawMedia.initialPlaybackRate > 0 &&
                        rawMedia.initialPlaybackRate <= 4
                            ? Number(rawMedia.initialPlaybackRate)
                            : 1;
                    room.playback = {
                        status: initialStatus,
                        positionMs: initialPositionMs,
                        playbackRate: initialPlaybackRate,
                        updatedAtServerMs: now,
                        resumeAfterBuffer: false,
                    };
                    this.clearAllBuffering(room, this.getActiveRoomSockets());
                    await this.ctx.storage.deleteAlarm();
                }

                room.seq += 1;
                room.lastActorId = peer.id;
                room.lastEventKind = 'media_change';
                this.saveRoom(room);

                this.broadcastRoomState(room, {
                    kind: 'media_change',
                    actorId: peer.id,
                    actorName: peer.name,
                    text: `${peer.name} loaded ${media.title}`,
                });
                break;
            }
            case 'playback_event': {
                if (!peer.inRoom) return;
                const room = this.loadRoom();
                if (!room) return;

                const action = msg.action;
                const isHost = peer.id === room.hostId;
                const oneWayHostMs =
                    Number.isFinite(peer.rttMs) && peer.rttMs > 0 ? Math.round(peer.rttMs / 2) : 0;

                if (action === 'heartbeat') {
                    if (!isHost || room.playback.status !== 'playing') return;
                    const pos = Number(msg.positionMs);
                    if (!Number.isFinite(pos) || pos < 0) return;
                    room.playback.positionMs = Math.round(pos + oneWayHostMs);
                    room.playback.updatedAtServerMs = now;
                    if (Number.isFinite(msg.playbackRate) && msg.playbackRate > 0) {
                        room.playback.playbackRate = msg.playbackRate;
                    }
                    // Keep heartbeat lightweight in memory without writing SQLite every 1.5s
                    this.roomCache = room;
                    this.broadcast({
                        type: 'sync_tick',
                        serverTime: now,
                        seq: room.seq,
                        playback: { ...room.playback },
                    });
                    return;
                }

                if (room.hostOnlyControl && !isHost) {
                    this.sendWs(ws, {
                        type: 'error',
                        code: 'HOST_ONLY',
                        message: 'Host-only playback control is enabled.',
                    });
                    return;
                }

                const requestedPos =
                    Number.isFinite(msg.positionMs) && msg.positionMs >= 0
                        ? Math.round(msg.positionMs)
                        : estimatePositionMs(room.playback, now);
                const requestedRate =
                    Number.isFinite(msg.playbackRate) && msg.playbackRate > 0 && msg.playbackRate <= 4
                        ? Number(msg.playbackRate)
                        : room.playback.playbackRate;

                const activePeers = this.getActiveRoomSockets();
                let notice = null;
                if (action === 'play') {
                    this.clearAllBuffering(room, activePeers);
                    await this.ctx.storage.deleteAlarm();
                    const playPos =
                        Number.isFinite(msg.positionMs) && msg.positionMs >= 0
                            ? Math.round(msg.positionMs) + oneWayHostMs
                            : requestedPos;
                    room.playback = {
                        status: 'playing',
                        positionMs: playPos,
                        playbackRate: requestedRate,
                        updatedAtServerMs: now,
                        resumeAfterBuffer: false,
                    };
                    notice = {
                        kind: 'play',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: `${peer.name} pressed play`,
                    };
                } else if (action === 'pause') {
                    this.clearAllBuffering(room, activePeers);
                    await this.ctx.storage.deleteAlarm();
                    room.playback = {
                        status: 'paused',
                        positionMs: requestedPos,
                        playbackRate: requestedRate,
                        updatedAtServerMs: now,
                        resumeAfterBuffer: false,
                    };
                    notice = {
                        kind: 'pause',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: `${peer.name} paused`,
                    };
                } else if (action === 'seek') {
                    room.playback = {
                        ...room.playback,
                        positionMs: requestedPos,
                        playbackRate: requestedRate,
                        updatedAtServerMs: now,
                    };
                    notice = {
                        kind: 'seek',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: `${peer.name} seeked`,
                    };
                } else if (action === 'rate') {
                    room.playback = {
                        ...room.playback,
                        positionMs: requestedPos,
                        playbackRate: requestedRate,
                        updatedAtServerMs: now,
                    };
                    notice = {
                        kind: 'rate',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: `${peer.name} set speed ${requestedRate}x`,
                    };
                } else {
                    return;
                }

                room.seq += 1;
                room.lastActorId = peer.id;
                room.lastEventKind = action;
                this.saveRoom(room);
                this.broadcastRoomState(room, notice);
                break;
            }
            case 'buffer_state': {
                if (!peer.inRoom) return;
                const room = this.loadRoom();
                if (!room) return;

                const isBuffering = Boolean(msg.buffering);
                if (Boolean(peer.buffering) === isBuffering) return;

                peer.buffering = isBuffering;
                peer.bufferDeadlineMs = isBuffering ? now + BUFFER_SAFETY_TIMEOUT_MS : null;
                this.setPeerAttachment(ws, peer);
                await this.syncAlarm();

                if (isBuffering) {
                    const activePeers = this.getActiveRoomSockets();
                    if (room.playback.status === 'playing' && activePeers.length >= 2) {
                        const frozenPos = estimatePositionMs(room.playback, now);
                        room.playback = {
                            ...room.playback,
                            status: 'buffering',
                            positionMs: frozenPos,
                            updatedAtServerMs: now,
                            resumeAfterBuffer: true,
                        };
                        room.seq += 1;
                        room.lastActorId = peer.id;
                        room.lastEventKind = 'buffering';
                        this.saveRoom(room);
                        this.broadcastRoomState(room, {
                            kind: 'buffering',
                            actorId: peer.id,
                            actorName: peer.name,
                            text: `Waiting for ${peer.name} to buffer…`,
                        });
                        return;
                    }
                    this.broadcastRoomState(room);
                    return;
                }

                await this.evaluateBufferingConsensus(room);
                break;
            }
            case 'force_sync': {
                if (!peer.inRoom) return;
                const room = this.loadRoom();
                if (!room) return;
                if (peer.id !== room.hostId) return;

                this.clearAllBuffering(room, this.getActiveRoomSockets());
                await this.ctx.storage.deleteAlarm();

                const pos =
                    Number.isFinite(msg.positionMs) && msg.positionMs >= 0
                        ? Math.round(msg.positionMs)
                        : estimatePositionMs(room.playback, now);
                const nextStatus =
                    msg.status === 'playing' || msg.status === 'paused'
                        ? msg.status
                        : room.playback.status === 'buffering'
                            ? 'playing'
                            : room.playback.status;
                const nextRate =
                    Number.isFinite(msg.playbackRate) && msg.playbackRate > 0 && msg.playbackRate <= 4
                        ? Number(msg.playbackRate)
                        : room.playback.playbackRate;

                room.playback = {
                    ...room.playback,
                    status: nextStatus,
                    positionMs: pos,
                    playbackRate: nextRate,
                    updatedAtServerMs: now,
                    resumeAfterBuffer: false,
                };
                room.seq += 1;
                room.lastActorId = null;
                room.lastEventKind = 'force_sync';
                this.saveRoom(room);

                this.broadcastRoomState(room, {
                    kind: 'force_sync',
                    actorId: peer.id,
                    actorName: peer.name,
                    text: `${peer.name} synced everyone`,
                });
                break;
            }
            case 'set_room_options': {
                if (!peer.inRoom) return;
                const room = this.loadRoom();
                if (!room || peer.id !== room.hostId) return;
                if (typeof msg.hostOnlyControl === 'boolean') {
                    room.hostOnlyControl = msg.hostOnlyControl;
                    room.seq += 1;
                    room.lastActorId = peer.id;
                    room.lastEventKind = 'options';
                    this.saveRoom(room);
                    this.broadcastRoomState(room, {
                        kind: 'options',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: msg.hostOnlyControl
                            ? 'Host-only playback control enabled'
                            : 'Everyone can control playback',
                    });
                }
                break;
            }
            case 'chat_message': {
                if (!peer.inRoom) return;
                const room = this.loadRoom();
                if (!room) return;

                const text = sanitizeChat(msg.text);
                if (!text) return;

                const recent = (peer.chatTimestamps || []).filter((ts) => now - ts < 3000);
                if (recent.length >= 5) {
                    this.sendWs(ws, {
                        type: 'error',
                        code: 'RATE_LIMITED',
                        message: 'Slow down a little before sending more messages.',
                    });
                    return;
                }
                recent.push(now);
                peer.chatTimestamps = recent;
                this.setPeerAttachment(ws, peer);

                this.broadcast({
                    type: 'chat_message',
                    id: crypto.randomUUID(),
                    senderId: peer.id,
                    senderName: peer.name,
                    isHost: peer.id === room.hostId,
                    text,
                    serverTime: now,
                });
                break;
            }
            default:
                break;
        }
    }

    async alarm() {
        const now = Date.now();
        let timedOutPeer = null;
        for (const { ws, peer } of this.getActiveRoomSockets()) {
            if (peer.buffering && Number.isFinite(peer.bufferDeadlineMs) && peer.bufferDeadlineMs <= now) {
                peer.buffering = false;
                peer.bufferDeadlineMs = null;
                this.setPeerAttachment(ws, peer);
                timedOutPeer = peer;
            }
        }
        await this.syncAlarm();

        if (timedOutPeer) {
            const room = this.loadRoom();
            if (room) {
                await this.evaluateBufferingConsensus(room, {
                    kind: 'buffer_timeout',
                    actorId: timedOutPeer.id,
                    actorName: timedOutPeer.name,
                    text: `${timedOutPeer.name} buffer wait timed out — resuming`,
                });
            }
        }
    }

    async webSocketClose(ws) {
        const peer = this.getPeerAttachment(ws);
        await this.leaveCurrentRoom(ws, peer, false);
        try {
            ws.close(1000, 'Normal closure');
        } catch {
            // already closed
        }
    }

    async webSocketError(ws) {
        const peer = this.getPeerAttachment(ws);
        await this.leaveCurrentRoom(ws, peer, false);
    }
}
