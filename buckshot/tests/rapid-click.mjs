// 连点压测（需要 Edge + 已在 3000 端口起的服务：npm start）
// 覆盖：同一帧内连点开枪/用道具、连点开局与硬币、选目标弹层连点、
//       联机出手重复发送、断线兜底、15 秒随机乱点。
// 用法：node tests/rapid-click.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import WebSocket from 'ws';

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p));
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const proc = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--mute-audio',
  `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + os.tmpdir() + '/buckshot-rapid',
  '--window-size=1280,820', 'http://localhost:3000/'
], { stdio: 'ignore' });

let ws, id = 0;
const pending = new Map();
const errors = [];

async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString());
          if (m.id && pending.has(m.id)) {
            const p = pending.get(m.id); pending.delete(m.id);
            m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
          } else if (m.method === 'Runtime.exceptionThrown') {
            errors.push('EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
          } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
            errors.push('CONSOLE ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
          }
        });
        return;
      }
    } catch {}
    await sleep(200);
  }
  throw new Error('无法连接 CDP');
}
function send(method, params = {}) {
  const mid = ++id;
  return new Promise((res, rej) => { pending.set(mid, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
}
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error('EVAL ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

async function idle(timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = await ev(`(() => { const S = window.__dl.S, st = S.pve;
      if (!st) return { over: true };
      return { idle: !S.lock && !S.busy && !S.pick, phase: st.phase }; })()`);
    if (s.phase === 'over') return 'over';
    if (s.idle) return 'idle';
    await sleep(120);
  }
  return 'timeout';
}

async function main() {
  await connect();
  await send('Page.enable');
  await send('Runtime.enable');
  await sleep(900);
  await ev(`window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('ERR ' + e.message));
    window.addEventListener('unhandledrejection', e => window.__errs.push('REJ ' + (e.reason && e.reason.message || e.reason)));
    window.__nWs = 0;
    const OrigWS = window.WebSocket;
    window.WebSocket = function (...a) { window.__nWs++; return new OrigWS(...a); };
    window.WebSocket.prototype = OrigWS.prototype;
    'ok'`);

  /* ───── 1. 菜单里连点「开始游戏」 ───── */
  await ev(`(() => { const b = document.querySelector('[data-act="pve"]');
    for (let i = 0; i < 6; i++) b.click(); return 1; })()`);
  await sleep(500);
  const s1 = await ev(`(() => { const S = window.__dl.S;
    return { coins: document.querySelectorAll('#coinOverlay.open').length, phase: S.pve.phase,
      log: S.pve.log.length, round: S.pve.round }; })()`);
  check('连点 6 次开始：只有一局、一个硬币弹层', s1.coins === 1 && s1.phase === 'coin' && s1.round === 1, JSON.stringify(s1));

  /* ───── 2. 硬币连点 ───── */
  await ev(`(() => { const bs = document.querySelectorAll('#coinPick [data-side]');
    for (let i = 0; i < 10; i++) bs[i % bs.length].click(); return 1; })()`);
  await sleep(300);
  const s2 = await ev(`(() => { const st = window.__dl.S.pve;
    return { phase: st.phase, coin: st.coin, log: st.log.filter(l => l.kind === 'coin').length }; })()`);
  check('连点硬币 10 次：只抛一次', s2.phase === 'playing' && s2.log === 1, JSON.stringify(s2));

  /* ───── 3. 连点开枪，等到空闲 ───── */
  await sleep(2600);
  await idle();
  await ev(`(() => { const S = window.__dl.S; S.aiToken++; S.busy = false;
    S.pve.turnIdx = S.pve.players.findIndex(p => p.id === 'me');
    S.pve.players[0].hp = 4; S.pve.players[1].hp = 4; window.__dl.refreshControls(); return 1; })()`);
  await sleep(150);
  const s3a = await ev(`(() => { const S = window.__dl.S; const n = S.pve.shells.length;
    const b = document.querySelector('#actions .act');
    for (let i = 0; i < 12; i++) b.click();
    return { n, after: S.pve.shells.length }; })()`);
  await sleep(1300);   // 只等自己的那一枪落地，别把 AI 的回合算进来
  const mine = await ev(`window.__dl.S.pve.shells.length`);
  const st3 = await idle();
  const s3 = await ev(`(() => { const S = window.__dl.S, st = S.pve;
    return { shells: st.shells.length, phase: st.phase, lock: S.lock, busy: S.busy,
      btn: !!document.querySelector('#actions .act, #actions .act-wait') }; })()`);
  check('连点 12 次开枪：只开一枪', s3a.n - mine === 1, `我的枪 ${s3a.n}→${mine}，AI 之后又打了一发 → ${s3.shells}`);
  check('连点开枪后：输入恢复（不卡死）', st3 !== 'timeout', `idle=${st3}`);

  /* ───── 4. 长时间乱点（15 秒，随机点所有可点的） ───── */
  await ev(`(() => { const S = window.__dl.S; S.aiToken++; S.busy = false; S.lock = false;
    S.pve.turnIdx = S.pve.players.findIndex(p => p.id === 'me');
    S.pve.players.forEach(p => { p.hp = p.maxHp; }); window.__dl.refreshControls(); return 1; })()`);
  const clicks = await ev(`
    (async () => {
      const t0 = Date.now(); let n = 0;
      while (Date.now() - t0 < 15000) {
        const els = [...document.querySelectorAll('#hand .cardo:not([disabled]), #actions .act:not([disabled]), #targetList .target-item, #targetCancel')];
        if (els.length) { els[(Math.random() * els.length) | 0].click(); n++; }
        await new Promise((r) => setTimeout(r, 40));
      }
      return n;
    })()`);
  const st4 = await idle(25000);
  const s4 = await ev(`(() => { const S = window.__dl.S, st = S.pve;
    return { phase: st.phase, lock: S.lock, busy: S.busy, pick: S.pick, alive: st.players[0].alive,
      cards: document.querySelectorAll('#hand .cardo').length, hand: st.players[0].hand.length,
      dup: st.log.length - new Set(st.log.map(l => l.i)).size,
      overlays: document.querySelectorAll('#targetOverlay.open').length,
      errs: window.__errs.slice() }; })()`);
  check('乱点 15 秒（' + clicks + ' 次）：最终回到可操作状态', st4 !== 'timeout' || s4.phase === 'over',
    `idle=${st4} phase=${s4.phase} lock=${s4.lock} busy=${s4.busy} pick=${s4.pick}`);
  check('乱点后：手牌 UI 与数据一致', !s4.alive || s4.cards === s4.hand, `alive=${s4.alive} ui=${s4.cards} data=${s4.hand}`);
  check('乱点后：选择弹层没残留在打开状态', s4.overlays === 0, `open=${s4.overlays}`);
  check('乱点后：日志无重复', s4.dup === 0, `dup=${s4.dup}`);

  /* ───── 5. 联机：连点出手只发一条 act ───── */
  await ev(`(() => {
    window.__sent = [];
    window.__dl.S.ws = { readyState: 1, send(d) { window.__sent.push(JSON.parse(d)); } };
    window.__dl.S.mode = 'mp';
    window.__dl.S.pve = null;
    window.__dl.S.view = window.__dl.viewFor(
      window.__dl.createMatch({ mode: 'mp', players: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }), 'a');
    window.__dl.S.lock = false; window.__dl.S.pick = false; window.__dl.S.mpSent = null;
    return 1; })()`);
  await sleep(150);
  await ev(`(() => { const S = window.__dl.S;
    for (let i = 0; i < 15; i++) window.__dl.mpShoot('b'); return 1; })()`);
  await sleep(200);
  const s5 = await ev(`({ acts: window.__sent.filter(m => m.t === 'act').length, lock: window.__dl.S.lock })`);
  check('联机连点 15 次开枪：只发 1 条 act', s5.acts === 1, JSON.stringify(s5));

  // 服务器回视图后解锁，能继续操作
  await ev(`(() => { window.__dl.S.view = window.__dl.viewFor(
      window.__dl.createMatch({ mode: 'mp', players: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }), 'a');
    const v = window.__dl.S.view; window.__dl.S.mpSent = Date.now();
    window.dispatchEvent(new Event('x'));
    return 1; })()`);
  await ev(`(() => { const S = window.__dl.S; S.mpSent = Date.now(); S.lock = true;
    window.__dl.mpUnlock(); return { lock: S.lock }; })()`);
  const s5b = await ev(`({ lock: window.__dl.S.lock })`);
  check('联机：视图到达后输入恢复', s5b.lock === false, JSON.stringify(s5b));

  /* ───── 5c. 联机四人局：选目标弹层连着点 ───── */
  await ev(`(() => {
    window.__sent = [];
    const S = window.__dl.S;
    S.mode = 'mp';
    // 真实退出路径会作废 AI 令牌，这里也一样，别留下在途的 AI 循环
    S.aiToken++;
    S.pve = null;
    S.busy = false; S.lock = false; S.pick = false; S.mpSent = null;
    S.ws = { readyState: 1, send(d) { window.__sent.push(JSON.parse(d)); } };
    const st = window.__dl.createMatch({ mode: 'mp', players: [
      { id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }, { id: 'd', name: 'D' }] });
    S.view = window.__dl.viewFor(st, 'a');
    window.__dl.render();
    return 1; })()`);
  await sleep(150);
  // 主动把回合交给自己
  await ev(`(() => { const S = window.__dl.S; const v = S.view;
    v.turnId = v.you; v.canAct = true; window.__dl.render(); return 1; })()`);
  await ev(`(() => { const b = document.querySelector('#actions .act.danger');
    for (let i = 0; i < 6; i++) if (b) b.click(); return 1; })()`);
  await sleep(250);
  const s5c = await ev(`({ open: document.querySelector('#targetOverlay').classList.contains('open'),
    items: document.querySelectorAll('#targetList .target-item').length })`);
  await ev(`(() => { const b = document.querySelector('#targetList .target-item');
    for (let i = 0; i < 6; i++) if (b) b.click(); return 1; })()`);
  await sleep(200);
  const s5d = await ev(`({ acts: window.__sent.filter(m => m.t === 'act'),
    open: document.querySelector('#targetOverlay').classList.contains('open') })`);
  check('四人局点「朝别人开枪」：弹出 3 个目标', s5c.open && s5c.items === 3, JSON.stringify(s5c));
  check('四人局连点目标：只发 1 条带正确 targetId 的 act',
    s5d.acts.length === 1 && s5d.acts[0].action.targetId === 'b' && !s5d.open, JSON.stringify(s5d));

  /* ───── 6. 联机：连点创建房间只开一条连接 ───── */
  await ev(`(() => { const S = window.__dl.S; S.ws = null; S.mode = 'mp'; return 1; })()`);
  await ev(`document.querySelector('#btnCreate') && document.querySelector('#btnCreate').click();
    document.querySelector('#btnCreate') && document.querySelector('#btnCreate').click();
    document.querySelector('#btnCreate') && document.querySelector('#btnCreate').click(); 'x'`);
  await sleep(900);
  const s6 = await ev(`({ ws: window.__nWs, state: window.__dl.S.ws ? window.__dl.S.ws.readyState : -1 })`);
  check('连点 3 次创建房间：只连一条 WebSocket', s6.ws === 1, JSON.stringify(s6));

  /* ───── 7. 动画中途退出 → 立刻重开 → 立刻乱点 ───── */
  await ev(`(() => { const S = window.__dl.S; S.ws && S.ws.close && S.mode === 'mp' && null; return 1; })()`);
  await ev(`window.__dl.showScreen('menu'); window.__dl.S.mode = 'pve'; window.__dl.startPve(); 'x'`);
  await sleep(200);
  await ev(`document.querySelector('#coinPick [data-side]').click()`);
  await sleep(2400);
  await ev(`(() => { const S = window.__dl.S; S.aiToken++; S.busy = false; S.lock = false;
    S.pve.turnIdx = S.pve.players.findIndex(p => p.id === 'me'); window.__dl.refreshControls(); return 1; })()`);
  await sleep(100);
  await ev(`document.querySelector('#actions .act').click()`);
  await sleep(80);
  await ev(`document.querySelector('#btnQuit').click()`);
  await ev(`window.__dl.startPve(); 'x'`);
  await sleep(150);
  await ev(`document.querySelector('#coinPick [data-side]').click()`);
  await sleep(2400);
  const s7 = await ev(`(() => { const S = window.__dl.S;
    return { phase: S.pve.phase, coins: document.querySelectorAll('#coinOverlay.open').length,
      lock: S.lock, busy: S.busy, act: !!S.act }; })()`);
  check('动画中退出再开：状态干净、无残留动作', s7.coins === 0 && !s7.lock && !s7.act, JSON.stringify(s7));

  const pageErrs = await ev(`window.__errs.slice()`);
  check('全程无 JS 异常', pageErrs.length === 0 && errors.length === 0, JSON.stringify(pageErrs.concat(errors)).slice(0, 300));

  console.log('\n页面异常:', pageErrs.length ? pageErrs.join('\n') : '（无）');
  console.log('控制台异常:', errors.length ? errors.join('\n') : '（无）');
  const bad = results.filter((r) => !r.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${bad.length} 项`);
  bad.forEach((b) => console.log(' - ' + b.name + ' :: ' + b.detail));
  ws.close(); proc.kill();
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => { console.error('脚本出错', e); try { ws.close(); } catch {} proc.kill(); process.exit(2); });
