import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createPartySyncServer } from '../src/server.js';

function connectClient(url) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        const queue = [];
        const waiters = [];

        ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8'));
            const idx = waiters.findIndex((w) => w.predicate(msg));
            if (idx !== -1) {
                const [waiter] = waiters.splice(idx, 1);
                waiter.resolve(msg);
            } else {
                queue.push(msg);
            }
        });

        ws.on('open', () => {
            const nextMessage = (predicate, timeoutMs = 3000) => {
                const qIdx = queue.findIndex(predicate);
                if (qIdx !== -1) {
                    const [found] = queue.splice(qIdx, 1);
                    return Promise.resolve(found);
                }
                return new Promise((res, rej) => {
                    const timer = setTimeout(() => {
                        const i = waiters.findIndex((w) => w.resolve === res);
                        if (i !== -1) waiters.splice(i, 1);
                        rej(new Error(`Timed out waiting for WS message. Queue=${JSON.stringify(queue)}`));
                    }, timeoutMs);
                    waiters.push({
                        predicate,
                        resolve: (msg) => {
                            clearTimeout(timer);
                            res(msg);
                        },
                    });
                });
            };
            resolve({ ws, nextMessage });
        });

        ws.on('error', reject);
    });
}

test('PartySync server end-to-end room, playback, buffering consensus, chat, and host failover', async () => {
    const srv = createPartySyncServer({ port: 0, host: '127.0.0.1' });
    const { port } = await srv.start();
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    let hostClient;
    let guestClient;

    try {
        // 1. Health endpoint
        const healthRes = await fetch(`${baseHttp}/health`);
        assert.equal(healthRes.status, 200);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.ok, true);

        // 2. Connect host & create room
        hostClient = await connectClient(baseWs);
        const welcomeHost = await hostClient.nextMessage((m) => m.type === 'welcome');
        assert.ok(welcomeHost.clientId);

        hostClient.ws.send(JSON.stringify({ type: 'create_room', name: 'Alex' }));
        const created = await hostClient.nextMessage((m) => m.type === 'room_created');
        const code = created.room.code;
        assert.equal(code.length, 6);
        assert.equal(created.room.isHost, true);

        const hostCreatedId = created.room.selfId;
        assert.equal(created.room.lastActorId, hostCreatedId);
        assert.equal(created.room.lastEventKind, 'room_created');

        // Solo host buffering must NOT pause playback
        hostClient.ws.send(JSON.stringify({ type: 'playback_event', action: 'play', positionMs: 1000, playbackRate: 1 }));
        await hostClient.nextMessage((m) => m.type === 'room_state' && m.room.playback.status === 'playing');
        hostClient.ws.send(JSON.stringify({ type: 'buffer_state', buffering: true, positionMs: 1000 }));
        const soloBuffer = await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.peers[0]?.buffering === true
        );
        assert.equal(soloBuffer.room.playback.status, 'playing');
        hostClient.ws.send(JSON.stringify({ type: 'buffer_state', buffering: false, positionMs: 1000 }));
        await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.peers[0]?.buffering === false
        );
        hostClient.ws.send(JSON.stringify({ type: 'playback_event', action: 'pause', positionMs: 0, playbackRate: 1 }));
        await hostClient.nextMessage((m) => m.type === 'room_state' && m.room.playback.status === 'paused');

        // 3. Connect guest & join room
        guestClient = await connectClient(baseWs);
        await guestClient.nextMessage((m) => m.type === 'welcome');
        guestClient.ws.send(JSON.stringify({ type: 'join_room', code, name: 'Sam' }));

        const joined = await guestClient.nextMessage((m) => m.type === 'room_joined');
        assert.equal(joined.room.code, code);
        assert.equal(joined.room.isHost, false);
        assert.equal(joined.room.peers.length, 2);
        await guestClient.nextMessage((m) => m.type === 'room_state' && m.notice?.kind === 'peer_joined');

        const hostSawGuest = await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.peers.length === 2
        );
        assert.equal(hostSawGuest.room.peers[1].name, 'Sam');

        // 4. Media change broadcast
        hostClient.ws.send(
            JSON.stringify({
                type: 'media_change',
                media: {
                    playerPath: '/player/http%3A%2F%2Fexample.com/movie/tt123',
                    title: 'Big Buck Bunny',
                },
            })
        );
        const guestMedia = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.media?.title === 'Big Buck Bunny'
        );
        assert.equal(guestMedia.room.media.playerPath, '/player/http%3A%2F%2Fexample.com/movie/tt123');
        assert.equal(guestMedia.room.lastActorId, hostCreatedId);
        assert.equal(guestMedia.room.lastEventKind, 'media_change');

        // 4b. Debrid URL sanitization strips private API keys and exposes public infoHash + fileIdx
        hostClient.ws.send(
            JSON.stringify({
                type: 'media_change',
                media: {
                    streamUrl:
                        'https://torrentio.strem.fun/resolve/realdebrid/SECRET_API_KEY_12345/0123456789abcdef0123456789abcdef01234567/2/episode.mkv',
                    playerPath:
                        '/player/encoded/https%3A%2F%2Ftorrentio.strem.fun%2Frealdebrid%3DSECRET_API_KEY_12345%2Fmanifest.json',
                    detailPath: '/detail/series/tt0944947/tt0944947:1:2',
                    title: 'Debrid Episode',
                },
            })
        );
        const debridMedia = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.media?.title === 'Debrid Episode'
        );
        assert.equal(debridMedia.room.media.streamUrl, null);
        assert.equal(debridMedia.room.media.playerPath, null);
        assert.equal(debridMedia.room.media.isDebridSanitized, true);
        assert.equal(debridMedia.room.media.streamHash, '0123456789abcdef0123456789abcdef01234567');
        assert.equal(debridMedia.room.media.fileIdx, 2);
        assert.ok(!JSON.stringify(debridMedia).includes('SECRET_API_KEY_12345'));

        // 5. Playback events (play + seek)
        hostClient.ws.send(
            JSON.stringify({
                type: 'playback_event',
                action: 'play',
                positionMs: 12000,
                playbackRate: 1,
            })
        );
        const guestPlay = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.playback.status === 'playing'
        );
        assert.equal(guestPlay.room.playback.positionMs, 12000);
        assert.equal(guestPlay.room.lastActorId, hostCreatedId);
        assert.equal(guestPlay.room.lastEventKind, 'play');

        // 6. Buffering consensus: guest buffers at 0 -> room freezes >= 12000 (does not rewind) -> resumes
        guestClient.ws.send(
            JSON.stringify({
                type: 'buffer_state',
                buffering: true,
                positionMs: 0,
            })
        );
        const hostBuffering = await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.playback.status === 'buffering'
        );
        assert.equal(hostBuffering.room.playback.resumeAfterBuffer, true);
        assert.ok(hostBuffering.room.playback.positionMs >= 12000);

        guestClient.ws.send(
            JSON.stringify({
                type: 'buffer_state',
                buffering: false,
            })
        );
        const hostResumed = await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.playback.status === 'playing'
        );
        assert.equal(hostResumed.room.playback.resumeAfterBuffer, false);

        // 6b. Non-host force_sync is ignored; Host force_sync updates everyone
        guestClient.ws.send(JSON.stringify({ type: 'force_sync', positionMs: 500, status: 'paused', playbackRate: 1 }));
        hostClient.ws.send(JSON.stringify({ type: 'force_sync', positionMs: 30000, status: 'playing', playbackRate: 1 }));
        const guestForced = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.lastEventKind === 'force_sync'
        );
        assert.equal(guestForced.room.playback.positionMs, 30000);
        assert.equal(guestForced.room.playback.status, 'playing');
        assert.equal(guestForced.room.playback.playbackRate, 1);

        // 6c. Host exits stream (media: null) -> room.media cleared & playback reset
        hostClient.ws.send(JSON.stringify({ type: 'media_change', media: null }));
        const guestCleared = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.lastEventKind === 'media_cleared'
        );
        assert.equal(guestCleared.room.media, null);
        assert.equal(guestCleared.room.playback.status, 'paused');
        assert.equal(guestCleared.room.playback.positionMs, 0);
        assert.equal(guestCleared.notice?.kind, 'media_cleared');

        // 7. Chat message
        guestClient.ws.send(JSON.stringify({ type: 'chat_message', text: 'Ready!' }));
        const hostChat = await hostClient.nextMessage((m) => m.type === 'chat_message');
        assert.equal(hostChat.senderName, 'Sam');
        assert.equal(hostChat.text, 'Ready!');

        // 8. Host disconnect promotes guest to host
        hostClient.ws.close();
        const guestPromoted = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === true
        );
        assert.equal(guestPromoted.room.peers.length, 1);
        assert.equal(guestPromoted.room.isHost, true);
    } finally {
        hostClient?.ws?.close();
        guestClient?.ws?.close();
        await srv.stop();
    }
});

test('PartySync server keepalive preserves active rooms and allows late guest join', async () => {
    const srv = createPartySyncServer({ port: 0, host: '127.0.0.1', keepaliveMs: 80 });
    const { port } = await srv.start();
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    let hostClient;
    let guestClient;

    try {
        hostClient = await connectClient(baseWs);
        await hostClient.nextMessage((m) => m.type === 'welcome');
        hostClient.ws.send(JSON.stringify({ type: 'create_room', name: 'Host' }));
        const created = await hostClient.nextMessage((m) => m.type === 'room_created');
        const code = created.room.code;

        // Wait across multiple keepalive cycles (320ms > 3 * 80ms)
        await new Promise((resolve) => setTimeout(resolve, 320));

        guestClient = await connectClient(baseWs);
        await guestClient.nextMessage((m) => m.type === 'welcome');
        guestClient.ws.send(JSON.stringify({ type: 'join_room', code, name: 'Guest' }));
        const joined = await guestClient.nextMessage((m) => m.type === 'room_joined');
        assert.equal(joined.room.code, code);
        assert.equal(joined.room.peers.length, 2);

        const healthRes = await fetch(`${baseHttp}/health`);
        const healthJson = await healthRes.json();
        assert.equal(healthJson.rooms, 1);
        assert.equal(healthJson.clients, 2);
    } finally {
        hostClient?.ws?.close();
        guestClient?.ws?.close();
        await srv.stop();
    }
});
