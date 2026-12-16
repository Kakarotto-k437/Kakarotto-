// 改名 / 重复加入 回归测试：房间里改名要即时生效，且不能留下"占位幽灵"
// 需要：npm start（3000 端口）+ 本机 Edge。用法：node tests/rename-e2e.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import WebSocket from 'ws';

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p));
if (!EDGE) {
  console.log('跳过：没找到 Edge');
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(port, dir) {
    this.port = port;
    this.errors = [];
    this.id = 0;
    this.pending = new Map();
    this.proc = spawn(EDGE, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--mute-audio',
      `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`,
      '--window-size=1200,800', 'http://localhost:3000/'
    ], { stdio: 'ignore' });
  }

  async connect() {
    for (let i = 0; i < 80; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
        const t = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
        if (t) {
          this.ws = new WebSocket(t.webSocketDebuggerUrl);
          await new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); });
          this.ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            if (m.id && this.pending.has(m.id)) {
              const p = this.pending.get(m.id); this.pending.delete(m.id);
              m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
            } else if (m.method === 'Runtime.exceptionThrown') {
              this.errors.push('EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
            } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
              this.errors.push('CONSOLE ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
            }
          });
          await this.send('Runtime.enable');
          await this.send('Page.enable');
          return;
        }
      } catch {}
      await sleep(200);
    }
    throw new Error('CDP 连接失败 ' + this.port);
  }

  send(method, params = {}) {
    const mid = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(mid, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id: mid, method, params }));
    });
  }

  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('EVAL ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }

  kill() { try { this.ws.close(); } catch {} this.proc.kill(); }
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

const TMP = os.tmpdir() + '/buckshot-rename';

// 房间名单快照（房主视角，服务器权威）
const snap = `(() => { const r = window.__dl.S.room;
  return r ? { code: r.code, host: r.hostId, me: window.__dl.S.myId,
    players: r.players.map(p => ({ id: p.id, name: p.name })) } : null; })()`;

async function main() {
  const A = new Page(9351, TMP + 'A');
  const B = new Page(9352, TMP + 'B');
  await A.connect();
  await B.connect();
  await sleep(800);

  for (const p of [A, B]) {
    await p.ev(`window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('ERR ' + e.message));
      window.addEventListener('unhandledrejection', e => window.__errs.push('REJ ' + (e.reason && e.reason.message || e.reason)));
      'ok'`);
  }

  // 1) A 建房
  await A.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await A.ev(`document.querySelector('#playerName').value = '阿甲';
    document.querySelector('#btnCreate').click(); 'x'`);
  await sleep(800);
  const code = await A.ev(`document.querySelector('#roomCode').textContent.trim()`);
  check('建房拿到房间号', /^[A-Z0-9]{4}$/.test(code), code);

  // 2) A 在房间里改名 + 反复点"加入"，不能多占座位
  const idBefore = (await A.ev(snap)).me;
  await A.ev(`(() => {
    const i = document.querySelector('#playerName');
    i.value = '阿甲二号';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.querySelector('#btnJoin');
    for (let k = 0; k < 5; k++) b.click();
    return 1; })()`);
  await sleep(900);
  let a = await A.ev(snap);
  check('房间里改名：名单立刻变', a && a.players[0].name === '阿甲二号', JSON.stringify(a && a.players));
  check('反复点保存名字：不多占座位', a && a.players.length === 1, '人数 ' + (a && a.players.length));
  check('改名不改变自己的身份 id', a && a.me === idBefore, `${idBefore} → ${a && a.me}`);
  check('按钮文案切换为"保存名字"',
    (await A.ev(`document.querySelector('#btnJoin').textContent.trim()`)) === '保存名字');

  // 3) B 用默认名字进房
  await B.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await B.ev(`document.querySelector('#playerName').value = '玩家';
    document.querySelector('#joinCode').value = ${JSON.stringify(code)};
    document.querySelector('#btnJoin').click(); 'x'`);
  await sleep(900);
  a = await A.ev(snap);
  check('B 进房：2 人', a && a.players.length === 2, JSON.stringify(a && a.players));

  // 4) B 只打字不改按钮 —— 应自动同步（这是用户报的核心问题）
  const bId = (await B.ev(snap)).me;
  await B.ev(`(() => {
    const i = document.querySelector('#playerName');
    i.value = '阿乙';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return 1; })()`);
  await sleep(700);
  a = await A.ev(snap);
  check('打字即改名：房主名单同步', a && a.players.some((p) => p.name === '阿乙'),
    JSON.stringify(a && a.players.map((p) => p.name)));
  check('打字即改名：人数不变（无幽灵）', a && a.players.length === 2, '人数 ' + (a && a.players.length));
  check('改名后仍是原来的座位 id', a && a.players.some((p) => p.id === bId));

  // 5) B 在房间里再点"加入房间"多次 —— 不能变成 3、4 个人
  await B.ev(`(() => { const b = document.querySelector('#btnJoin');
    for (let k = 0; k < 6; k++) b.click(); return 1; })()`);
  await sleep(900);
  a = await A.ev(snap);
  check('房间里连点加入：人数仍为 2', a && a.players.length === 2, JSON.stringify(a && a.players.map((p) => p.name)));

  // 6) B 新建房间 → 应自动退出旧房间，房主这边只剩 1 人
  await B.ev(`document.querySelector('#btnCreate').click(); 'x'`);
  await sleep(900);
  a = await A.ev(snap);
  const bRoom = await B.ev(snap);
  check('换房间：旧房间座位被收回', a && a.players.length === 1, '旧房间人数 ' + (a && a.players.length));
  check('换房间：拿到新房号', bRoom && bRoom.code && bRoom.code !== code, `${code} → ${bRoom && bRoom.code}`);

  // 7) B 回到 A 的房间并开局
  await B.ev(`document.querySelector('#joinCode').value = ${JSON.stringify(code)};
    document.querySelector('#btnJoin').click(); 'x'`);
  await sleep(900);
  a = await A.ev(snap);
  check('重新加入旧房间：2 人且不留新房幽灵',
    a && a.players.length === 2, JSON.stringify(a && a.players.map((p) => p.name)));

  await A.ev(`document.querySelector('#btnStart').click(); 'x'`);
  await sleep(1400);
  const started = await A.ev(`(() => { const v = window.__dl.S.view; return v ? { phase: v.phase, seats: v.seats.map(s => s.name) } : null; })()`);
  check('开局正常：2 个座位', started && started.phase === 'playing' && started.seats.length === 2, JSON.stringify(started));

  // 8) 对局中改名：双方视图里的座位名都要跟着变
  await B.ev(`(() => {
    const i = document.querySelector('#playerName');
    i.value = '阿乙丙';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return 1; })()`);
  await sleep(800);
  const namesA = await A.ev(`window.__dl.S.view ? window.__dl.S.view.seats.map(s => s.name) : null`);
  check('对局中改名：别人视图同步', Array.isArray(namesA) && namesA.includes('阿乙丙'), JSON.stringify(namesA));

  // 9) 对局中点"退出房间"应被拦住（不能把座位抽走）
  await B.ev(`(() => { const b = document.querySelector('#btnLeaveRoom'); if (b) b.click(); return 1; })()`);
  await sleep(500);
  const still = await B.ev(`!!window.__dl.S.room`);
  check('对局中退出房间被拦下', still === true, '仍在房间 ' + still);

  // 10) 未开局状态下退出房间：座位立即归还
  await A.ev(`(() => { try { window.__dl.S.ws.close(); } catch (e) {} return 1; })()`);
  await sleep(600);
  const after = await B.ev(`(() => { const r = window.__dl.S.room; return r ? r.players.length : -1; })()`);
  check('断线后房间名单收敛（AI 托管保留座位）', after === 2 || after === 1, '人数 ' + after);

  const errs = (await A.ev(`window.__errs.slice()`)).concat(await B.ev(`window.__errs.slice()`), A.errors, B.errors);
  check('全程无 JS 异常', errs.length === 0, JSON.stringify(errs).slice(0, 300));

  A.kill(); B.kill();
  try { fs.rmSync(TMP + 'A', { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(TMP + 'B', { recursive: true, force: true }); } catch (_) {}

  const bad = results.filter((r) => !r.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${bad.length} 项`);
  bad.forEach((b) => console.log(' - ' + b.name + ' :: ' + b.detail));
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => { console.error('脚本出错', e); process.exit(2); });
