// Local stand-in for the Datadog intake, so the coexistence apps never send anything to Datadog.
const http = require('http');
const zlib = require('zlib');

const MAX_BODY_BYTES = 50 * 1024 * 1024;

function decode(body, encoding) {
  if (encoding === 'gzip') return zlib.gunzipSync(body);
  if (encoding === 'deflate') return zlib.inflateSync(body);
  return body;
}

/** Parses a RUM or logs batch: newline-separated JSON objects, or one JSON array. */
function parseEvents(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) return JSON.parse(trimmed);
  return trimmed.split('\n').map((line) => JSON.parse(line));
}

class DatadogIntake {
  constructor(port) {
    this.port = port;
    this.clear();
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  clear() {
    this.rum = [];
    this.logs = [];
    this.decodeErrors = [];
    this.unexpectedPaths = [];
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '0.0.0.0', resolve);
    });
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }

  handle(req, res) {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/app/ok') return res.writeHead(200).end('ok');
    if (pathname === '/app/missing') return res.writeHead(404).end('missing');

    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return req.destroy();
      chunks.push(chunk);
    });
    req.on('end', () => {
      this.record(pathname, Buffer.concat(chunks), req.headers['content-encoding']);
      res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
    });
  }

  record(pathname, body, encoding) {
    const target = { '/dd/rum': this.rum, '/dd/logs': this.logs }[pathname];
    if (!target) {
      if (pathname !== '/dd/replay') this.unexpectedPaths.push(pathname);
      return;
    }
    try {
      target.push(...parseEvents(decode(body, encoding).toString('utf8')));
    } catch (e) {
      this.decodeErrors.push(`${pathname}: ${e.message}`);
    }
  }
}

module.exports = { DatadogIntake, parseEvents };
