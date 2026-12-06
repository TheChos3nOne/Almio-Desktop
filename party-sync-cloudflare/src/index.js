import { PartyRoom } from './partyRoom.js';
import { ROOM_CODE_LENGTH, generateRoomCode, normalizeRoomCode } from './protocol.js';

export { PartyRoom };

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        const url = new URL(request.url);
        const upgrade = request.headers.get('Upgrade');

        if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
            if (url.pathname === '/health' || url.pathname === '/') {
                return new Response(
                    JSON.stringify({
                        ok: true,
                        service: 'almio-party-sync-cloudflare',
                        runtime: 'cloudflare-durable-objects',
                        serverTime: Date.now(),
                    }),
                    {
                        status: 200,
                        headers: {
                            ...CORS_HEADERS,
                            'Content-Type': 'application/json',
                        },
                    }
                );
            }

            return new Response(JSON.stringify({ error: 'Not found' }), {
                status: 404,
                headers: {
                    ...CORS_HEADERS,
                    'Content-Type': 'application/json',
                },
            });
        }

        const roomMatch = url.pathname.match(/^\/room\/([^/]+)$/i);
        const queryRoom = url.searchParams.get('room');
        const queryAction = (url.searchParams.get('action') || '').toLowerCase();
        const isCreate =
            queryAction === 'create' ||
            (roomMatch && roomMatch[1].toLowerCase() === 'new') ||
            (!queryRoom && !roomMatch);

        let roomCode;
        let actionHeader;
        if (isCreate) {
            roomCode = generateRoomCode();
            actionHeader = 'create';
        } else {
            const rawCode = queryRoom || (roomMatch ? roomMatch[1] : '');
            const normalized = normalizeRoomCode(rawCode);
            roomCode = normalized.length === ROOM_CODE_LENGTH ? normalized : 'INVALID';
            actionHeader = 'join';
        }

        const stub = env.PARTY_ROOM.get(env.PARTY_ROOM.idFromName(roomCode));
        const headers = new Headers(request.headers);
        headers.set('X-Party-Room-Code', roomCode);
        headers.set('X-Party-Action', actionHeader);

        return stub.fetch(new Request(request.url, { method: request.method, headers }));
    },
};
