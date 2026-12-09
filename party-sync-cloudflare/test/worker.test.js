import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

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
            const nextMessage = (predicate, timeoutMs = 5000) => {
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

async function waitForHealth(baseHttp, timeoutMs = 25_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`${baseHttp}/health`);
            if (res.ok) return res.json();
        } catch {
            // keep polling until wrangler dev binds
        }
        await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`wrangler dev did not become healthy at ${baseHttp}/health within ${timeoutMs}ms`);
}

function killProcessTree(child) {
    if (!child || !child.pid) return;
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
        try {
            child.kill('SIGTERM');
        } catch {
            // ignore
        }
    }
}

test('Cloudflare Durable Objects PartySync end-to-end flow', async () => {
    const port = 8799;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    const wranglerBin = path.join(
        projectRoot,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
    );

    const logs = [];
    const child = spawn(
        wranglerBin,
        ['dev', '--local', '--port', String(port), '--inspector-port', '0'],
        {
            cwd: projectRoot,
            shell: process.platform === 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
        }
    );

    child.stdout.on('data', (chunk) => logs.push(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => logs.push(chunk.toString('utf8')));

    let hostClient;
    let guestClient;
    let missingClient;

    try {
        const health = await waitForHealth(baseHttp);
        assert.equal(health.ok, true);
        assert.equal(health.runtime, 'cloudflare-durable-objects');

        // Missing room returns ROOM_NOT_FOUND
        missingClient = await connectClient(`${baseWs}/?room=ZZZZZZ`);
        await missingClient.nextMessage((m) => m.type === 'welcome');
        missingClient.ws.send(JSON.stringify({ type: 'join_room', code: 'ZZZZZZ', name: 'Lost' }));
        const errMsg = await missingClient.nextMessage((m) => m.type === 'error');
        assert.equal(errMsg.code, 'ROOM_NOT_FOUND');
        missingClient.ws.close();

        // Host creates room via ?action=create
        hostClient = await connectClient(`${baseWs}/?action=create`);
        await hostClient.nextMessage((m) => m.type === 'welcome');
        hostClient.ws.send(JSON.stringify({ type: 'create_room', name: 'Alex' }));
        const created = await hostClient.nextMessage((m) => m.type === 'room_created');
        const code = created.room.code;
        assert.equal(code.length, 6);
        assert.equal(created.room.isHost, true);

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

        // Guest joins via ?room=CODE
        guestClient = await connectClient(`${baseWs}/?room=${code}`);
        await guestClient.nextMessage((m) => m.type === 'welcome');
        guestClient.ws.send(JSON.stringify({ type: 'join_room', code, name: 'Sam' }));
        const joined = await guestClient.nextMessage((m) => m.type === 'room_joined');
        assert.equal(joined.room.code, code);
        assert.equal(joined.room.isHost, false);
        assert.equal(joined.room.peers.length, 2);
        await guestClient.nextMessage((m) => m.type === 'room_state' && m.notice?.kind === 'peer_joined');

        // Media change with initial playing timestamp
        hostClient.ws.send(
            JSON.stringify({
                type: 'media_change',
                media: {
                    playerPath: '/player/http%3A%2F%2Fexample.com/movie/tt123',
                    title: 'Big Buck Bunny',
                    initialStatus: 'playing',
                    initialPositionMs: 5000,
                    initialPlaybackRate: 1,
                },
            })
        );
        const guestMedia = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.media?.title === 'Big Buck Bunny'
        );
        assert.equal(guestMedia.room.playback.status, 'playing');
        assert.equal(guestMedia.room.playback.positionMs, 5000);
        assert.equal(guestMedia.room.lastEventKind, 'media_change');

        // Heartbeat -> sync_tick
        hostClient.ws.send(
            JSON.stringify({
                type: 'playback_event',
                action: 'heartbeat',
                positionMs: 12000,
                playbackRate: 1,
            })
        );
        const tick = await guestClient.nextMessage((m) => m.type === 'sync_tick');
        assert.equal(tick.playback.positionMs, 12000);

        // 2-peer buffering consensus (no rewind below 12000) & resume
        guestClient.ws.send(JSON.stringify({ type: 'buffer_state', buffering: true, positionMs: 0 }));
        const hostBuffering = await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.playback.status === 'buffering'
        );
        assert.equal(hostBuffering.room.playback.resumeAfterBuffer, true);
        assert.ok(hostBuffering.room.playback.positionMs >= 12000);

        guestClient.ws.send(JSON.stringify({ type: 'buffer_state', buffering: false, positionMs: 12000 }));
        const hostResumed = await hostClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.playback.status === 'playing'
        );
        assert.equal(hostResumed.room.playback.resumeAfterBuffer, false);

        // Non-host force_sync ignored; host force_sync updates everyone
        guestClient.ws.send(JSON.stringify({ type: 'force_sync', positionMs: 500, status: 'paused', playbackRate: 1 }));
        hostClient.ws.send(JSON.stringify({ type: 'force_sync', positionMs: 30000, status: 'playing', playbackRate: 1 }));
        const forced = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.lastEventKind === 'force_sync'
        );
        assert.equal(forced.room.playback.positionMs, 30000);
        assert.equal(forced.room.playback.status, 'playing');

        // Debrid URL sanitization strips private API keys and exposes public infoHash + fileIdx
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

        // Host exits stream (media: null) -> media cleared, playback reset, guests notified
        hostClient.ws.send(JSON.stringify({ type: 'media_change', media: null }));
        const clearedState = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.lastEventKind === 'media_cleared'
        );
        assert.equal(clearedState.room.media, null);
        assert.equal(clearedState.room.playback.status, 'paused');
        assert.equal(clearedState.room.playback.positionMs, 0);
        assert.equal(clearedState.notice?.kind, 'media_cleared');

        // Chat
        guestClient.ws.send(JSON.stringify({ type: 'chat_message', text: 'Cloudflare works!' }));
        const hostChat = await hostClient.nextMessage((m) => m.type === 'chat_message');
        assert.equal(hostChat.text, 'Cloudflare works!');

        // Host disconnect without token -> guest promoted to host
        hostClient.ws.close();
        const promoted = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === true
        );
        assert.equal(promoted.room.peers.length, 1);
        assert.equal(promoted.room.isHost, true);
    } catch (err) {
        err.message = `${err.message}\n\nWrangler logs:\n${logs.join('')}`;
        throw err;
    } finally {
        missingClient?.ws?.close();
        hostClient?.ws?.close();
        guestClient?.ws?.close();
        killProcessTree(child);
    }
});

test('Cloudflare Durable Objects preserves host on brief disconnect and allows creator reclaim', async () => {
    const port = 8801;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    const wranglerBin = path.join(
        projectRoot,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
    );

    const logs = [];
    const child = spawn(
        wranglerBin,
        ['dev', '--local', '--port', String(port), '--inspector-port', '0'],
        {
            cwd: projectRoot,
            shell: process.platform === 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
        }
    );

    child.stdout.on('data', (chunk) => logs.push(chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => logs.push(chunk.toString('utf8')));

    let creator1;
    let creator2;
    let creator3;
    let creator4;
    let guestClient;

    try {
        await waitForHealth(baseHttp);

        const creatorToken = 'creator-token-0123456789abcdef';
        const guestToken = 'guest-token-0123456789abcdef';

        // 1. Creator starts room with persistent clientToken
        creator1 = await connectClient(`${baseWs}/?action=create`);
        await creator1.nextMessage((m) => m.type === 'welcome');
        creator1.ws.send(JSON.stringify({ type: 'create_room', name: 'TheChosenOne', clientToken: creatorToken }));
        const created = await creator1.nextMessage((m) => m.type === 'room_created');
        const code = created.room.code;
        assert.equal(created.room.isHost, true);

        // 2. Guest joins
        guestClient = await connectClient(`${baseWs}/?room=${code}`);
        await guestClient.nextMessage((m) => m.type === 'welcome');
        guestClient.ws.send(JSON.stringify({ type: 'join_room', code, name: 'Viewer', clientToken: guestToken }));
        const joined = await guestClient.nextMessage((m) => m.type === 'room_joined');
        assert.equal(joined.room.isHost, false);
        await creator1.nextMessage((m) => m.type === 'room_state' && m.room.peers.length === 2);

        // 3. Creator drops transiently and reconnects within 8s grace -> stays Host, guest never promoted
        creator1.ws.close();
        const afterDrop = await guestClient.nextMessage((m) => m.type === 'room_state' && m.room.peers.length === 1);
        assert.equal(afterDrop.room.isHost, false);

        creator2 = await connectClient(`${baseWs}/?room=${code}`);
        await creator2.nextMessage((m) => m.type === 'welcome');
        creator2.ws.send(JSON.stringify({ type: 'join_room', code, name: 'TheChosenOne', clientToken: creatorToken }));
        const rejoinedQuick = await creator2.nextMessage((m) => m.type === 'room_joined');
        assert.equal(rejoinedQuick.room.isHost, true);
        const guestAfterQuick = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.peers.length === 2
        );
        assert.equal(guestAfterQuick.room.isHost, false);

        // 4. Creator stays offline past 8s grace -> Guest temporarily becomes Host, then Creator reclaims on return
        creator2.ws.close();
        const guestPromoted = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === true && m.notice?.kind === 'host_changed',
            12_000
        );
        assert.equal(guestPromoted.room.isHost, true);

        creator3 = await connectClient(`${baseWs}/?room=${code}`);
        await creator3.nextMessage((m) => m.type === 'welcome');
        creator3.ws.send(JSON.stringify({ type: 'join_room', code, name: 'TheChosenOne', clientToken: creatorToken }));
        const reclaimed = await creator3.nextMessage((m) => m.type === 'room_joined');
        assert.equal(reclaimed.room.isHost, true);
        const guestDemoted = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === false && m.notice?.kind === 'host_changed'
        );
        assert.equal(guestDemoted.room.isHost, false);

        // 5. Host transfers host explicitly -> updates creatorToken so new host keeps ownership
        guestClient.ws.send(JSON.stringify({ type: 'transfer_host', targetId: reclaimed.room.selfId }));
        const nonHostTransferErr = await guestClient.nextMessage((m) => m.type === 'error');
        assert.equal(nonHostTransferErr.code, 'HOST_ONLY');

        const targetGuestId = guestDemoted.room.selfId;
        creator3.ws.send(JSON.stringify({ type: 'transfer_host', targetId: targetGuestId }));
        const guestNowHost = await guestClient.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === true && m.notice?.kind === 'host_changed'
        );
        assert.equal(guestNowHost.room.isHost, true);
        const creatorNowGuest = await creator3.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === false && m.notice?.kind === 'host_changed'
        );
        assert.equal(creatorNowGuest.room.isHost, false);

        // Previous creator dropping & reconnecting stays guest after explicit host transfer
        creator3.ws.close();
        await guestClient.nextMessage((m) => m.type === 'room_state' && m.room.peers.length === 1);
        creator4 = await connectClient(`${baseWs}/?room=${code}`);
        await creator4.nextMessage((m) => m.type === 'welcome');
        creator4.ws.send(JSON.stringify({ type: 'join_room', code, name: 'TheChosenOne', clientToken: creatorToken }));
        const rejoinedAsGuest = await creator4.nextMessage((m) => m.type === 'room_joined');
        assert.equal(rejoinedAsGuest.room.isHost, false);
        await guestClient.nextMessage((m) => m.type === 'room_state' && m.room.peers.length === 2);

        // 6. New host explicit leave_room relinquishes Host permanently
        guestClient.ws.send(JSON.stringify({ type: 'leave_room' }));
        await guestClient.nextMessage((m) => m.type === 'room_left');
        const permPromoted = await creator4.nextMessage(
            (m) => m.type === 'room_state' && m.room.isHost === true && m.notice?.kind === 'host_changed'
        );
        assert.equal(permPromoted.room.isHost, true);
    } catch (err) {
        err.message = `${err.message}\n\nWrangler logs:\n${logs.join('')}`;
        throw err;
    } finally {
        creator1?.ws?.close();
        creator2?.ws?.close();
        creator3?.ws?.close();
        creator4?.ws?.close();
        guestClient?.ws?.close();
        killProcessTree(child);
    }
});
