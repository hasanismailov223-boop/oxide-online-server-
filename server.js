'use strict';
// ISMAILOV OXIDE — multiplayer server (WebSocket). Authoritative for buildings, relays players.
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const world = require('./world');
const WORLD_FILE = process.env.WORLD_FILE || path.join(path.dirname(process.env.DATA_FILE || path.join(__dirname, 'data', 'builds.json')), 'world.json');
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
world.load(WORLD_FILE);

const CORS = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
const WEB_ROOT = path.resolve(__dirname, '..', 'www');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.ico': 'image/x-icon'
};
const httpServer = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/health') {
    const body = JSON.stringify({ service: 'ISMAILOV OXIDE multiplayer', status: 'ok', players: players.size, max: MAX_PLAYERS, builds: builds.size, animals: world.animals.filter(a => !a.dead).length, uptime: Math.round(process.uptime()) });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...CORS });
    return res.end(body);
  }
  let requested;
  try { requested = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); }
  catch { res.writeHead(400, CORS); return res.end('Bad request'); }
  const file = path.resolve(WEB_ROOT, '.' + requested);
  if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + path.sep)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', ...CORS }); return res.end('Forbidden');
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...CORS }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', ...CORS });
    fs.createReadStream(file).pipe(res);
  });
});
const wss = new WebSocket.Server({ server: httpServer, maxPayload: 8192, perMessageDeflate: false });

function send(ws, data) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
function broadcast(data, except) { const msg = JSON.stringify(data); for (const c of wss.clients) if (c !== except && c.readyState === WebSocket.OPEN) c.send(msg); }
function hitPlayer(shooter, target, base, weapon) {
  const reduction = target.gear && target.gear.vest ? 0.35 : 0, damage = Math.max(1, Math.round(base * (1 - reduction)));
  target.hp = Math.max(0, target.hp - damage); const dead = target.hp <= 0;
  broadcast({ t: 'shot', id: shooter.id, weapon });
  if (dead) target.hp = 100;
  broadcast({ t: 'pHit', shooter: shooter.id, target: target.id, damage, hp: target.hp, dead });
}
function finite(v, min, max) { return Number.isFinite(v) && v >= min && v <= max; }

wss.on('connection', (ws, req) => {
  const ip = String((req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '?')).split(',')[0].trim();
  if (players.size >= MAX_PLAYERS) { send(ws, { t: 'full', message: 'Сервер заполнен' }); return ws.close(1013, 'Server full'); }
  if ((perIp.get(ip) || 0) >= MAX_PER_IP) { return ws.close(1008, 'Too many connections'); }
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  const id = nextId++;
  const p = { id, x: 0, y: 0, z: 24, yaw: 0, pitch: 0, hp: 100, weapon: null, gear: {}, lastFire: 0, count: 0, window: Date.now() };
  players.set(ws, p);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(ws, { t: 'hi', id, builds: [...builds.values()].map(({ pw, ...r }) => ({ ...r, locked: !!pw })), an: world.snapshot(), bars: world.barSnapshot() });
  broadcast({ t: 'joined', id, count: players.size }, ws);

  ws.on('message', raw => {
    const now = Date.now();
    if (now - p.window >= 1000) { p.window = now; p.count = 0; }
    if (++p.count > 60) return;
    let d; try { d = JSON.parse(raw.toString()); } catch { return; }
    if (!d || typeof d.t !== 'string') return;
    switch (d.t) {
      case 'ping': { send(ws, { t: 'pong', ts: Number.isFinite(d.ts) ? d.ts : now }); break; }
      case 'pos': {
        if (![d.x, d.y, d.z, d.yaw].every(Number.isFinite)) return;
        p.x = Math.max(-220, Math.min(220, d.x)); p.y = Math.max(-20, Math.min(100, d.y));
        p.z = Math.max(-220, Math.min(220, d.z));
        p.yaw = Math.atan2(Math.sin(d.yaw), Math.cos(d.yaw));          // нормализация: раньше yaw обрезался на ±8π и тело «застывало»
        p.pit = Number.isFinite(d.pit) ? Math.max(-1.6, Math.min(1.6, d.pit)) : 0;
        p.fl = (d.cr ? 1 : 0) | (d.sp ? 2 : 0) | (d.ja ? 4 : 0) | (d.mv ? 8 : 0);   // приседание, бег, прыжок/в воздухе, движение
        p.hasPos = true;
        if (typeof d.weapon === 'string' && ['ak','smg','pistol','sniper','bow','rpg','pickaxe','hammer','torch'].includes(d.weapon)) p.weapon = d.weapon; else p.weapon = null;
        if (d.gear && typeof d.gear === 'object') { const g=d.gear; p.gear={vest:['mvk','vest'].includes(g.vest)?g.vest:null,helmet:g.helmet==='helmet'?'helmet':null,legs:g.legs==='pantsArmor'?'pantsArmor':null,boots:g.boots==='boots'?'boots':null}; }
        break;
      }
      case 'hitA': {                                 // удар по животному/рейдеру: урон считает сервер
        const evs = []; world.hitAnimal(p, d.id, Number(d.d), now, evs); dispatch(evs); break;
      }
      case 'bar': {                                  // бочка: обыск или разрушение
        if (now - (p.lastBar || 0) < 120) return; p.lastBar = now;
        const evs = []; const loot = world.barAction(p, d.i, d.a, Number(d.d), now, evs); dispatch(evs);
        if (loot) send(ws, { t: 'bloot', items: loot });
        break;
      }
      case 'gear': {
        const g=d.gear||{}; p.gear={vest:['mvk','vest'].includes(g.vest)?g.vest:null,helmet:g.helmet==='helmet'?'helmet':null,legs:g.legs==='pantsArmor'?'pantsArmor':null,boots:g.boots==='boots'?'boots':null};
        break;
      }
      case 'fire': {                                 // PvP: любое оружие; урон и дальность считает сервер
        const target=[...players.values()].find(q=>q.id===Number(d.target));
        const W={ak:{d:25,cd:105,r:90,dot:.6},smg:{d:16,cd:72,r:70,dot:.6},pistol:{d:30,cd:230,r:60,dot:.6},sniper:{d:110,cd:1050,r:220,dot:.6},bow:{d:0,cd:350,r:140,dot:-1},pickaxe:{d:20,cd:300,r:5.5,dot:.3},torch:{d:15,cd:300,r:5.5,dot:.3},hammer:{d:10,cd:260,r:5.5,dot:.3}};
        const weapon=Object.prototype.hasOwnProperty.call(W,d.weapon)?d.weapon:p.weapon, w=W[weapon];
        if (!target || target===p || !w || now-p.lastFire < w.cd) return;
        const dx=target.x-p.x, dz=target.z-p.z, dist=Math.hypot(dx,dz);
        if (dist>w.r || dist<0.1) return;
        if (w.dot>0) { const fx=-Math.sin(p.yaw), fz=-Math.cos(p.yaw), dot=(dx*fx+dz*fz)/dist; if (dot<w.dot) return; }
        const base = weapon==='bow' ? Math.round(28+52*Math.max(0,Math.min(1,Number(d.p)||0))) : w.d;
        p.weapon=weapon; p.lastFire=now; hitPlayer(p,target,base,weapon); break;
      }
      case 'proj': {                                 // стрела/ракета: показать остальным игрокам
        if (now-(p.lastProj||0)<120 || !['a','r'].includes(d.k) || ![d.x,d.y,d.z,d.dx,d.dy,d.dz,d.v].every(Number.isFinite)) return; p.lastProj=now;
        broadcast({t:'proj',id:p.id,k:d.k,x:d.x,y:d.y,z:d.z,dx:d.dx,dy:d.dy,dz:d.dz,v:Math.max(1,Math.min(80,d.v))},ws); break;
      }
      case 'boom': {                                 // взрыв РПГ: радиусный урон по игрокам (чем дальше от центра, тем меньше)
        if (![d.x,d.y,d.z].every(Number.isFinite) || now-(p.lastBoom||0)<400) return;
        if (Math.hypot(d.x-p.x,d.z-p.z)>150) return; p.lastBoom=now;
        for (const q of players.values()) { if (q===p) continue; const dd=Math.hypot(q.x-d.x,q.y+1-d.y,q.z-d.z); if (dd<6) hitPlayer(p,q,Math.max(1,Math.round(100*(1-dd/6))),'rpg'); }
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
  broadcast({ t: 'pl', l: [...players.values()].map(({ id, x, y, z, yaw, pit, fl, weapon, gear, hp }) => ({ id, x: +x.toFixed(2), y: +y.toFixed(2), z: +z.toFixed(2), yaw: +yaw.toFixed(3), pit: +(pit || 0).toFixed(2), fl: fl | 0, weapon, gear, hp })) });
}, 50);
function sendToId(id, data) { for (const [w, q] of players) if (q.id === id) { send(w, data); return; } }
function dispatch(evs) {
  for (const e of evs) {
    if (e.to != null) { const { to, ...rest } = e; sendToId(to, rest); } else broadcast(e);
  }
}
let lastWorld = Date.now();
const worldTick = setInterval(() => {
  const now = Date.now(), dt = Math.min(0.25, (now - lastWorld) / 1000); lastWorld = now;
  const act = [...players.values()].filter(q => q.hasPos);
  const evs = []; world.tick(dt, now, act, evs); dispatch(evs);
  const dl = world.deltas(); if (dl.length && players.size) broadcast({ t: 'an', l: dl });
}, 100);
const worldSave = setInterval(() => world.save(WORLD_FILE), 5000);
const saveTick = setInterval(saveBuilds, 5000);

httpServer.listen(PORT, '0.0.0.0', () => console.log(`ISMAILOV OXIDE multiplayer listening on ${PORT} (max ${MAX_PLAYERS} players)`));
function shutdown() { clearInterval(heartbeat); clearInterval(stateTick); clearInterval(saveTick); clearInterval(worldTick); clearInterval(worldSave); dirty = true; saveBuilds(); world.markDirty(); world.save(WORLD_FILE); for (const ws of wss.clients) ws.close(1001, 'Server shutdown'); httpServer.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
