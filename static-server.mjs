import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
    let port = Number(process.env.WEB_PORT || 8080);
    let dir = path.join(__dirname, 'stremio-web', 'build');
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--port' && argv[i + 1]) {
            port = Number(argv[i + 1]);
            i += 1;
        } else if (argv[i] === '--dir' && argv[i + 1]) {
            dir = path.resolve(argv[i + 1]);
            i += 1;
        }
    }
    return { port, dir };
}

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
};

const NO_CACHE_FILES = new Set(['index.html', 'service-worker.js']);

const { port, dir } = parseArgs(process.argv.slice(2));
const resolvedRoot = path.resolve(dir);

if (!fs.existsSync(path.join(resolvedRoot, 'index.html'))) {
    console.error(`[PartySync Web] Missing index.html in ${resolvedRoot}. Run "corepack pnpm run build" in stremio-web first.`);
    process.exit(1);
}

const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(rawPath);
    } catch {
        decodedPath = '/';
    }

    const relativePath = decodedPath.replace(/^\/+/, '');
    let filePath = relativePath ? path.join(resolvedRoot, relativePath) : path.join(resolvedRoot, 'index.html');

    if (!filePath.startsWith(resolvedRoot) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(resolvedRoot, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
    };
    if (NO_CACHE_FILES.has(fileName)) {
        headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    fs.createReadStream(filePath).pipe(res);
});

server.listen(port, () => {
    console.log(`[PartySync Web] Serving ${resolvedRoot} on http://localhost:${port}`);
});
