#!/usr/bin/env node
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const AUDIO = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
const STATIC = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const PUBLIC = path.join(__dirname, '..', 'public');
const PROJECT_FILE = '.soundloop.json';
const GENERATED_DIR = 'soundloop-generated'; // baked audio written by the app; not listed as assets
const GENERATED_TYPES = { '.wav': 'audio/wav', '.json': 'application/json' };
const MAX_GENERATED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_PROJECT_BYTES = 5 * 1024 * 1024;

function usage(code) {
  console.log(`Usage: soundloop [directory] [--port N] [--no-open]

  directory   folder with .mp3 / .wav files (default: current directory)
  --port, -p  port to listen on (default: 4747, next free one if taken)
  --no-open   do not open the browser

The graph is saved to <directory>/${PROJECT_FILE}; baked audio goes to
<directory>/${GENERATED_DIR}/.`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { dir: '.', port: 4747, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') usage(0);
    else if (a === '--no-open') opts.open = false;
    else if (a === '-p' || a === '--port') opts.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) opts.port = Number(a.slice(7));
    else if (a.startsWith('-')) { console.error(`Unknown option: ${a}\n`); usage(1); }
    else opts.dir = a;
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    console.error('--port needs a number between 1 and 65535\n');
    usage(1);
  }
  return opts;
}

function listAssets(root) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === GENERATED_DIR) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) walk(full, depth + 1);
      } else if (e.isFile() && AUDIO[path.extname(e.name).toLowerCase()]) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { continue; }
        out.push({ path: path.relative(root, full).split(path.sep).join('/'), name: e.name, size });
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function inside(root, rel) {
  const full = path.resolve(root, rel);
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}
const json = (res, value, status = 200) => send(res, status, JSON.stringify(value), 'application/json');

function sendFile(req, res, file, type) {
  let stat;
  try { stat = fs.statSync(file); } catch { return send(res, 404, 'Not found'); }
  if (!stat.isFile()) return send(res, 404, 'Not found');
  const headers = { 'content-type': type, 'cache-control': 'no-store', 'accept-ranges': 'bytes' };
  let start = 0, end = stat.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2]) && stat.size > 0) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
    else start = Math.max(0, stat.size - Number(m[2]));
    if (start > end) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['content-length'] = stat.size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !stat.size) return res.end();
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}

function createServer(root) {
  const projectPath = path.join(root, PROJECT_FILE);
  return http.createServer((req, res) => {
    // Only answer requests addressed to this machine (blocks DNS-rebinding from web pages).
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(res, 403, 'Forbidden');

    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
    catch { return send(res, 400, 'Bad request'); }
    const read = req.method === 'GET' || req.method === 'HEAD';

    if (pathname === '/api/info' && read) {
      return json(res, { dir: root, assets: listAssets(root), generatedDir: GENERATED_DIR });
    }

    // Files the app generates (baked audio): a flat folder, plain file names only.
    if (pathname.startsWith('/api/generated/') || pathname.startsWith('/generated/')) {
      const name = pathname.slice(pathname.indexOf('generated/') + 'generated/'.length);
      const type = GENERATED_TYPES[path.extname(name).toLowerCase()];
      if (!type || !name || name.startsWith('.') || /[\\/\0]/.test(name)) return send(res, 400, 'Bad file name');
      const dir = path.join(root, GENERATED_DIR);
      const file = path.join(dir, name);
      if (read) return sendFile(req, res, file, type);
      if (req.method !== 'PUT' || !pathname.startsWith('/api/')) return send(res, 405, 'Method not allowed');
      if (!(req.headers['content-type'] || '').startsWith(type)) return send(res, 415, `Expected ${type}`);
      const tmp = `${file}.tmp`;
      let out, size = 0, failed = false;
      const fail = (status, message) => {
        if (failed) return;
        failed = true;
        if (out) out.destroy();
        fs.rm(tmp, { force: true }, () => {});
        send(res, status, message);
        req.resume();
      };
      try { fs.mkdirSync(dir, { recursive: true }); out = fs.createWriteStream(tmp); }
      catch (e) { return fail(500, `Could not write: ${e.message}`); }
      out.on('error', (e) => fail(500, `Could not write: ${e.message}`));
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_GENERATED_BYTES) fail(413, 'File too large');
        else if (!failed) out.write(c);
      });
      req.on('error', () => fail(400, 'Upload interrupted'));
      req.on('end', () => {
        if (failed) return;
        out.end(() => {
          if (failed) return;
          try { fs.renameSync(tmp, file); json(res, { ok: true, file: `${GENERATED_DIR}/${name}` }); }
          catch (e) { fail(500, `Could not write: ${e.message}`); }
        });
      });
      return;
    }

    if (pathname === '/api/project') {
      if (read) {
        try { return send(res, 200, fs.readFileSync(projectPath, 'utf8'), 'application/json'); }
        catch { return json(res, null); }
      }
      if (req.method === 'PUT') {
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, 'Expected JSON');
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
          size += c.length;
          if (size > MAX_PROJECT_BYTES) { send(res, 413, 'Project too large'); req.destroy(); }
          else chunks.push(c);
        });
        req.on('end', () => {
          if (res.writableEnded) return;
          const body = Buffer.concat(chunks).toString('utf8');
          try { JSON.parse(body); } catch { return send(res, 400, 'Invalid JSON'); }
          try {
            const tmp = `${projectPath}.tmp`;
            fs.writeFileSync(tmp, body);
            fs.renameSync(tmp, projectPath);
            json(res, { ok: true });
          } catch (e) { send(res, 500, `Could not save: ${e.message}`); }
        });
        return;
      }
      return send(res, 405, 'Method not allowed');
    }

    if (!read) return send(res, 405, 'Method not allowed');

    if (pathname.startsWith('/audio/')) {
      const file = inside(root, pathname.slice('/audio/'.length));
      const type = file && AUDIO[path.extname(file).toLowerCase()];
      if (!type) return send(res, 404, 'Not found');
      try {
        // Refuse symlinks that point outside the served directory.
        if (!inside(fs.realpathSync(root), path.relative(fs.realpathSync(root), fs.realpathSync(file)))) {
          return send(res, 404, 'Not found');
        }
      } catch { return send(res, 404, 'Not found'); }
      return sendFile(req, res, file, type);
    }

    const file = inside(PUBLIC, pathname === '/' ? 'index.html' : pathname.slice(1));
    const type = file && STATIC[path.extname(file)];
    if (!type) return send(res, 404, 'Not found');
    sendFile(req, res, file, type);
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* the URL is printed anyway */ }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = path.resolve(opts.dir);
  let stat;
  try { stat = fs.statSync(root); } catch { /* handled below */ }
  if (!stat || !stat.isDirectory()) {
    console.error(`Not a directory: ${root}`);
    process.exit(1);
  }

  const server = createServer(root);
  let port = opts.port;
  const lastPort = Math.min(65535, opts.port + 20);
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < lastPort) return server.listen(++port, '127.0.0.1');
    console.error(`Could not start server: ${err.message}`);
    process.exit(1);
  });
  server.on('listening', () => {
    const url = `http://localhost:${port}`;
    const n = listAssets(root).length;
    console.log(`soundloop  ${url}`);
    console.log(`${n} audio file${n === 1 ? '' : 's'} in ${root}`);
    console.log('Ctrl+C to stop');
    if (opts.open) openBrowser(url);
  });
  server.listen(port, '127.0.0.1');
}

main();
