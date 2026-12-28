// Serves one web build the way src/web/src/ui.rs does and passes every other request to the shared backend.
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

const MIME = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};
const COMPRESSED = /^(text|application)\/|svg|ttf/;

function loadAsset(dist, name) {
  const file = path.join(dist, name);
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  const type = MIME[path.extname(name)] || 'application/octet-stream';
  let body = fs.readFileSync(file);
  if (name === 'index.html') body = Buffer.from(body.toString().replace('<base href="/" />', '<base href="/web/" />'));
  const compress = COMPRESSED.test(type);
  if (compress) body = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
  return { body, type, compress };
}

function cacheControl(name) {
  if (/^(assets|monacoeditorwork)\//.test(name)) return 'public, max-age=31536000, immutable';
  return name === 'index.html' ? 'no-cache' : 'public, max-age=3600';
}

function proxy(backend, req, res) {
  const upstream = http.request(
    { host: backend.hostname, port: backend.port || 80, method: req.method, path: req.url, headers: { ...req.headers, host: backend.host } },
    (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    }
  );
  upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

function startServer(distDir, backendUrl) {
  const dist = path.resolve(distDir);
  if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error(`${dist} is not a web build: it has no index.html`);
  const backend = new URL(backendUrl);
  const cache = new Map();
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(req.url.split('?')[0]);
    if (pathname !== '/web' && !pathname.startsWith('/web/')) return proxy(backend, req, res);
    let name = pathname.slice('/web/'.length);
    if (!/^(src|assets|monacoeditorwork)\//.test(name) && name !== 'favicon.ico') name = 'index.html';
    if (!cache.has(name)) cache.set(name, loadAsset(dist, name));
    const asset = cache.get(name);
    if (!asset) return res.writeHead(404).end('Not Found');
    res.writeHead(200, {
      'content-type': asset.type,
      'cache-control': cacheControl(name),
      'content-length': asset.body.length,
      ...(asset.compress ? { 'content-encoding': 'br' } : {}),
    });
    res.end(asset.body);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://localhost:${server.address().port}`, close: () => server.close() }));
  });
}

module.exports = { startServer };
