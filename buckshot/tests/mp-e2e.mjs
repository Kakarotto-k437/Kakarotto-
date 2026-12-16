// 联机端到端压测：两个真实浏览器各自登录同一房间，轮流在自己回合连点
// 需要：npm start（3000 端口）+ 本机 Edge。用法：node tests/mp-e2e.mjs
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

const TMP = os.tmpdir() + '/buckshot-mp';

async function main() {
  const A = new Page(9341, TMP + 'A');
  const B = new Page(9342, TMP + 'B');
  await A.connect();
  await B.connect();
  await sleep(800);

  for (const p of [A, B]) {
    await p.ev(`window.__errs = []; window.__sent = [];
      window.addEventListener('error', e => window.__errs.push('ERR ' + e.message));
      window.addEventListener('unhandledrejection', e => window.__errs.push('REJ ' + (e.reason && e.reason.message || e.reason)));
      const P = WebSocket.prototype, os = P.send;
      P.send = function (d) { try { const m = JSON.parse(d); if (m && m.t === 'act') window.__sent.push(m); } catch (e) {} return os.call(this, d); };
      'ok'`);
  }

  await A.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await A.ev(`document.querySelector('#playerName').value = '阿甲'; document.querySelector('#btnCreate').click(); 'x'`);
  await sleep(800);
  const code = await A.ev(`document.querySelector('#roomCode').textContent.trim()`);
  check('建房拿到房间号', /^[A-Z0-9]{4}$/.test(code), code);

  await B.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await B.ev(`window.__nWs = 0;
    const O = window.WebSocket;
    window.WebSocket = function (...a) { window.__nWs++; return new O(...a); };
    window.WebSocket.prototype = O.prototype;
    document.querySelector('#playerName').value = '阿乙';
    document.querySelector('#joinCode').value = ${JSON.stringify(code)};
    const b = document.querySelector('#btnJoin'); b.click(); b.click(); b.click(); 'x'`);
  await sleep(900);
  const room = await A.ev(`(() => { const r = window.__dl.S.room; return r ? r.players.map(p => p.name) : null; })()`);
  check('连点加入：房间里只多一个人', room && room.length === 2, JSON.stringify(room));

  await A.ev(`(() => { const b = document.querySelector('#btnStart'); for (let i = 0; i < 5; i++) b.click(); return 1; })()`);
  await sleep(1200);
  const started = await A.ev(`(() => { const v = window.__dl.S.view; return v ? { phase: v.phase, seats: v.seats.length } : null; })()`);
  check('连点开始：正常进桌', started && started.phase === 'playing' && started.seats === 2, JSON.stringify(started));

  const pages = [A, B];
  let bursts = 0, noop = 0, multiSend = 0, multiShell = 0, hpSeen = new Set(), finished = false;
  const who = { A: 0, B: 0 };

  for (let iter = 0; iter < 80 && bursts < 12; iter++) {
    let acted = false;
    for (const p of pages) {
      const s = await p.ev(`(() => { const S = window.__dl.S, v = S.view;
        if (!v) return null;
        return { mine: v.turnId === v.you, over: v.phase === 'over', shells: v.shells.left,
          log: (v.log || []).length, btn: !!document.querySelector('#actions .act:not([disabled])'), lock: S.lock }; })()`);
      if (!s) continue;
      if (s.over) { finished = true; iter = 999; break; }
      if (!s.mine || !s.btn || s.lock) continue;

      const sent0 = await p.ev(`window.__sent.length`);
      await p.ev(`(() => {
        const els = [...document.querySelectorAll('#actions .act:not([disabled])')];
        const b = els[Math.floor(Math.random() * els.length)];
        for (let i = 0; i < 8; i++) if (b) b.click(); return 1; })()`);
      acted = true;
      await sleep(2600);

      const a = await p.ev(`(() => { const v = window.__dl.S.view, S = window.__dl.S;
        return v ? { shells: v.shells.left, log: (v.log || []).length, hp: v.seats.map(x => x.hp),
          sent: window.__sent.length, toast: (document.querySelector('#toast')||{}).textContent } : null; })()`);
      if (a) {
        bursts++;
        if (a.sent - sent0 > 1) multiSend++;
        if (a.shells < s.shells - 1) multiShell++;
        if (a.shells === s.shells && a.log === s.log) {
          noop++;
          console.log('  空转:', p === A ? 'A' : 'B', 'sent=' + (a.sent - sent0), 'toast=' + a.toast);
        }
        a.hp.forEach((h) => hpSeen.add(h));
        if (p === A) who.A++; else who.B++;
      }
      break;
    }
    if (!acted) await sleep(300);
  }

  // 双人局可能 5 发就打完了：打完也算"推进成功"
  check('联机对局能持续推进', bursts >= 6 || (finished && bursts >= 3),
    `完成 ${bursts} 次出手 A${who.A}/B${who.B}${finished ? '（已分出胜负）' : ''}`);
  check('连点 8 次只发 1 条 act', multiSend === 0, `多发送 ${multiSend} 次`);
  check('连点 8 次只打出 1 发', multiShell === 0, `多打 ${multiShell} 次`);
  check('每次出手都真的落地', noop === 0, `空转 ${noop} 次`);
  check('双方都参与且血量有变化', who.A > 0 && who.B > 0 && hpSeen.size > 1, `血量 ${[...hpSeen].join(',')}`);

  await A.ev(`(() => { try { window.__dl.S.ws.close(); } catch (e) {} return 1; })()`);
  await sleep(400);
  const closed = await A.ev(`({ lock: window.__dl.S.lock })`);
  check('断线后输入不被锁死', closed.lock === false, JSON.stringify(closed));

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
