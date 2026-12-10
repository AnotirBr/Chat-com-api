#!/usr/bin/env node
/**
 * Multi-IA Studio — Local / Remote Computer Bridge Agent (Zero Dependencies)
 * Rode no seu PC, Notebook ou Termux com:
 *   node bridge-agent.js
 *
 * Opcionalmente defina porta, pasta de trabalho e token:
 *   PORT=8787 WORKDIR=/caminho/do/projeto TOKEN=seu-token node bridge-agent.js
 *
 * Para acessar de outro dispositivo fora do Wi-Fi local, use Cloudflare Tunnel:
 *   cloudflared tunnel --url http://127.0.0.1:8787
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = path.resolve(process.env.WORKDIR || process.cwd());
const TOKEN = (process.env.TOKEN || ('mia_' + crypto.randomBytes(12).toString('hex'))).trim();

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '__pycache__', '.venv', 'venv']);

function safeResolve(relPath = '') {
  const clean = String(relPath || '').replace(/^[/\\]+/, '');
  const full = path.resolve(ROOT_DIR, clean);
  if (full !== ROOT_DIR && !full.startsWith(ROOT_DIR + path.sep)) {
    throw new Error('Acesso negado fora da pasta autorizada: ' + ROOT_DIR);
  }
  return full;
}

function walkDir(dir, base = '', out = [], limit = 600) {
  if (out.length >= limit) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (out.length >= limit) break;
    if (IGNORED_DIRS.has(ent.name)) continue;
    const rel = base ? (base + '/' + ent.name) : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push({ path: rel, type: 'tree', size: 0 });
      walkDir(full, rel, out, limit);
    } else if (ent.isFile()) {
      let size = 0;
      try { size = fs.statSync(full).size; } catch {}
      out.push({ path: rel, type: 'blob', size });
    }
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 12 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Corpo da requisição excedeu 12 MB.'));
      }
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('JSON inválido.')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  const auth = req.headers['authorization'] || '';
  if (auth !== 'Bearer ' + TOKEN) {
    return sendJson(res, 401, { error: 'Token de pareamento inválido.' });
  }

  const urlObj = new URL(req.url, 'http://localhost');
  const route = urlObj.pathname;

  try {
    if (route === '/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        hostname: os.hostname(),
        platform: os.platform() + ' ' + os.arch(),
        cwd: ROOT_DIR,
        node: process.version
      });
    }

    const body = req.method === 'POST' ? await readJsonBody(req) : {};

    if (route === '/list') {
      const target = safeResolve(body.path || '');
      const items = walkDir(target, String(body.path || '').replace(/^[/\\]+|[/\\]+$/g, ''));
      return sendJson(res, 200, { ok: true, cwd: ROOT_DIR, items });
    }

    if (route === '/read') {
      const target = safeResolve(body.path);
      const text = fs.readFileSync(target, 'utf8');
      return sendJson(res, 200, { ok: true, path: body.path, text, size: Buffer.byteLength(text, 'utf8') });
    }

    if (route === '/search') {
      const q = String(body.query || '');
      if (!q) return sendJson(res, 400, { error: 'query obrigatória' });
      const targetPath = body.path ? safeResolve(body.path) : ROOT_DIR;
      const caseSensitive = !!body.case_sensitive;
      const needle = caseSensitive ? q : q.toLowerCase();
      const hits = [];

      const scanFile = (full, rel) => {
        if (hits.length >= 100) return;
        let stat;
        try { stat = fs.statSync(full); } catch { return; }
        if (stat.size > 2.5 * 1024 * 1024) return;
        let text;
        try { text = fs.readFileSync(full, 'utf8'); } catch { return; }
        if (text.includes('\u0000')) return;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const hay = caseSensitive ? lines[i] : lines[i].toLowerCase();
          if (hay.includes(needle)) {
            hits.push(rel + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 160));
            if (hits.length >= 100) break;
          }
        }
      };

      const st = fs.statSync(targetPath);
      if (st.isFile()) {
        scanFile(targetPath, body.path);
      } else {
        const items = walkDir(targetPath, String(body.path || '').replace(/^[/\\]+|[/\\]+$/g, ''), [], 800);
        for (const it of items) {
          if (it.type === 'blob') scanFile(safeResolve(it.path), it.path);
        }
      }
      return sendJson(res, 200, { ok: true, count: hits.length, hits });
    }

    if (route === '/patch') {
      const target = safeResolve(body.path);
      const current = fs.readFileSync(target, 'utf8');
      const oldStr = String(body.old_string || '');
      const newStr = String(body.new_string ?? '');
      if (!oldStr) return sendJson(res, 400, { error: 'old_string vazio' });
      const idx = current.indexOf(oldStr);
      if (idx === -1) return sendJson(res, 400, { error: 'old_string não encontrado exatamente em ' + body.path });
      if (current.indexOf(oldStr, idx + 1) !== -1) {
        return sendJson(res, 400, { error: 'old_string aparece mais de uma vez; envie mais linhas de contexto.' });
      }
      const updated = current.slice(0, idx) + newStr + current.slice(idx + oldStr.length);
      fs.writeFileSync(target, updated, 'utf8');
      return sendJson(res, 200, { ok: true, message: 'Patch aplicado em ' + body.path + ' (' + Buffer.byteLength(updated, 'utf8') + ' bytes)' });
    }

    if (route === '/write') {
      const target = safeResolve(body.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = String(body.content ?? '');
      fs.writeFileSync(target, content, 'utf8');
      return sendJson(res, 200, { ok: true, message: 'Arquivo salvo em ' + body.path + ' (' + Buffer.byteLength(content, 'utf8') + ' bytes)' });
    }

    if (route === '/delete') {
      const target = safeResolve(body.path);
      if (target === ROOT_DIR) return sendJson(res, 400, { error: 'Não é permitido apagar a raiz.' });
      fs.unlinkSync(target);
      return sendJson(res, 200, { ok: true, message: 'Arquivo removido: ' + body.path });
    }

    if (route === '/exec') {
      const cmd = String(body.command || '').trim();
      if (!cmd) return sendJson(res, 400, { error: 'command vazio' });
      const cwd = body.cwd ? safeResolve(body.cwd) : ROOT_DIR;
      const timeout = Math.min(120000, Math.max(3000, Number(body.timeout_ms) || 30000));

      return exec(cmd, { cwd, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        sendJson(res, 200, {
          ok: !err,
          exitCode: err ? (err.code ?? 1) : 0,
          stdout: String(stdout || '').slice(0, 40000),
          stderr: String(stderr || '').slice(0, 20000),
          error: err ? err.message : null
        });
      });
    }

    sendJson(res, 404, { error: 'Rota não encontrada: ' + route });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) ips.push(ni.address);
    }
  }
  console.log('\n======================================================');
  console.log(' Multi-IA Studio — Computer Bridge Agent ATIVO');
  console.log('======================================================');
  console.log(' Pasta autorizada : ' + ROOT_DIR);
  console.log(' URL Local        : http://127.0.0.1:' + PORT);
  ips.forEach(ip => console.log(' URL Rede Wi-Fi   : http://' + ip + ':' + PORT));
  console.log(' Token pareamento : ' + TOKEN);
  console.log('======================================================');
  console.log(' Dica para HTTPS (GitHub Pages):');
  console.log('   cloudflared tunnel --url http://127.0.0.1:' + PORT);
  console.log('======================================================\n');
});
