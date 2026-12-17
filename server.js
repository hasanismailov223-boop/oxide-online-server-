'use strict';
// ISMAILOV OXIDE — multiplayer server (WebSocket). Authoritative for buildings, relays players.
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const PORT = Number(process.env.PORT || 8080);
const MAX_PLAYERS = Math.max(2, Math.min(64, Number(process.env.MAX_PLAYERS || 32)));
const MAX_BUILDS = Math.max(100, Math.min(5000, Number(process.env.MAX_BUILDS || 1500)));
const MAX_PER_IP = Math.max(1, Math.min(16, Number(process.env.MAX_PER_IP || 4)));
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'builds.json');
const HP = [150, 350, 700];                       // must match the client (wood / stone / metal)
const allowedBuildTypes = new Set(['found', 'wall', 'frame', 'door', 'floor', 'stair']);

let nextId = 1;
const players = new Map();                        // ws -> player
const builds = new Map();                         // id -> piece {k,x,y,z,r,id,t,hp,open}
const perIp = new Map();

// ---------- persistence (survives restarts when the host keeps its disk) ----------
let dirty = false;
function loadBuilds() {
  try {
    const arr = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const b of arr.slice(0, MAX_BUILDS)) if (b && allowedBuildTypes.has(b.k) && typeof b.id === 'string') builds.set(b.id, { k: b.k, x: b.x, y: b.y, z: b.z, r: b.r, id: b.id, t: b.t | 0, hp: b.hp, open: !!b.open, pw: String(b.pw || '') });
    console.log('loaded', builds.size, 'buildings from', DATA_FILE);
  } catch (e) { /* first start or read-only disk */ }
}
function saveBuilds() {
  if (!dirty) return; dirty = false;
  try { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify([...builds.values()])); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch (e) { /* ephemeral disk: ignore */ }
}
loadBuilds();

const CORS = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
const httpServer = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    const body = JSON.stringify({ service: 'ISMAILOV OXIDE multiplayer', status: 'ok', players: players.size, max: MAX_PLAYERS, builds: builds.size, uptime: Math.round(process.uptime()) });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...CORS });
    return res.end(body);
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...CORS }); res.end('Not found');
});
const wss = new WebSocket.Server({ server: httpServer, maxPayload: 8192, perMessageDeflate: false });

function send(ws, data) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
function broadcast(data, except) { const msg = JSON.stringify(data); for (const c of wss.clients) if (c !== except && c.readyState === WebSocket.OPEN) c.send(msg); }
function finite(v, min, max) { return Number.isFinite(v) && v >= min && v <= max; }

wss.on('connection', (ws, req) => {
  const ip = String((req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '?')).split(',')[0].trim();
  if (players.size >= MAX_PLAYERS) { send(ws, { t: 'full', message: 'Сервер заполнен' }); return ws.close(1013, 'Server full'); }
  if ((perIp.get(ip) || 0) >= MAX_PER_IP) { return ws.close(1008, 'Too many connections'); }
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  const id = nextId++;
  const p = { id, x: 0, y: 0, z: 24, yaw: 0, count: 0, window: Date.now() };
  players.set(ws, p);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(ws, { t: 'hi', id, builds: [...builds.values()].map(({ pw, ...r }) => ({ ...r, locked: !!pw })) });
  broadcast({ t: 'joined', id, count: players.size }, ws);

  ws.on('message', raw => {
    const now = Date.now();
    if (now - p.window >= 1000) { p.window = now; p.count = 0; }
    if (++p.count > 35) return;
    let d; try { d = JSON.parse(raw.toString()); } catch { return; }
    if (!d || typeof d.t !== 'string') return;
    switch (d.t) {
      case 'pos': {
        if (![d.x, d.y, d.z, d.yaw].every(Number.isFinite)) return;
        p.x = Math.max(-220, Math.min(220, d.x)); p.y = Math.max(-20, Math.min(100, d.y));
        p.z = Math.max(-220, Math.min(220, d.z)); p.yaw = Math.max(-Math.PI * 8, Math.min(Math.PI * 8, d.yaw));
        break;
      }
      case 'build': {
        const b = d.p;
        if (!b || !allowedBuildTypes.has(b.k)) return;
        if (!finite(b.x, -220, 220) || !finite(b.y, -20, 100) || !finite(b.z, -220, 220) || !finite(b.r, -1000, 1000)) return;
        const key = [b.k, b.x.toFixed(2), b.y.toFixed(2), b.z.toFixed(2), b.r].join('|');   // same format as the client's pid()
        if (builds.has(key) || builds.size >= MAX_BUILDS) return;
        const item = { k: b.k, x: b.x, y: b.y, z: b.z, r: b.r, id: key, t: 0, hp: HP[0], open: false, pw: '' };
        builds.set(key, item); dirty = true; broadcast({ t: 'build', p: { ...item, pw: undefined } });
        break;
      }
      case 'dmg': {                                  // damage to a building: server decides destruction
        const b = builds.get(String(d.id)); if (!b || !Number.isFinite(d.d)) return;
        b.hp -= Math.max(0, Math.min(500, d.d)); dirty = true;
        if (b.hp <= 0) { builds.delete(b.id); broadcast({ t: 'del', id: b.id }); } else broadcast({ t: 'hp', id: b.id, hp: b.hp });
        break;
      }
      case 'upg': {                                  // wood -> stone -> metal
        const b = builds.get(String(d.id)); if (!b || b.t >= 2) return;
        b.t++; b.hp = HP[b.t]; dirty = true; broadcast({ t: 'upg', id: b.id, tier: b.t, hp: b.hp });
        break;
      }
      case 'rm': {                                   // hammer "dismantle"
        const b = builds.get(String(d.id)); if (!b) return;
        builds.delete(b.id); dirty = true; broadcast({ t: 'del', id: b.id });
        break;
      }
      case 'door': {
        const b = builds.get(String(d.id)); if (!b || b.k !== 'door') return;
        const want = !!d.open;
        if (want && b.pw && String(d.pw || '') !== b.pw) { send(ws, { t: 'denied', id: b.id }); return; }   // locked: wrong password
        b.open = want; dirty = true; broadcast({ t: 'door', id: b.id, open: b.open });
        break;
      }
      case 'lock': {                                 // set / change / remove the door password
        const b = builds.get(String(d.id)); if (!b || b.k !== 'door') return;
        const cur = String(d.cur || '').slice(0, 24), pw = String(d.pw || '').slice(0, 24);
        if (b.pw && cur !== b.pw) { send(ws, { t: 'denied', id: b.id }); return; }
        b.pw = pw; dirty = true; broadcast({ t: 'lockst', id: b.id, locked: !!b.pw });
        break;
      }
      case 'chat': {
        if (typeof d.text !== 'string') return;
        const text = d.text.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180);
        if (text) broadcast({ t: 'chat', id, text, at: now });
        break;
      }
    }
  });
  const leave = () => { if (!players.delete(ws)) return; const n = (perIp.get(ip) || 1) - 1; if (n <= 0) perIp.delete(ip); else perIp.set(ip, n); broadcast({ t: 'left', id, count: players.size }); };
  ws.on('close', leave);
  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) {} }
}, 25000);
const stateTick = setInterval(() => {
  if (!players.size) return;
  broadcast({ t: 'pl', l: [...players.values()].map(({ id, x, y, z, yaw }) => ({ id, x, y, z, yaw })) });
}, 100);
const saveTick = setInterval(saveBuilds, 5000);

httpServer.listen(PORT, '0.0.0.0', () => console.log(`ISMAILOV OXIDE multiplayer listening on ${PORT} (max ${MAX_PLAYERS} players)`));
function shutdown() { clearInterval(heartbeat); clearInterval(stateTick); clearInterval(saveTick); dirty = true; saveBuilds(); for (const ws of wss.clients) ws.close(1001, 'Server shutdown'); httpServer.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
