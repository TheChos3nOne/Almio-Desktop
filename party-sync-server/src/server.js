import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { RoomManager } from './roomManager.js';
import { sanitizeName } from './protocol.js';

export function createPartySyncServer({
    port = Number(process.env.PORT || 8787),
    host = process.env.HOST || '0.0.0.0',
    keepaliveMs = 30_000,
} = {}) {
    const rooms = new RoomManager();
    const clients = new Set();

    const server = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        if (req.url === '/health' || req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
                JSON.stringify({
                    ok: true,
                    service: 'almio-party-sync-server',
                    rooms: rooms.rooms.size,
                    clients: clients.size,
                    serverTime: Date.now(),
                })
            );
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    });

    const wss = new WebSocketServer({ server });

    wss.on('connection', (ws) => {
        const client = {
            id: crypto.randomUUID(),
            name: 'Guest',
            roomCode: null,
            rttMs: null,
            isAlive: true,
            ws,
        };
        clients.add(client);

        rooms.send(ws, {
            type: 'welcome',
            clientId: client.id,
            serverTime: Date.now(),
        });

        ws.on('pong', () => {
            client.isAlive = true;
        });

        ws.on('message', (raw) => {
            client.isAlive = true;
            let msg;
            try {
                msg = JSON.parse(raw.toString('utf8'));
            } catch {
                rooms.send(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON payload' });
                return;
            }
            if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

            switch (msg.type) {
                case 'ping': {
                    if (Number.isFinite(msg.rttMs) && msg.rttMs >= 0 && msg.rttMs < 10_000) {
                        client.rttMs = Math.round(msg.rttMs);
                    }
                    rooms.send(ws, {
                        type: 'pong',
                        clientTime: msg.clientTime ?? Date.now(),
                        serverTime: Date.now(),
                    });
                    break;
                }
                case 'update_name': {
                    client.name = sanitizeName(msg.name, client.name);
                    const room = rooms.getClientRoom(client);
                    const peer = room?.peers.get(client.id);
                    if (room && peer) {
                        peer.name = client.name;
                        rooms.broadcastRoomState(room);
                    }
                    break;
                }
                case 'create_room':
                    rooms.createRoom(ws, client, msg.name);
                    break;
                case 'join_room':
                    rooms.joinRoom(ws, client, msg.code, msg.name);
                    break;
                case 'leave_room':
                    rooms.leaveRoom(client);
                    rooms.send(ws, { type: 'room_left', serverTime: Date.now() });
                    break;
                case 'media_change':
                    rooms.handleMediaChange(client, msg.media);
                    break;
                case 'playback_event':
                    rooms.handlePlaybackEvent(client, msg);
                    break;
                case 'buffer_state':
                    rooms.handleBufferState(client, msg);
                    break;
                case 'force_sync':
                    rooms.handleForceSync(client, msg);
                    break;
                case 'set_room_options':
                    rooms.handleSetRoomOptions(client, msg);
                    break;
                case 'chat_message':
                    rooms.handleChatMessage(client, msg);
                    break;
                default:
                    break;
            }
        });

        ws.on('close', () => {
            clients.delete(client);
            rooms.leaveRoom(client);
        });
    });

    const keepaliveInterval = setInterval(() => {
        for (const client of clients) {
            if (!client.isAlive) {
                client.ws.terminate();
                continue;
            }
            client.isAlive = false;
            if (client.ws.readyState === 1) {
                client.ws.ping();
            }
        }
    }, keepaliveMs);

    wss.on('close', () => {
        clearInterval(keepaliveInterval);
        rooms.destroy();
    });

    return {
        server,
        wss,
        rooms,
        start: () =>
            new Promise((resolve) => {
                server.listen(port, host, () => {
                    const address = server.address();
                    resolve({
                        port: typeof address === 'object' && address ? address.port : port,
                        host,
                    });
                });
            }),
        stop: () =>
            new Promise((resolve) => {
                clearInterval(keepaliveInterval);
                for (const ws of wss.clients) {
                    ws.terminate();
                }
                wss.close(() => {
                    server.close(() => resolve());
                });
            }),
    };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    const instance = createPartySyncServer();
    instance.start().then(({ host, port }) => {
        console.log(`[PartySync] Listening on http://${host}:${port} (ws://localhost:${port})`);
    });
}
