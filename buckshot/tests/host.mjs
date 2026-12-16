// 起一个房间，塞 3 个机器人，等浏览器作为第 4 人加入后开局
import WebSocket from 'ws';
import fs from 'node:fs';

const URL = 'ws://localhost:3000/ws';
const BOTS = 3;

const clients = [];
function client(name) {
  const ws = new WebSocket(URL);
  const c = { name, ws, id: null, view: null, acting: false };
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.t === 'joined') c.id = m.you;
    if (m.t === 'room') c.room = m.room;
    if (m.t === 'view') { c.view = m.view; act(c, m.view); }
    if (m.t === 'err') fallback(c);
  });
  c.send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
  return c;
}

function act(c, v) {
  if (v.phase !== 'playing' || !v.canAct || c.acting) return;
  c.acting = true;
  setTimeout(() => {
    c.acting = false;
    if (!c.view || !c.view.canAct || c.view.phase !== 'playing') return;
    const me = c.view.seats.find((s) => s.id === c.view.you);
    const foes = c.view.seats.filter((s) => s.id !== c.view.you && s.alive);
    if (!foes.length) return;
    // 只做简单但合法的动作，方便截图稳定
    if (Math.random() < 0.35 && me.hand.length) {
      const id = me.hand[0];
      const opts = { targetId: foes[0].id };
      if (foes[0].hand && foes[0].hand.length) opts.itemId = foes[0].hand[0];
      c.send({ t: 'act', action: { kind: 'use', itemId: id, opts } });
    } else {
      const t = Math.random() < 0.5 ? me : foes[Math.floor(Math.random() * foes.length)];
      c.send({ t: 'act', action: { kind: 'shoot', targetId: t.id } });
    }
  }, 600 + Math.random() * 500);
}

function fallback(c) {
  if (!c.view || !c.view.canAct) return;
  const foes = c.view.seats.filter((s) => s.id !== c.view.you && s.alive);
  if (foes.length) c.send({ t: 'act', action: { kind: 'shoot', targetId: foes[0].id } });
}

const host = client('房主');
await new Promise((r) => host.ws.on('open', r));
host.send({ t: 'create', name: '陈默' });
await new Promise((r) => setTimeout(r, 300));
const code = host.code || (host.room && host.room.code);
fs.writeFileSync('tests/code.txt', String(code));
console.log('房间号已写入:', code);

const names = ['小满', '老周'];
for (let i = 0; i < BOTS - 1; i++) {
  const c = client(names[i]);
  await new Promise((r) => c.ws.on('open', r));
  c.send({ t: 'join', code, name: names[i] });
  clients.push(c);
  await new Promise((r) => setTimeout(r, 200));
}

// 等浏览器加入凑满 4 人（最多 25 秒）
let waited = 0;
while (waited < 25000) {
  await new Promise((r) => setTimeout(r, 500));
  waited += 500;
  const n = host.room ? host.room.players.length : 0;
  if (n >= 4) break;
}
console.log('当前人数:', host.room ? host.room.players.length : '?');
host.send({ t: 'start' });
console.log('已开局，保持 40 秒供截图…');
await new Promise((r) => setTimeout(r, 40000));
process.exit(0);
