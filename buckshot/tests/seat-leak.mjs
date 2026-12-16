// 座位泄漏回归：手机切后台 / 杀页面 / 网络掉线 之后，僵尸座位必须被回收，
// 而且同一台设备重连要"认回"自己的座位，不能又排一个人。
//
// 自己起一个测试服务（PORT=3100 + 很短的心跳），不影响本地 3000 的游戏服。
// 用法：node tests/seat-leak.mjs
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PORT = 3100;
const HB = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

const srv = spawn(process.execPath, ['server.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(PORT), HB_MS: String(HB), GC_MS: '300' },
  stdio: 'ignore'
});

function connect(opts = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, opts);
  ws.box = [];
  ws.on('message', (raw) => ws.box.push(JSON.parse(String(raw))));
  return new Promise((ok, no) => {
    ws.on('open', () => ok(ws));
    ws.on('error', no);
  });
}
const send = (ws, o) => ws.send(JSON.stringify(o));
const lastRoom = (ws) => [...ws.box].reverse().find((m) => m.t === 'room')?.room;
const lastJoined = (ws) => [...ws.box].reverse().find((m) => m.t === 'joined');

async function waitPort() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/net`);
      if (r.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error('测试服务没起来');
}

async function main() {
  await waitPort();

  // 1) 建房 + 正常加入
  const A = await connect();
  send(A, { t: 'create', name: '房主', cid: 'cid-A' });
  await sleep(400);
  const code = lastJoined(A)?.code;

  const B = await connect({ autoPong: false });   // 模拟"假装还活着"的手机 socket
  send(B, { t: 'join', code, name: '手机乙', cid: 'cid-B' });
  await sleep(500);
  check('两人进房', lastRoom(A).players.length === 2, JSON.stringify(lastRoom(A).players.map((p) => p.name)));

  // 2) 乙不回心跳 → 服务端主动踢掉，座位必须被收回
  await sleep(HB * 4 + 600);
  const afterHb = lastRoom(A);
  check('心跳判死：僵尸座位被回收', afterHb.players.length === 1,
    `剩 ${afterHb.players.length} 人：${afterHb.players.map((p) => p.name).join(',')}`);

  // 3) 同一台设备（同 cid）重新进房 → 一个座位，不是两个
  const B2 = await connect();
  send(B2, { t: 'join', code, name: '手机乙', cid: 'cid-B' });
  await sleep(500);
  check('同设备重连：只占一个座位', lastRoom(A).players.length === 2,
    JSON.stringify(lastRoom(A).players.map((p) => p.name)));
  check('重连后座位名正确', lastRoom(A).players.some((p) => p.name === '手机乙'));

  // 4) 开局后直接断线（页面被杀）：座位转 AI 托管，但同一 cid 回来要能认回
  send(A, { t: 'start' });
  await sleep(600);
  const bId = lastJoined(B2).you;
  B2.terminate();                       // 突然消失，不发 leave
  await sleep(700);
  const mid = lastRoom(A);
  check('对局中掉线：座位保留给 AI', mid.players.length === 2, `人数 ${mid.players.length}`);
  check('掉线座位被标记为断开/AI',
    mid.players.some((p) => p.id === bId && (p.connected === false || p.ai === true)),
    JSON.stringify(mid.players));

  const B3 = await connect();
  send(B3, { t: 'join', code, name: '手机乙', cid: 'cid-B' });
  await sleep(700);
  const back = lastRoom(A);
  check('换一条连接回来：认回原座位，不多人', back.players.length === 2, `人数 ${back.players.length}`);
  check('认回的是同一个座位 id', lastJoined(B3)?.you === bId, `${lastJoined(B3)?.you} vs ${bId}`);
  check('回来后能拿到对局视图', !!(B3.box.find((m) => m.t === 'view')), '有 view');

  // 5) 房主清理：伪造一个"断开"的座位（直接 terminate 但服务端尚未回收）
  const C = await connect({ autoPong: false });
  send(C, { t: 'join', code: '____', name: '幽灵', cid: 'cid-C' });
  await sleep(200);
  // 换个方式：真实加入一个未开局的房间来测 kick
  const A2 = await connect();
  send(A2, { t: 'create', name: '新房间主', cid: 'cid-A2' });
  await sleep(400);
  const code2 = lastJoined(A2)?.code;
  const D = await connect({ autoPong: false });
  send(D, { t: 'join', code: code2, name: '要掉线的人', cid: 'cid-D' });
  await sleep(400);
  // 断线后立刻尝试 kick（此时服务端可能已收回，也可能还挂着）
  D.terminate();
  await sleep(120);
  const beforeKick = lastRoom(A2);
  send(A2, { t: 'kick', id: beforeKick.players.find((p) => p.name === '要掉线的人')?.id || 'x' });
  await sleep(500);
  check('房主可清理陌生座位（或已被自动回收）', lastRoom(A2).players.length <= 1,
    JSON.stringify(lastRoom(A2).players.map((p) => p.name)));

  // 6) 非房主不能踢人
  const E = await connect();
  send(E, { t: 'create', name: 'E', cid: 'cid-E' });
  await sleep(300);
  const code3 = lastJoined(E)?.code;
  const F = await connect({ autoPong: false });
  send(F, { t: 'join', code: code3, name: 'F', cid: 'cid-F' });
  await sleep(400);
  const fid = lastJoined(F)?.you;
  F.box.length = 0;
  send(F, { t: 'kick', id: fid });
  await sleep(300);
  check('非房主不能踢人', F.box.some((m) => m.t === 'err'), JSON.stringify(F.box.slice(-1)));

  A.close(); A2.close(); E.close();
  srv.kill();

  const bad = results.filter((r) => !r.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${bad.length} 项`);
  bad.forEach((b) => console.log(' - ' + b.name + ' :: ' + b.detail));
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => { console.error('脚本出错', e); try { srv.kill(); } catch {} process.exit(2); });
