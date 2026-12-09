// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only
/* global describe, beforeEach, afterEach, it, expect, jest */

const PartySyncClient = require('../src/services/PartySync/PartySyncClient');

class MockWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;

    constructor(url) {
        this.url = url;
        this.readyState = MockWebSocket.CONNECTING;
        this.sent = [];
        this.closedWith = null;
        MockWebSocket.instances.push(this);
    }

    send(data) {
        this.sent.push(JSON.parse(data));
    }

    close(code, reason) {
        this.readyState = MockWebSocket.CLOSED;
        this.closedWith = { code, reason };
        if (typeof this.onclose === 'function') {
            this.onclose({ code, reason });
        }
    }

    open() {
        this.readyState = MockWebSocket.OPEN;
        if (typeof this.onopen === 'function') {
            this.onopen();
        }
    }

    receive(payload) {
        if (typeof this.onmessage === 'function') {
            this.onmessage({ data: JSON.stringify(payload) });
        }
    }
}

MockWebSocket.instances = [];

describe('PartySyncClient', () => {
    let originalWebSocket;

    beforeEach(() => {
        MockWebSocket.instances = [];
        originalWebSocket = global.WebSocket;
        global.WebSocket = MockWebSocket;
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
        global.WebSocket = originalWebSocket;
    });

    it('includes a stable clientToken and blocks stale sync_tick while playback ops are in flight', async () => {
        const client = new PartySyncClient();
        const syncTicks = [];
        const rejoins = [];
        const rejections = [];
        client.on('syncTick', (playback, seq) => syncTicks.push({ playback, seq }));
        client.on('roomJoined', (room) => rejoins.push(room));
        client.on('playbackRejected', (msg) => rejections.push(msg));

        const createPromise = client.createRoom('TheChosenOne');
        const ws1 = MockWebSocket.instances[0];
        ws1.open();
        await createPromise;

        const createMsg = ws1.sent.find((m) => m.type === 'create_room');
        expect(createMsg).toBeTruthy();
        expect(createMsg.clientToken).toEqual(client.clientToken);

        ws1.receive({
            type: 'room_created',
            room: {
                code: 'QLRALJ',
                hostId: 'p1',
                selfId: 'p1',
                isHost: true,
                seq: 1,
                lastActorId: 'p1',
                lastEventKind: 'room_created',
                media: { title: 'Eternals', streamHash: 'a'.repeat(40) },
                playback: { status: 'playing', positionMs: 1000, playbackRate: 1, updatedAtServerMs: Date.now() },
                peers: [],
            },
        });

        // Pause sends playback_event and suppresses stale sync_tick until acked
        const sent = client.sendPlaybackEvent('pause', 2000, 1);
        expect(sent).toBe(true);
        expect(client.hasPendingPlaybackOps()).toBe(true);

        ws1.receive({
            type: 'sync_tick',
            seq: 1,
            playback: { status: 'playing', positionMs: 2100, playbackRate: 1, updatedAtServerMs: Date.now() },
        });
        expect(syncTicks).toHaveLength(0);
        expect(client.room.playback.status).toBe('playing');

        // Self room_state ack clears pending op and allows later sync_tick
        ws1.receive({
            type: 'room_state',
            room: {
                code: 'QLRALJ',
                hostId: 'p2',
                selfId: 'p1',
                isHost: false,
                seq: 2,
                lastActorId: 'p1',
                lastEventKind: 'pause',
                media: { title: 'Eternals', streamHash: 'a'.repeat(40) },
                playback: { status: 'paused', positionMs: 2000, playbackRate: 1, updatedAtServerMs: Date.now() },
                peers: [],
            },
        });
        expect(client.hasPendingPlaybackOps()).toBe(false);

        ws1.receive({
            type: 'sync_tick',
            seq: 2,
            playback: { status: 'playing', positionMs: 3000, playbackRate: 1, updatedAtServerMs: Date.now() },
        });
        expect(syncTicks).toHaveLength(1);

        // Unintentional close reconnects fast (600ms) and re-joins with the same clientToken
        ws1.close(1006, 'Drop');
        jest.advanceTimersByTime(600);
        expect(MockWebSocket.instances).toHaveLength(2);
        const ws2 = MockWebSocket.instances[1];
        ws2.open();

        const rejoinMsg = ws2.sent.find((m) => m.type === 'join_room');
        expect(rejoinMsg).toEqual({
            type: 'join_room',
            code: 'QLRALJ',
            name: 'TheChosenOne',
            clientToken: client.clientToken,
        });

        ws2.receive({
            type: 'room_joined',
            room: {
                code: 'QLRALJ',
                hostId: 'p3',
                selfId: 'p3',
                isHost: true,
                seq: 2,
                media: { title: 'Eternals', streamHash: 'a'.repeat(40) },
                playback: { status: 'playing', positionMs: 3500, playbackRate: 1, updatedAtServerMs: Date.now() },
                peers: [],
            },
        });
        expect(rejoins).toHaveLength(1);

        // HOST_ONLY error clears pending ops and emits playbackRejected
        client.sendPlaybackEvent('pause', 4000, 1);
        expect(client.hasPendingPlaybackOps()).toBe(true);
        ws2.receive({ type: 'error', code: 'HOST_ONLY', message: 'Host-only playback control is enabled.' });
        expect(client.hasPendingPlaybackOps()).toBe(false);
        expect(rejections).toEqual(['Host-only playback control is enabled.']);

        // transferHost only works when current client is host and target differs from selfId
        expect(client.transferHost('p3')).toBe(false);
        expect(client.transferHost('p2')).toBe(true);
        const transferMsg = ws2.sent.find((m) => m.type === 'transfer_host');
        expect(transferMsg).toEqual({ type: 'transfer_host', targetId: 'p2' });

        client.disconnect();
    });
});
