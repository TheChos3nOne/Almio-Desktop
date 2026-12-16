// Copyright (C) 2026 Almoukhtar Amiouni
// SPDX-License-Identifier: GPL-2.0-only
/* global describe, beforeEach, afterEach, it, expect, jest */

const PartySyncClient = require('../src/services/PartySync/PartySyncClient');
const {
    computeAdaptiveSyncThresholds,
    computePendingOpTimeoutMs,
    shouldReconcileSelfEcho,
    shouldAdoptHostInitialPlay,
    shouldReportPlaybackTime,
} = require('../src/services/PartySync/syncThresholds');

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

    it('computes RTT-scaled sync thresholds and pending op timeouts', () => {
        expect(computeAdaptiveSyncThresholds(null)).toEqual({
            hardSeekDriftMs: 1000,
            softRateDriftMs: 120,
            hardSeekCooldownMs: 4000,
            bufferDebounceMs: 450,
        });
        expect(computeAdaptiveSyncThresholds(120)).toEqual({
            hardSeekDriftMs: 1000,
            softRateDriftMs: 120,
            hardSeekCooldownMs: 4000,
            bufferDebounceMs: 450,
        });
        expect(computeAdaptiveSyncThresholds(700)).toEqual({
            hardSeekDriftMs: 1750,
            softRateDriftMs: 370,
            hardSeekCooldownMs: 5500,
            bufferDebounceMs: 950,
        });
        expect(computeAdaptiveSyncThresholds(3000)).toEqual({
            hardSeekDriftMs: 3000,
            softRateDriftMs: 600,
            hardSeekCooldownMs: 10000,
            bufferDebounceMs: 1500,
        });

        expect(computePendingOpTimeoutMs(50)).toBe(2500);
        expect(computePendingOpTimeoutMs(700)).toBe(3300);
        expect(computePendingOpTimeoutMs(3000)).toBe(8000);
    });

    it('rejects high-RTT pong spikes while blending low-RTT clock offset updates', async () => {
        jest.setSystemTime(1_000_000);
        const client = new PartySyncClient();
        const connectPromise = client.connect('wss://example.com');
        const ws = MockWebSocket.instances[0];
        ws.open();
        await connectPromise;

        // Baseline 80ms RTT pong: clientTime = now - 80, serverTime = now + 1000 - 40 => sampleOffset = 1000
        jest.setSystemTime(1_001_000);
        ws.receive({
            type: 'pong',
            clientTime: 1_001_000 - 80,
            serverTime: 1_001_000 + 1000 - 40,
        });
        expect(client.clockOffsetMs).toBe(1000);

        // Jitter spike 1200ms RTT pong (> 80 * 1.35 + 40) with skewed serverTime must NOT drag clockOffsetMs
        jest.setSystemTime(1_002_000);
        ws.receive({
            type: 'pong',
            clientTime: 1_002_000 - 1200,
            serverTime: 1_002_000 + 5000 - 600,
        });
        expect(client.clockOffsetMs).toBe(1000);

        // Lower-RTT 50ms pong with true offset 1040 improves clockOffsetMs smoothly (50/50 blend -> 1020)
        jest.setSystemTime(1_003_000);
        ws.receive({
            type: 'pong',
            clientTime: 1_003_000 - 50,
            serverTime: 1_003_000 + 1040 - 25,
        });
        expect(client.clockOffsetMs).toBe(1020);

        client.disconnect();
    });

    it('skips host media_change self-echo and adopts initial play cleanly', () => {
        expect(shouldReconcileSelfEcho({
            isHost: true,
            eventKind: 'media_change',
            hasPendingOps: false,
            localPaused: false,
            remotePaused: true,
        })).toBe(false);
        expect(shouldReconcileSelfEcho({
            isHost: true,
            eventKind: 'pause',
            hasPendingOps: false,
            localPaused: false,
            remotePaused: true,
        })).toBe(true);
        expect(shouldReconcileSelfEcho({
            isHost: true,
            eventKind: 'play',
            hasPendingOps: true,
            localPaused: false,
            remotePaused: true,
        })).toBe(false);

        expect(shouldAdoptHostInitialPlay({
            isHost: true,
            streamLoaded: true,
            localPaused: false,
            roomPlaybackStatus: 'paused',
            lastEventKind: 'media_change',
            alreadySynced: false,
        })).toBe(true);
        expect(shouldAdoptHostInitialPlay({
            isHost: true,
            streamLoaded: true,
            localPaused: false,
            roomPlaybackStatus: 'paused',
            lastEventKind: 'pause',
            alreadySynced: false,
        })).toBe(false);
    });

    it('blocks timeChanged reporting before duration is valid on non-live streams', () => {
        expect(shouldReportPlaybackTime({
            isCurrentStreamLoaded: false,
            seeking: false,
            livePlayback: false,
            time: 1000,
            duration: 120000,
        })).toBe(false);
        expect(shouldReportPlaybackTime({
            isCurrentStreamLoaded: true,
            seeking: false,
            livePlayback: false,
            time: 1500,
            duration: null,
        })).toBe(false);
        expect(shouldReportPlaybackTime({
            isCurrentStreamLoaded: true,
            seeking: false,
            livePlayback: false,
            time: 1500,
            duration: 0,
        })).toBe(false);
        expect(shouldReportPlaybackTime({
            isCurrentStreamLoaded: true,
            seeking: false,
            livePlayback: true,
            time: 1500,
            duration: null,
        })).toBe(true);
        expect(shouldReportPlaybackTime({
            isCurrentStreamLoaded: true,
            seeking: false,
            livePlayback: false,
            time: 1500,
            duration: 120000,
        })).toBe(true);
    });
});
