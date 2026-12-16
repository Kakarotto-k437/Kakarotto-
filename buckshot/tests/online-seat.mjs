// 线上座位回收验证（直连公网 wss）
// 场景：①大厅假死回收 ②对局中掉线→AI托管→同设备认回座位 ③房主移出
import WebSocket from 'ws';

const BASE = 'https://ledger-book-50995.app.workbuddy.host/?sharecode=PGI5UWLYTW';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (n, ok, extra = '') => { console.log(`${ok ? '✅' : '❌'} ${n}${extra ? ' — ' + extra : ''}`); ok ? pass++ : fail++; };

const res = await fetch(BASE);
const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
const wsUrl = 'wss://ledger-book-50995.app.workbuddy.host/ws?sharecode=PGI5UWLYTW';
console.log('页面:', res.status);

function open(autoPong = true) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: cookie ? { Cookie: cookie } : {}, autoPong });
    ws.msgs = [];
    ws.on('message', (m) => { try { ws.msgs.push(JSON.parse(String(m))); } catch {} });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    setTimeout(() => reject(new Error('ws 超时')), 15000);
  });
}
const send = (ws, o) => ws.send(JSON.stringify(o));
const last = (ws, t) => [...ws.msgs].reverse().find((m) => m.t === t);
const waitFor = async (ws, t, ms = 12000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const m = last(ws, t); if (m) return m; await sleep(150); }
  return null;
};
const waitPlayers = async (ws, n, ms = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = last(ws, 'room')?.room;
    if (r && r.players.length === n) return { room: r, sec: ((Date.now() - t0) / 1000).toFixed(1) };
    await sleep(500);
  }
  return { room: last(ws, 'room')?.room, sec: null };
};

/* ① 大厅：假死座位回收 */
const A = await open();
send(A, { t: 'create', name: '线上甲', cid: 'cid-oa1' });
const jA = await waitFor(A, 'joined');
check('公网建房', !!jA, jA && '房间 ' + jA.code);
const code1 = jA.code;

const B = await open(false);           // 不回 pong：模拟手机切后台
send(B, { t: 'join', code: code1, name: '线上乙', cid: 'cid-ob1' });
await waitFor(B, 'joined');
let r = await waitPlayers(A, 2, 8000);
check('两人在房', r.room?.players.length === 2, JSON.stringify(r.room?.players.map((p) => p.name)));

r = await waitPlayers(A, 1, 30000);
check('假死后座位自动回收', !!r.sec, r.sec ? `${r.sec}s 内 2→1` : `仍 ${r.room?.players.length} 人`);

/* ② 对局中：掉线→AI 托管→同设备重连认回原座位 */
const C = await open();
send(C, { t: 'join', code: code1, name: '线上丙', cid: 'cid-oc1' });
await waitFor(C, 'joined');
r = await waitPlayers(A, 2, 8000);
check('第三人补位', r.room?.players.length === 2);

send(A, { t: 'start' });               // 房主开局
await sleep(1200);
const viewA = last(A, 'view')?.view;
check('对局已开始', !!viewA && viewA.phase !== 'over', viewA && `phase=${viewA.phase}`);

// 直接断开：模拟关页面 / 切后台被系统杀进程
C.terminate();
await sleep(1500);
let keptRoom = last(A, 'room')?.room;
const before = keptRoom?.players.length;
// 服务端在开局中不删座位，等最多 25s 观察人数是否仍为 2
let seconds = 0;
while (seconds < 25) { await sleep(1000); seconds++; if ((last(A, 'room')?.room.players.length) !== before) break; }
check('开局中掉线保留座位（AI 托管）', last(A, 'room')?.room.players.length === before,
  `人数 ${last(A, 'room')?.room.players.length}`);

const C2 = await open();
send(C2, { t: 'join', code: code1, name: '线上丙', cid: 'cid-oc1' });
const jC2 = await waitFor(C2, 'joined');
const viewC = await waitFor(C2, 'view', 8000);
check('同设备重连认回原座位', jC2?.you === last(C, 'joined')?.you, `id ${jC2?.you} vs 原 ${last(C, 'joined')?.you}`);
check('重连后拿到对局视图', !!viewC, viewC && `phase=${viewC.view.phase} 座位 ${viewC.view.players?.length}`);
check('重连不新增座位', last(A, 'room')?.room.players.length === before, `人数 ${last(A, 'room')?.room.players.length}`);

/* ③ 房主移出（另开一个未开局的房间） */
const D = await open();
send(D, { t: 'create', name: '甲房主', cid: 'cid-od1' });
const jD = await waitFor(D, 'joined');
const E = await open();
send(E, { t: 'join', code: jD.code, name: '待移出', cid: 'cid-oe1' });
const jE = await waitFor(E, 'joined');
await waitPlayers(D, 2, 8000);
send(D, { t: 'kick', id: jE.you });
const kicked = await waitFor(E, 'kicked', 6000);
r = await waitPlayers(D, 1, 8000);
check('房主移出玩家', !!kicked && r.room?.players.length === 1, `剩 ${r.room?.players.length} 人`);

console.log(`\n通过 ${pass} / ${pass + fail}`);
[A, B, C2, D, E].forEach((w) => { try { w.terminate?.(); } catch {} try { w.close(); } catch {} });
process.exit(fail ? 1 : 0);
