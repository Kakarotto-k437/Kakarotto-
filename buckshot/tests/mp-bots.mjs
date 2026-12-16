// 联机端到端测试：4 个机器人客户端 + 1 个越界客户端
import WebSocket from 'ws';

const URL = 'ws://localhost:3000/ws';

function client(name) {
  const ws = new WebSocket(URL);
  const c = { name, ws, id: null, code: null, view: null, errors: [], room: null, done: false };
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.t === 'joined') { c.id = m.you; c.code = m.code; }
    if (m.t === 'room') c.room = m.room;
    if (m.t === 'view') onView(c, m.view);
    if (m.t === 'err') { c.errors.push(m.msg); onErr(c, m.msg); }
  });
  c.send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
  return c;
}

let finished = 0;
const N = 4;
let acted = 0;
const seen = { errOutOfTurn: 0, errNoItem: 0 };

function onView(c, v) {
  c.view = v;
  if (v.phase === 'over') {
    c.done = true;
    c.final = v;
    return;
  }
  if (!v.canAct || c.acting) return;
  c.acting = true;
  setTimeout(() => {
    c.acting = false;
    if (!c.view || c.view.phase !== 'playing' || !c.view.canAct) return;
    const me = c.view.seats.find((s) => s.id === c.view.you);
    const foes = c.view.seats.filter((s) => s.id !== c.view.you && s.alive);
    acted++;
    if (Math.random() < 0.45 && me.hand.length) {
      const id = me.hand[Math.floor(Math.random() * me.hand.length)];
      const opts = {};
      const def = IDS[id];
      if (def && def.target === 'other' && foes.length) {
        const t = foes[Math.floor(Math.random() * foes.length)];
        opts.targetId = t.id;
        if (t.hand && t.hand.length) opts.itemId = t.hand[0];
      }
      c.send({ t: 'act', action: { kind: 'use', itemId: id, opts } });
    } else {
      const pool = [{ id: me.id }, ...foes];
      const t = pool[Math.floor(Math.random() * pool.length)];
      c.send({ t: 'act', action: { kind: 'shoot', targetId: t.id } });
    }
  }, 30 + Math.random() * 40);
}

function onErr(c, msg) {
  // 决策被拒绝时兜底开一枪，避免卡住
  if (!c.view || c.view.phase !== 'playing' || !c.view.canAct) return;
  const foes = c.view.seats.filter((s) => s.id !== c.view.you && s.alive);
  if (foes.length) {
    c.send({ t: 'act', action: { kind: 'shoot', targetId: foes[0].id } });
  }
}

// 从 items.js 拿道具的目标信息
const { ITEMS: IDS } = await import('../src/items.js');

const A = client('A');
await new Promise((r) => A.ws.on('open', r));
A.send({ t: 'create', name: 'A' });
await new Promise((r) => setTimeout(r, 200));
const code = A.code;
console.log('房间号:', code);

const others = [];
for (let i = 1; i < N; i++) {
  const c = client('P' + i);
  await new Promise((r) => c.ws.on('open', r));
  c.send({ t: 'join', code, name: 'P' + i });
  others.push(c);
  await new Promise((r) => setTimeout(r, 120));
}

// 越界测试：第 5 个人
const E = client('E');
await new Promise((r) => E.ws.on('open', r));
E.send({ t: 'join', code, name: 'E' });
await new Promise((r) => setTimeout(r, 200));
console.log('第 5 人加入结果:', E.errors[0] || '（没有报错 —— 有问题）');

// 不存在的房间
const F = client('F');
await new Promise((r) => F.ws.on('open', r));
F.send({ t: 'join', code: 'ZZZZ', name: 'F' });
await new Promise((r) => setTimeout(r, 200));
console.log('加入不存在房间:', F.errors[0] || '（没有报错 —— 有问题）');

// 非房主开始
others[0].send({ t: 'start' });
await new Promise((r) => setTimeout(r, 200));
console.log('非房主开始游戏:', others[0].errors[0] || '（没有报错 —— 有问题）');

A.send({ t: 'start' });
await new Promise((r) => setTimeout(r, 300));

const all = [A, ...others];
const t0 = Date.now();
while (Date.now() - t0 < 40000 && !all.every((c) => c.done)) {
  await new Promise((r) => setTimeout(r, 200));
}

const finishedAll = all.filter((c) => c.done);
console.log(`结束的客户端: ${finishedAll.length}/${all.length}，总行动 ${acted} 次`);
if (finishedAll.length) {
  const winners = new Set(finishedAll.map((c) => c.final.winnerId));
  console.log('获胜者 id:', [...winners].join(',') || '无');
  console.log('是否只有一个胜者:', winners.size <= 1 ? '是' : '否（异常）');
  const v = finishedAll[0].final;
  console.log('对局人数:', v.seats.length, '| 日志条数:', v.log.length);
  console.log('最后 3 条:', v.log.slice(-3).map((l) => l.text).join(' / '));

  // 一致性：所有客户端看到相同的血量
  const sig = all.map((c) => c.view.seats.map((s) => s.hp).join(','));
  console.log('各客户端血量快照一致:', new Set(sig).size === 1 ? '是' : '否 ' + JSON.stringify(sig));
}

all.forEach((c) => c.ws.close());
E.ws.close();
F.ws.close();
console.log(finishedAll.length === all.length ? '✅ 联机测试通过' : '⚠️ 有客户端未收到结算');
