// 恶魔轮盘 · 本地联机服务端
// 单端口：静态资源 + WebSocket，权威对局状态全部在服务端。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { createMatch, shoot, useItem, viewFor, currentPlayer, alivePlayers } from './src/engine.js';
import { runAiTurn, aiStep } from './src/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const SRC = path.join(__dirname, 'src');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

/* ---------------- 静态服务 ---------------- */

function sendFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';

  // 防目录穿越
  const safeJoin = (base, p) => {
    const full = path.normalize(path.join(base, p));
    return full.startsWith(base) ? full : null;
  };

  // 告诉前端："别的设备该用哪个地址进来"（房主自己是 localhost，发给朋友没用）
  if (urlPath === '/api/net') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ port: PORT, lan: lanAddresses() }));
    return;
  }

  if (urlPath.startsWith('/src/')) {
    const f = safeJoin(SRC, urlPath.slice(5));
    if (f) return sendFile(res, f);
  }
  const f = safeJoin(PUBLIC, urlPath);
  if (f) return sendFile(res, f);

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
});

/* ---------------- 房间 ---------------- */

/** @type {Map<string, any>} */
const rooms = new Map();
let idSeq = 0;

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return 'R' + Math.floor(Math.random() * 9000 + 1000);
}

function roomInfo(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    started: !!room.state,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      ai: !!p.ai
    }))
  };
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcastRoom(room) {
  const info = roomInfo(room);
  room.players.forEach((p) => p.ws && send(p.ws, { t: 'room', room: info }));
}

function broadcastViews(room) {
  if (!room.state) return;
  room.players.forEach((p) => {
    if (p.ws) send(p.ws, { t: 'view', view: viewFor(room.state, p.id) });
  });
}

function broadcastAll(room) {
  broadcastRoom(room);
  broadcastViews(room);
}

/* ---------------- AI 托管 ---------------- */

function scheduleAi(room) {
  clearTimeout(room.aiTimer);
  const st = room.state;
  if (!st || st.phase !== 'playing') return;
  const cur = currentPlayer(st);
  if (!cur) return;

  const humanSeat = room.players.find((p) => p.id === cur.id);
  const isAuto = cur.isAI || (humanSeat && !humanSeat.connected);
  if (!isAuto) return;

  room.aiTimer = setTimeout(() => {
    if (!room.state || room.state !== st || st.phase !== 'playing') return;
    const who = currentPlayer(st);
    if (!who || who.id !== cur.id) return;
    try {
      runAiTurn(st, 2, (kind, x, opts) =>
        kind === 'shoot' ? shoot(st, cur.id, x) : useItem(st, cur.id, x, opts)
      );
    } catch (e) {
      console.error('AI 托管出错', e);
      try { shoot(st, cur.id, cur.id); } catch (_) {}
    }
    broadcastAll(room);
    scheduleAi(room);
  }, 900);
}

/* ---------------- 连接处理 ---------------- */

const wss = new WebSocketServer({ server, path: '/ws' });

// 心跳：手机切后台 / 杀进程时 TCP 常常不会主动发 FIN，
// 光靠 close 事件会留下"僵尸座位"，所以服务端主动 ping，不回就踢。
const HB_MS = Number(process.env.HB_MS || 10000);

wss.on('connection', (ws) => {
  ws.meta = { room: null, playerId: null };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});

  ws.on('message', (raw) => {
    ws.isAlive = true;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    try {
      handle(ws, msg);
    } catch (e) {
      console.error('处理消息出错', e);
      send(ws, { t: 'err', msg: '服务器内部错误' });
    }
  });

  ws.on('close', () => {
    // 断线：未开局直接还座，开局中交给 AI 托管
    leaveRoom(ws);
  });
});

// 每 HB_MS 检查一轮：没回 pong 的直接 terminate —— close 事件会跟着触发、座位被收回
const hbTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (_) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, HB_MS);
hbTimer.unref?.();

/* ---------------- 座位回收（兜底） ---------------- */
// 心跳之外再兜一层：任何 ws 不是 OPEN 的座位都算掉线；未开局就清掉，
// 对局中保留座位交给 AI。这样即使 close 事件丢了也不会长期占位。
const GC_MS = Number(process.env.GC_MS || 5000);

const gcTimer = setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    const playing = !!(room.state && room.state.phase === 'playing');
    let changed = false;

    for (const p of [...room.players]) {
      const open = p.ws && p.ws.readyState === 1;
      if (open) continue;
      if (playing) {
        if (p.connected || !p.ai) { p.connected = false; p.ws = null; p.ai = true; changed = true; }
        p.droppedAt = p.droppedAt || now;
        continue;
      }
      // 未开局：断开超过 1.5 秒就还座（给刷新 / 短暂重连留一点余量）
      if (!p.droppedAt) { p.droppedAt = now; p.connected = false; p.ws = null; changed = true; }
      else if (now - p.droppedAt > 1500) {
        dropPlayer(room, p.id);
        changed = true;
      }
    }
    if (changed && rooms.has(room.code)) broadcastRoom(room);

    // 没人了：立即回收；整局都掉线则留 10 分钟（也许有人会回来）
    if (!room.players.length) {
      clearTimeout(room.aiTimer);
      rooms.delete(room.code);
      continue;
    }
    const anyLive = room.players.some((p) => p.ws && p.ws.readyState === 1);
    if (anyLive) room.emptyAt = 0;
    else {
      room.emptyAt = room.emptyAt || now;
      if (now - room.emptyAt > 600000) { clearTimeout(room.aiTimer); rooms.delete(room.code); }
    }
  }
}, GC_MS);
gcTimer.unref?.();

function handle(ws, msg) {
  switch (msg.t) {
    case 'create': {
      const code = makeCode();
      const room = {
        code,
        hostId: null,
        players: [],
        state: null,
        aiTimer: null
      };
      rooms.set(code, room);
      joinRoom(ws, room, msg.name || '玩家', msg.cid);
      break;
    }

    case 'join': {
      const code = String(msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(ws, { t: 'err', msg: '房间不存在，检查一下房间号' });
      const mine = seatOf(room, ws.meta.playerId) || seatByCid(room, msg.cid);
      // 已经在同一个房间里（同一条连接，或同一台设备重连）：只改名，不再占一个座位
      if (room.state && !mine) return send(ws, { t: 'err', msg: '这局已经开始了' });
      if (!mine && room.players.length >= 4) return send(ws, { t: 'err', msg: '房间满了（最多 4 人）' });
      joinRoom(ws, room, msg.name || '玩家', msg.cid);
      break;
    }

    case 'rename': {
      const room = ws.meta.room;
      if (!room) return;
      const p = seatOf(room, ws.meta.playerId);
      if (!p) return;
      applyName(room, p, msg.name);
      broadcastAll(room);
      // 回执：让客户端知道服务器最终采用的名字（会被截断/兜底成"玩家"）
      send(ws, { t: 'renamed', name: p.name });
      break;
    }

    case 'leave': {
      leaveRoom(ws);
      send(ws, { t: 'left' });
      break;
    }

    // 房主清位：把某个玩家移出房间（掉线的、或者占着位置不动的）
    case 'kick': {
      const room = ws.meta.room;
      if (!room) return;
      if (room.hostId !== ws.meta.playerId) return send(ws, { t: 'err', msg: '只有房主能移出玩家' });
      if (room.state && room.state.phase === 'playing') return send(ws, { t: 'err', msg: '对局中不能移出玩家' });
      const p = seatOf(room, String(msg.id || ''));
      if (!p || p.id === ws.meta.playerId) return;
      if (p.ws) { try { send(p.ws, { t: 'kicked' }); p.ws.close(); } catch (_) {} }
      dropPlayer(room, p.id);
      break;
    }

    case 'start': {
      const room = ws.meta.room;
      if (!room) return;
      if (room.hostId !== ws.meta.playerId) return send(ws, { t: 'err', msg: '只有房主能开始游戏' });
      if (room.players.length < 2) return send(ws, { t: 'err', msg: '至少需要 2 名玩家' });
      if (room.state) return;

      const players = room.players.map((p, i) => ({
        id: p.id,
        name: p.name,
        isAI: false
      }));
      room.state = createMatch({ mode: 'mp', players, seed: Date.now() });
      broadcastAll(room);
      scheduleAi(room);
      break;
    }

    case 'act': {
      const room = ws.meta.room;
      if (!room || !room.state) return;
      const st = room.state;
      const me = ws.meta.playerId;
      const a = msg.action || {};
      let res;
      if (a.kind === 'shoot') res = shoot(st, me, a.targetId);
      else if (a.kind === 'use') res = useItem(st, me, a.itemId, a.opts || {});
      else return;

      if (res && res.ok === false) return send(ws, { t: 'err', msg: res.error });
      broadcastAll(room);
      scheduleAi(room);
      break;
    }

    case 'again': {
      const room = ws.meta.room;
      if (!room) return;
      if (room.state && room.state.phase === 'playing') {
        return send(ws, { t: 'err', msg: '这局还没结束' });
      }
      // 房主不在线（掉线/退出）时，任何在场玩家都能把大家带回大厅，
      // 否则结算后整个房间会卡死在结果页没人能重开。
      const host = room.players.find((p) => p.id === room.hostId);
      const hostAlive = host && host.connected;
      if (hostAlive && room.hostId !== ws.meta.playerId) {
        return send(ws, { t: 'err', msg: '等房主开下一局' });
      }
      room.state = null;
      room.players.forEach((p) => { p.ai = !p.connected; });
      // 告诉所有人回大厅：只发 room 的话，别人还停在结算页
      room.players.forEach((p) => { if (p.ws) send(p.ws, { t: 'again' }); });
      broadcastRoom(room);
      break;
    }

    case 'ping':
      send(ws, { t: 'pong' });
      break;
  }
}

function cleanName(v) {
  const s = String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, '')   // 控制字符（含换行）直接扔掉
    .trim();
  return s.slice(0, 10) || '玩家';
}

function seatOf(room, id) {
  if (!room || !id) return null;
  return room.players.find((p) => p.id === id) || null;
}

/** 改名：席位与进行中的对局同时生效，避免半路改完还是旧名字 */
function applyName(room, player, rawName) {
  player.name = cleanName(rawName);
  if (room.state && Array.isArray(room.state.players)) {
    const sp = room.state.players.find((p) => p.id === player.id);
    if (sp) sp.name = player.name;
  }
}

function dropPlayer(room, id) {
  const i = room.players.findIndex((p) => p.id === id);
  if (i < 0) return;
  room.players.splice(i, 1);
  if (!room.players.length) {
    clearTimeout(room.aiTimer);
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === id) {
    const next = room.players.find((p) => p.connected) || room.players[0];
    room.hostId = next.id;
  }
  broadcastRoom(room);
}

/**
 * 归还座位。
 * 对局进行中永远只做"交给 AI 托管"——直接删座位会让引擎和房间名单对不上，
 * 轮到该座位时整局卡死。未开局才真正删除（并顺延房主）。
 */
function leaveRoom(ws, opts = {}) {
  const room = ws.meta.room;
  const id = ws.meta.playerId;
  ws.meta.room = null;
  ws.meta.playerId = null;
  if (!room) return;

  const p = seatOf(room, id);
  if (!p) return;

  const playing = room.state && room.state.phase === 'playing';
  if (playing) {
    p.connected = false;
    p.ws = null;
    p.ai = true;
    p.droppedAt = Date.now();
    broadcastRoom(room);
    scheduleAi(room);
    return;
  }
  dropPlayer(room, p.id);
}

function seatByCid(room, cid) {
  const c = String(cid || '').slice(0, 40);
  if (!room || !c) return null;
  return room.players.find((p) => p.cid === c) || null;
}

function joinRoom(ws, room, rawName, rawCid) {
  const name = cleanName(rawName);
  const cid = String(rawCid || '').slice(0, 40);

  // ① 同一条连接重复点"加入"：复用原座位只改名 —— 这是幽灵玩家的根因
  if (ws.meta.room === room) {
    const p = seatOf(room, ws.meta.playerId);
    if (p) {
      if (cid) p.cid = cid;
      applyName(room, p, name);
      p.connected = true;
      p.ai = false;
      p.ws = ws;
      p.droppedAt = 0;
      send(ws, { t: 'joined', you: p.id, code: room.code, name: p.name });
      broadcastAll(room);
      return p;
    }
  }

  // ② 同一台设备（cid 相同）之前留下的座位：接管它，而不是再排一个人。
  //    手机切后台 / 关掉页面再打开、ws 悄悄掉线，都会走到这里。
  const old = seatByCid(room, cid);
  const oldOpen = old && old.ws && old.ws.readyState === 1;
  if (old && !oldOpen) {
    if (ws.meta.room) leaveRoom(ws);
    old.ws = ws;
    old.connected = true;
    old.ai = false;
    old.droppedAt = 0;
    applyName(room, old, name);
    if (!room.hostId) room.hostId = old.id;
    ws.meta.room = room;
    ws.meta.playerId = old.id;
    send(ws, { t: 'joined', you: old.id, code: room.code, name: old.name });
    broadcastAll(room);
    if (room.state) send(ws, { t: 'view', view: viewFor(room.state, old.id) });
    return old;
  }

  // ③ 从别的房间过来：先把旧座位还掉再入座
  if (ws.meta.room) leaveRoom(ws);

  const id = 'p' + (++idSeq) + '_' + Math.random().toString(36).slice(2, 6);
  const player = { id, name, ws, cid, connected: true, ai: false, droppedAt: 0 };
  room.players.push(player);
  if (!room.hostId) room.hostId = id;

  ws.meta.room = room;
  ws.meta.playerId = id;

  send(ws, { t: 'joined', you: id, code: room.code, name });
  broadcastRoom(room);
  if (room.state) send(ws, { t: 'view', view: viewFor(room.state, id) });
  return player;
}

/* ---------------- 启动 ---------------- */

// 本机所有可用的局域网 IPv4（排除回环、链路本地、虚拟网卡）
const VIRTUAL_NIC = /vmware|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|loopback|tailscale|zerotier|npcap|tap-|tun\d/i;

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (VIRTUAL_NIC.test(name)) continue;   // 虚拟网卡给别人也用不上
    for (const a of addrs || []) {
      if (!a || (a.family !== 'IPv4' && a.family !== 4)) continue;
      if (a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      out.push(a.address);
    }
  }
  return out.sort((a, b) => {
    // 家用网段优先：192.168 > 10 > 172.16-31，其余靠后
    const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
    return rank(a) - rank(b);
  });
}

server.listen(PORT, '0.0.0.0', () => {
  const lan = lanAddresses();
  console.log(`\n  🎲 恶魔轮盘 · 服务已启动`);
  console.log(`  本机：    http://localhost:${PORT}`);
  lan.forEach((ip) => console.log(`  局域网：  http://${ip}:${PORT}`));
  console.log('');
});
