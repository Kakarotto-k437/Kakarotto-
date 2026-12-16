// 结算弹层竞态压测：两台真实浏览器同房，双方疯狂连点直到一方死亡，
// 检查两边是否都在合理时间内弹出「对决结束」面板（再来一局 / 回主菜单）。
// 用法：npm start 后 node tests/end-race.mjs [局数]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import WebSocket from 'ws';

const ROUNDS = Number(process.argv[2] || 3);
// 默认打本机；BASE=https://xxx/?sharecode=yyy 可直接压线上实例
const BASE = process.env.BASE || 'http://localhost:3000/';
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p));
if (!EDGE) { console.log('跳过：没找到 Edge'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(port, dir, name) {
    this.port = port; this.name = name; this.id = 0; this.pending = new Map(); this.errors = [];
    this.proc = spawn(EDGE, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--mute-audio',
      `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`,
      '--window-size=1200,800', BASE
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
          await this.send('Runtime.enable'); await this.send('Page.enable');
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
const check = (n, ok, d) => { results.push({ n, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  → ' + d : ''}`); };

const TMP = os.tmpdir() + '/buckshot-endrace';

// 页面内：狂点所有可用按钮（开枪 / 道具 / 结算按钮），并把异常收集起来
const SPAM = `(() => {
  const s = window.__dl.S;
  const v = s.view;
  // 选择弹层开着：随便点一个（真实玩家也会点），否则 await 会一直挂着
  const tp = document.querySelector('#targetOverlay');
  if (tp && tp.classList.contains('open')) {
    const it = document.querySelector('#targetList .target-item') || document.querySelector('#targetCancel');
    if (it) it.click();
  }
  if (!v) return { phase: null };
  window.__i = (window.__i || 0) + 1;
  if (v.phase === 'playing') {
    const danger = document.querySelector('#actions .act.danger:not([disabled])');
    const self = document.querySelector('#actions .act:not(.danger):not([disabled])');
    // 大多数时候开枪保证能推进；偶尔乱点手牌制造并发
    if (window.__i % 4 === 0) {
      for (const c of document.querySelectorAll('#hand .cardo:not([disabled])')) c.click();
    } else if (danger) danger.click();
    else if (self) self.click();

    // 模拟"手速快到前端锁跟不上"：不看 canAct，直接高频发包（服务端会按回合规则拒绝非法请求）。
    // 服务端没有动画延迟，所以整局可能几百毫秒内打完 —— 结算视图必然砸在动画中间。
    if (s.ws && s.ws.readyState === 1) {
      const foe = v.seats.find((x) => x.id !== v.you && x.alive);
      const me = v.seats.find((x) => x.id === v.you);
      if (foe && me && me.alive) {
        s.ws.send(JSON.stringify({ t: 'act', action: { kind: 'shoot', targetId: foe.id } }));
      }
    }
  }
  if (v.phase === 'over') {
    // 真实玩家只有看到面板才点得到按钮；这里不抢点，纯观察
  }
  return { phase: v.phase, turn: v.turnId, you: v.you, canAct: v.canAct, hp: v.seats.map(x=>x.hp), log: (v.log||[]).length, lock: s.lock, mpSent: s.mpSent, pick: s.pick, toast: (document.querySelector('#toast').textContent||'').slice(0,24) };
})()`;

const STATE = `(() => {
  const s = window.__dl.S, v = s.view, ov = document.querySelector('#endOverlay');
  return {
    phase: v ? v.phase : null,
    open: ov.classList.contains('open'),
    title: (document.querySelector('#endTitle') || {}).textContent || '',
    lock: !!s.lock, remoteBusy: !!s.remoteBusy, mpSent: s.mpSent || null,
    busy: !!s.busy, screen: s.screen
  };
})()`;

async function main() {
  const A = new Page(9341, TMP + 'A', 'A');
  const B = new Page(9342, TMP + 'B', 'B');
  await A.connect(); await B.connect();
  // 公网实例首屏可能慢，等到 app 真正挂好再动手
  for (const p of [A, B]) {
    let ok = false;
    for (let i = 0; i < 100; i++) {
      try { if (await p.ev('!!window.__dl')) { ok = true; break; } } catch {}
      await sleep(200);
    }
    if (!ok) throw new Error('页面没加载出来 ' + p.name);
  }
  await sleep(500);

  for (const p of [A, B]) {
    await p.ev(`window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('ERR ' + e.message));
      window.addEventListener('unhandledrejection', e => window.__errs.push('REJ ' + (e.reason && e.reason.message || e.reason))); 'ok'`);
    await p.ev(`document.querySelector('#btnPace').click(); 'fast'`);   // 快进演出，压力更大
  }

  await A.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await A.ev(`document.querySelector('#playerName').value='甲'; document.querySelector('#btnCreate').click(); 'x'`);
  await sleep(900);
  let code = '';
  for (let i = 0; i < 60; i++) {
    code = await A.ev(`document.querySelector('#roomCode').textContent.trim()`);
    if (/^[A-Z0-9]{4}$/.test(code)) break;
    await sleep(300);
  }
  if (!/^[A-Z0-9]{4}$/.test(code)) throw new Error('建房失败，没拿到房间号：' + JSON.stringify(code));
  await B.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await B.ev(`document.querySelector('#playerName').value='乙';
    document.querySelector('#joinCode').value='${code}';
    document.querySelector('#btnJoin').click(); 'x'`);
  for (let i = 0; i < 60; i++) {
    const n = await A.ev(`(window.__dl.S.room || {}).players ? window.__dl.S.room.players.length : 0`);
    if (n === 2) break;
    await sleep(300);
  }
  await sleep(400);

  for (let g = 1; g <= ROUNDS; g++) {
    // 开局（房主连点 3 次）
    await A.ev(`(() => { const b=document.querySelector('#btnStart'); if(!b.hidden) for(let i=0;i<3;i++) b.click(); else document.querySelector('#btnAgain').click(); return 1; })()`);
    await sleep(1400);
    const st = await A.ev(STATE);
    if (!st.phase) { check(`第 ${g} 局能进桌`, false, JSON.stringify(st)); break; }

    // 双方疯狂连点，直到 phase=over
    let overAt = null;
    for (let t = 0; t < 600; t++) {
      const r = await Promise.all([A.ev(SPAM), B.ev(SPAM)]);
      if (r[0].phase === 'over' || r[1].phase === 'over') { overAt = Date.now(); break; }
      await sleep(32);
    }
    if (!overAt) { check(`第 ${g} 局分出胜负`, false, '60 秒内没能打完'); break; }

    // 死亡瞬间起算，5 秒内两边都必须弹出结算面板
    let okA = false, okB = false, tA = null, tB = null;
    for (let t = 0; t < 50; t++) {
      const [a, b] = await Promise.all([A.ev(STATE), B.ev(STATE)]);
      if (!okA && a.open) { okA = true; tA = ((Date.now() - overAt) / 1000).toFixed(2); }
      if (!okB && b.open) { okB = true; tB = ((Date.now() - overAt) / 1000).toFixed(2); }
      if (okA && okB) break;
      await sleep(100);
    }
    const finalA = await A.ev(STATE), finalB = await B.ev(STATE);
    check(`第 ${g} 局 A 弹出结算`, okA, okA ? `${tA}s，标题「${finalA.title}」` : JSON.stringify(finalA));
    check(`第 ${g} 局 B 弹出结算`, okB, okB ? `${tB}s，标题「${finalB.title}」` : JSON.stringify(finalB));

    // 回大厅准备下一局
    await Promise.all([A.ev(`try{document.querySelector('#btnAgain').click()}catch(e){} 'x'`),
                       B.ev(`try{document.querySelector('#btnAgain').click()}catch(e){} 'x'`)]);
    await sleep(1200);
  }

  const errs = [...A.errors, ...B.errors, ...(await A.ev('window.__errs')), ...(await B.ev('window.__errs'))];
  check('全程无 JS 异常', errs.length === 0, errs.slice(0, 4).join(' | '));

  const bad = results.filter((r) => !r.ok);
  console.log(`\n通过 ${results.length - bad.length} / ${results.length}`);
  A.kill(); B.kill();
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => { console.error('测试崩了', e); process.exit(1); });
