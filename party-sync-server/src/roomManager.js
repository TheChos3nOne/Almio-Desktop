import crypto from 'node:crypto';
import {
    BUFFER_SAFETY_TIMEOUT_MS,
    MAX_ROOM_PEERS,
    estimatePositionMs,
    generateRoomCode,
    mediaIdentityKey,
    normalizeRoomCode,
    sanitizeChat,
    sanitizeMedia,
    sanitizeName,
} from './protocol.js';

export class RoomManager {
    constructor() {
        /** @type {Map<string, any>} */
        this.rooms = new Map();
    }

    send(ws, payload) {
        if (!ws || ws.readyState !== 1) return;
        ws.send(JSON.stringify(payload));
    }

    broadcast(room, payload, excludeClientId = null) {
        const serialized = JSON.stringify(payload);
        for (const peer of room.peers.values()) {
            if (excludeClientId && peer.id === excludeClientId) continue;
            if (peer.ws && peer.ws.readyState === 1) {
                peer.ws.send(serialized);
            }
        }
    }

    serializeRoom(room, forClientId = null) {
        const now = Date.now();
        const peers = [];
        for (const peer of room.peers.values()) {
            peers.push({
                id: peer.id,
                name: peer.name,
                isHost: peer.id === room.hostId,
                buffering: Boolean(peer.buffering),
                rttMs: peer.rttMs ?? null,
                joinedAt: peer.joinedAt,
            });
        }
        return {
            code: room.code,
            hostId: room.hostId,
            selfId: forClientId,
            isHost: forClientId ? forClientId === room.hostId : false,
            hostOnlyControl: room.hostOnlyControl,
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
                resumeAfterBuffer: room.playback.resumeAfterBuffer,
            },
            peers,
        };
    }

    broadcastRoomState(room, notice = null) {
        const now = Date.now();
        for (const peer of room.peers.values()) {
            this.send(peer.ws, {
                type: 'room_state',
                serverTime: now,
                room: this.serializeRoom(room, peer.id),
                notice,
            });
        }
    }

    createRoom(ws, client, rawName) {
        this.leaveRoom(client);

        const code = generateRoomCode(this.rooms);
        const now = Date.now();
        client.name = sanitizeName(rawName, client.name || 'Host');

        const peer = {
            id: client.id,
            name: client.name,
            joinedAt: now,
            buffering: false,
            bufferTimer: null,
            rttMs: client.rttMs ?? null,
            chatTimestamps: [],
            ws,
        };

        const room = {
            code,
            hostId: client.id,
            createdAt: now,
            hostOnlyControl: false,
            seq: 1,
            lastActorId: client.id,
            lastEventKind: 'room_created',
            media: null,
            playback: {
                status: 'paused',
                positionMs: 0,
                playbackRate: 1,
                updatedAtServerMs: now,
                resumeAfterBuffer: false,
            },
            peers: new Map([[client.id, peer]]),
        };

        this.rooms.set(code, room);
        client.roomCode = code;

        this.send(ws, {
            type: 'room_created',
            serverTime: now,
            room: this.serializeRoom(room, client.id),
        });
        return room;
    }

    joinRoom(ws, client, rawCode, rawName) {
        const code = normalizeRoomCode(rawCode);
        const room = this.rooms.get(code);
        if (!room) {
            this.send(ws, {
                type: 'error',
                code: 'ROOM_NOT_FOUND',
                message: `Room "${code || rawCode}" was not found.`,
            });
            return null;
        }
        if (room.peers.size >= MAX_ROOM_PEERS && !room.peers.has(client.id)) {
            this.send(ws, {
                type: 'error',
                code: 'ROOM_FULL',
                message: `Room ${code} is full (max ${MAX_ROOM_PEERS} viewers).`,
            });
            return null;
        }

        if (client.roomCode && client.roomCode !== code) {
            this.leaveRoom(client);
        }

        const now = Date.now();
        client.name = sanitizeName(rawName, client.name || 'Guest');

        const existing = room.peers.get(client.id);
        if (existing?.bufferTimer) {
            clearTimeout(existing.bufferTimer);
        }

        const peer = {
            id: client.id,
            name: client.name,
            joinedAt: existing?.joinedAt ?? now,
            buffering: false,
            bufferTimer: null,
            rttMs: client.rttMs ?? null,
            chatTimestamps: existing?.chatTimestamps ?? [],
            ws,
        };

        room.peers.set(client.id, peer);
        client.roomCode = code;

        this.send(ws, {
            type: 'room_joined',
            serverTime: now,
            room: this.serializeRoom(room, client.id),
        });
        this.broadcastRoomState(room, {
            kind: 'peer_joined',
            actorId: client.id,
            actorName: peer.name,
            text: `${peer.name} joined the party`,
        });
        return room;
    }

    leaveRoom(client) {
        if (!client.roomCode) return;
        const room = this.rooms.get(client.roomCode);
        client.roomCode = null;
        if (!room) return;

        const peer = room.peers.get(client.id);
        if (peer?.bufferTimer) {
            clearTimeout(peer.bufferTimer);
            peer.bufferTimer = null;
        }
        room.peers.delete(client.id);

        if (room.peers.size === 0) {
            this.rooms.delete(room.code);
            return;
        }

        const leftName = peer?.name || 'Someone';
        let notice = {
            kind: 'peer_left',
            actorId: client.id,
            actorName: leftName,
            text: `${leftName} left the party`,
        };

        if (room.hostId === client.id) {
            const nextHost = room.peers.values().next().value;
            if (nextHost) {
                room.hostId = nextHost.id;
                notice = {
                    kind: 'host_changed',
                    actorId: nextHost.id,
                    actorName: nextHost.name,
                    text: `${leftName} left — ${nextHost.name} is now host`,
                };
            }
        }

        this.evaluateBufferingConsensus(room, notice);
    }

    handleMediaChange(client, rawMedia) {
        const room = this.getClientRoom(client);
        if (!room) return;
        if (client.id !== room.hostId) {
            this.send(client.ws, {
                type: 'error',
                code: 'HOST_ONLY',
                message: 'Only the room host can change the stream.',
            });
            return;
        }

        if (rawMedia === null) {
            if (!room.media) return;
            const now = Date.now();
            room.media = null;
            room.playback = {
                status: 'paused',
                positionMs: 0,
                playbackRate: 1,
                updatedAtServerMs: now,
                resumeAfterBuffer: false,
            };
            this.clearAllBuffering(room);
            room.seq += 1;
            room.lastActorId = client.id;
            room.lastEventKind = 'media_cleared';

            this.broadcastRoomState(room, {
                kind: 'media_cleared',
                actorId: client.id,
                actorName: client.name,
                text: `${client.name} exited the stream`,
            });
            return;
        }

        const media = sanitizeMedia(rawMedia);
        if (!media) return;

        const now = Date.now();
        const sameStream = Boolean(
            room.media && mediaIdentityKey(room.media) === mediaIdentityKey(media)
        );

        room.media = media;
        if (!sameStream) {
            const initialStatus = rawMedia?.initialStatus === 'playing' ? 'playing' : 'paused';
            const initialPositionMs = Number.isFinite(rawMedia?.initialPositionMs) && rawMedia.initialPositionMs >= 0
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
            this.clearAllBuffering(room);
        }
        room.seq += 1;
        room.lastActorId = client.id;
        room.lastEventKind = 'media_change';

        this.broadcastRoomState(room, {
            kind: 'media_change',
            actorId: client.id,
            actorName: client.name,
            text: `${client.name} loaded ${media.title}`,
        });
    }

    handlePlaybackEvent(client, msg) {
        const room = this.getClientRoom(client);
        if (!room) return;
        const peer = room.peers.get(client.id);
        if (!peer) return;

        const action = msg.action;
        const isHost = client.id === room.hostId;
        const now = Date.now();
        const oneWayHostMs = Number.isFinite(peer.rttMs) && peer.rttMs > 0 ? Math.round(peer.rttMs / 2) : 0;

        if (action === 'heartbeat') {
            if (!isHost || room.playback.status !== 'playing') return;
            const pos = Number(msg.positionMs);
            if (!Number.isFinite(pos) || pos < 0) return;
            room.playback.positionMs = Math.round(pos + oneWayHostMs);
            room.playback.updatedAtServerMs = now;
            if (Number.isFinite(msg.playbackRate) && msg.playbackRate > 0) {
                room.playback.playbackRate = msg.playbackRate;
            }
            this.broadcast(room, {
                type: 'sync_tick',
                serverTime: now,
                seq: room.seq,
                playback: { ...room.playback },
            });
            return;
        }

        if (room.hostOnlyControl && !isHost) {
            this.send(client.ws, {
                type: 'error',
                code: 'HOST_ONLY',
                message: 'Host-only playback control is enabled.',
            });
            return;
        }

        const requestedPos = Number.isFinite(msg.positionMs) && msg.positionMs >= 0
            ? Math.round(msg.positionMs)
            : estimatePositionMs(room.playback, now);
        const requestedRate = Number.isFinite(msg.playbackRate) && msg.playbackRate > 0 && msg.playbackRate <= 4
            ? Number(msg.playbackRate)
            : room.playback.playbackRate;

        let notice = null;
        if (action === 'play') {
            this.clearAllBuffering(room);
            const playPos = Number.isFinite(msg.positionMs) && msg.positionMs >= 0
                ? Math.round(msg.positionMs) + oneWayHostMs
                : requestedPos;
            room.playback = {
                status: 'playing',
                positionMs: playPos,
                playbackRate: requestedRate,
                updatedAtServerMs: now,
                resumeAfterBuffer: false,
            };
            notice = { kind: 'play', actorId: client.id, actorName: peer.name, text: `${peer.name} pressed play` };
        } else if (action === 'pause') {
            this.clearAllBuffering(room);
            room.playback = {
                status: 'paused',
                positionMs: requestedPos,
                playbackRate: requestedRate,
                updatedAtServerMs: now,
                resumeAfterBuffer: false,
            };
            notice = { kind: 'pause', actorId: client.id, actorName: peer.name, text: `${peer.name} paused` };
        } else if (action === 'seek') {
            room.playback = {
                ...room.playback,
                positionMs: requestedPos,
                playbackRate: requestedRate,
                updatedAtServerMs: now,
            };
            notice = { kind: 'seek', actorId: client.id, actorName: peer.name, text: `${peer.name} seeked` };
        } else if (action === 'rate') {
            room.playback = {
                ...room.playback,
                positionMs: requestedPos,
                playbackRate: requestedRate,
                updatedAtServerMs: now,
            };
            notice = { kind: 'rate', actorId: client.id, actorName: peer.name, text: `${peer.name} set speed ${requestedRate}x` };
        } else {
            return;
        }

        room.seq += 1;
        room.lastActorId = client.id;
        room.lastEventKind = action;
        this.broadcastRoomState(room, notice);
    }

    handleBufferState(client, msg) {
        const room = this.getClientRoom(client);
        if (!room) return;
        const peer = room.peers.get(client.id);
        if (!peer) return;

        const isBuffering = Boolean(msg.buffering);
        if (peer.buffering === isBuffering) return;

        if (peer.bufferTimer) {
            clearTimeout(peer.bufferTimer);
            peer.bufferTimer = null;
        }

        peer.buffering = isBuffering;
        const now = Date.now();

        if (isBuffering) {
            peer.bufferTimer = setTimeout(() => {
                peer.bufferTimer = null;
                if (peer.buffering && room.peers.has(peer.id)) {
                    peer.buffering = false;
                    this.evaluateBufferingConsensus(room, {
                        kind: 'buffer_timeout',
                        actorId: peer.id,
                        actorName: peer.name,
                        text: `${peer.name} buffer wait timed out — resuming`,
                    });
                }
            }, BUFFER_SAFETY_TIMEOUT_MS);

            if (room.playback.status === 'playing' && room.peers.size >= 2) {
                const frozenPos = estimatePositionMs(room.playback, now);
                room.playback = {
                    ...room.playback,
                    status: 'buffering',
                    positionMs: frozenPos,
                    updatedAtServerMs: now,
                    resumeAfterBuffer: true,
                };
                room.seq += 1;
                room.lastActorId = client.id;
                room.lastEventKind = 'buffering';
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

        this.evaluateBufferingConsensus(room);
    }

    evaluateBufferingConsensus(room, fallbackNotice = null) {
        const anyBuffering = Array.from(room.peers.values()).some((p) => p.buffering);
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
            this.broadcastRoomState(room, {
                kind: 'buffer_ready',
                text: 'Everyone ready — resuming playback',
            });
            return;
        }
        this.broadcastRoomState(room, fallbackNotice);
    }

    handleForceSync(client, msg) {
        const room = this.getClientRoom(client);
        if (!room) return;
        const peer = room.peers.get(client.id);
        if (!peer) return;
        if (client.id !== room.hostId) {
            return;
        }

        const now = Date.now();
        this.clearAllBuffering(room);
        const pos = Number.isFinite(msg.positionMs) && msg.positionMs >= 0
            ? Math.round(msg.positionMs)
            : estimatePositionMs(room.playback, now);
        const nextStatus = msg.status === 'playing' || msg.status === 'paused'
            ? msg.status
            : (room.playback.status === 'buffering' ? 'playing' : room.playback.status);
        const nextRate = Number.isFinite(msg.playbackRate) && msg.playbackRate > 0 && msg.playbackRate <= 4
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
        this.broadcastRoomState(room, {
            kind: 'force_sync',
            actorId: client.id,
            actorName: peer.name,
            text: `${peer.name} synced everyone`,
        });
    }

    handleSetRoomOptions(client, msg) {
        const room = this.getClientRoom(client);
        if (!room || client.id !== room.hostId) return;
        if (typeof msg.hostOnlyControl === 'boolean') {
            room.hostOnlyControl = msg.hostOnlyControl;
            room.seq += 1;
            room.lastActorId = client.id;
            room.lastEventKind = 'options';
            this.broadcastRoomState(room, {
                kind: 'options',
                actorId: client.id,
                actorName: client.name,
                text: msg.hostOnlyControl
                    ? 'Host-only playback control enabled'
                    : 'Everyone can control playback',
            });
        }
    }

    handleChatMessage(client, msg) {
        const room = this.getClientRoom(client);
        if (!room) return;
        const peer = room.peers.get(client.id);
        if (!peer) return;

        const text = sanitizeChat(msg.text);
        if (!text) return;

        const now = Date.now();
        peer.chatTimestamps = peer.chatTimestamps.filter((ts) => now - ts < 3000);
        if (peer.chatTimestamps.length >= 5) {
            this.send(client.ws, {
                type: 'error',
                code: 'RATE_LIMITED',
                message: 'Slow down a little before sending more messages.',
            });
            return;
        }
        peer.chatTimestamps.push(now);

        this.broadcast(room, {
            type: 'chat_message',
            id: crypto.randomUUID(),
            senderId: peer.id,
            senderName: peer.name,
            isHost: peer.id === room.hostId,
            text,
            serverTime: now,
        });
    }

    clearAllBuffering(room) {
        for (const peer of room.peers.values()) {
            peer.buffering = false;
            if (peer.bufferTimer) {
                clearTimeout(peer.bufferTimer);
                peer.bufferTimer = null;
            }
        }
    }

    getClientRoom(client) {
        if (!client.roomCode) return null;
        return this.rooms.get(client.roomCode) || null;
    }

    destroy() {
        for (const room of this.rooms.values()) {
            this.clearAllBuffering(room);
        }
        this.rooms.clear();
    }
}
