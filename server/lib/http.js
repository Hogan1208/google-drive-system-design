'use strict';
/* Tiny HTTP toolkit (no Express): router with :params, JSON bodies, CORS, safe static file server, SSE helper. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Range,X-User,X-Device',
  'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length,ETag,X-Drive-Degraded,X-Drive-Chunks',
  'Access-Control-Max-Age': '600',
};

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler, opts = {}) {
    const keys = [];
    const re = new RegExp(
      '^' +
        pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\/:(\w+)/g, (_, k) => {
          keys.push(k);
          return '/([^/]+)';
        }) +
        '/?$'
    );
    this.routes.push({ method, re, keys, handler, raw: !!opts.raw });
    return this;
  }
  match(method, pathname) {
    let mismatch = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) {
        mismatch = true;
        continue;
      }
      const params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { route: r, params };
    }
    return mismatch ? { mismatch: true } : null;
  }
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'payload_too_large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new HttpError(400, 'bad_json', 'request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'payload_too_large', `body exceeds ${limit} bytes`));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(new HttpError(499, 'client_aborted')));
  });
}

function writeJson(res, status, body) {
  const s = JSON.stringify(body === undefined ? null : body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s), 'Cache-Control': 'no-store', ...CORS });
  res.end(s);
}

/** Static files under root: no traversal, no dotfiles, no node_modules, never the SQLite files in server/data. */
function serveStatic(root, req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    return void res.writeHead(400).end('bad path');
  }
  const segs = rel.split('/').filter(Boolean);
  if (rel.includes('\0') || segs.some((s) => s === '..' || s.startsWith('.') || s === 'node_modules')) return void res.writeHead(403).end('forbidden');
  if (segs[0] === 'server' && segs[1] === 'data') return void res.writeHead(403).end('forbidden');
  let file = path.resolve(root, '.' + path.posix.normalize('/' + segs.join('/')));
  if (file !== root && !file.startsWith(root + path.sep)) return void res.writeHead(403).end('forbidden');
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) {
      if (!pathname.endsWith('/')) {
        res.writeHead(301, { Location: pathname + '/' });
        return res.end();
      }
      file = path.join(file, 'index.html');
      return fs.stat(file, (e2, st2) => send(e2, st2));
    }
    send(err, st);
  });
  function send(err, st) {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain', ...CORS });
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache', ...CORS });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
}

/** /api/* → router (JSON + CORS); everything else → static files from staticRoot. */
function createServer({ router, staticRoot }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
      return serveStatic(staticRoot, req, res, pathname === '/' ? '/index.html' : pathname);
    }
    if (req.method === 'OPTIONS') return void res.writeHead(204, CORS).end();
    const found = router.match(req.method, pathname);
    if (!found) return writeJson(res, 404, { error: 'not_found', message: `no route ${req.method} ${pathname}` });
    if (found.mismatch) return writeJson(res, 405, { error: 'method_not_allowed' });
    const ctx = { method: req.method, path: pathname, query: url.searchParams, params: found.params, headers: req.headers };
    if (found.route.raw) {
      try {
        return await found.route.handler(ctx, req, res);
      } catch (e) {
        if (e.status === 500 || !e.status) console.error('[api]', req.method, pathname, e);
        if (res.headersSent) return void res.destroy();
        return writeJson(res, e.status || 500, { error: e.code || 'internal', message: e.message, ...(e.extra || {}) });
      }
    }
    try {
      ctx.body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req);
      const out = await found.route.handler(ctx);
      if (out && out.__status) return writeJson(res, out.__status, out.body);
      writeJson(res, 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error('[api]', req.method, pathname, e);
      writeJson(res, status, { error: e.code || 'internal', message: e.message, ...(e.extra || {}) });
    }
  });
}

const reply = (status, body) => ({ __status: status, body });

module.exports = { readRaw, Router, HttpError, createServer, serveStatic, writeJson, reply, CORS };
