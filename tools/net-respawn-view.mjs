#!/usr/bin/env node
/**
 * 浏览器回归：远端玩家**复活时不能出现"从死亡点滑到出生点"的画面**。
 *
 * 背景（踩过的坑）：服务端 `respawn` 一到，接收端就把远端玩家瞬移到出生点并清空插值缓冲；
 * 但**死者自己的客户端此时还没收到这条消息**（差一个单程延迟），它仍在用"死亡点"上报
 * `pos`。这些在途样本随后到达，会把刚清空的缓冲重新灌成死亡点 —— 观察者先看到火柴人
 * 被拉回死亡点，再"嗖"地滑到出生点。修法见 `OnlineMatch` 的"复活守卫"（respawnGuard）。
 *
 * 判定方法：在 A 端逐帧记录远端玩家（B）的渲染坐标，B 被打死后等它复活：
 *   - 复活之后不应出现落在「死亡点 → 出生点」走廊中间的位置（那就是滑行）；
 *   - 复活当帧就应该出现在出生点附近。
 * 两个检查在修复前都会稳定失败（配合 lag 代理更明显）。
 *
 * 前置：
 *   npm run build
 *   cd server && go build -o /tmp/stickman-server . \
 *     && /tmp/stickman-server --config config/plugin_config.test.json \
 *        --integration config/integration.dev.json --dev --mode ffa --lives 1
 *   # 想复现真实公网观感（强延时）时，再套一层延迟代理并访问代理端口：
 *   node tools/lag-proxy.mjs 8098 8092 150
 *   node tools/net-respawn-view.mjs http://127.0.0.1:8098/
 *
 * 用法：node tools/net-respawn-view.mjs [baseURL]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] ?? process.env.NET_E2E_BASE ?? 'http://127.0.0.1:8095/';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(name, cond, extra = '') {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    failures++;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

/** 极简 CDP 客户端（与 tools/net-e2e.mjs 同款，脚本间不共享依赖） */
class Cdp {
  constructor(port) {
    this.port = port;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
  }

  async connect() {
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page?.webSocketDebuggerUrl) {
          this.ws = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((resolve, reject) => {
            this.ws.addEventListener('open', resolve, { once: true });
            this.ws.addEventListener('error', reject, { once: true });
          });
          this.ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.id && this.pending.has(msg.id)) {
              const { resolve, reject } = this.pending.get(msg.id);
              this.pending.delete(msg.id);
              if (msg.error) reject(new Error(JSON.stringify(msg.error)));
              else resolve(msg.result);
              return;
            }
            if (msg.method === 'Runtime.exceptionThrown') {
              this.exceptions.push(msg.params?.exceptionDetails?.exception?.description ?? 'unknown');
            }
          });
          await this.send('Runtime.enable');
          return this;
        }
      } catch {
        /* retry */
      }
      await sleep(250);
    }
    throw new Error(`CDP ${this.port} 连接失败`);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, 20000);
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval 失败');
    return r.result?.value;
  }

  async waitFor(expr, timeout = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        if (await this.eval(expr)) return true;
      } catch {
        /* ignore */
      }
      await sleep(100);
    }
    throw new Error(`等待超时: ${expr}`);
  }
}

async function freePort(start) {
  let port = start;
  for (let i = 0; i < 40; i++, port++) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(400) });
    } catch {
      return port;
    }
  }
  return port;
}

const launched = [];

async function launch(nick, port) {
  const profile = mkdtempSync(join(tmpdir(), `stickman-rsp-${nick}-`));
  const url = `${BASE}?dev=1&nick=${encodeURIComponent(nick)}`;
  const proc = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--window-size=1280,720',
    // 无头多开时窗口可能被判定为"后台"，rAF 被节流到 1fps
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    url,
  ], { stdio: 'ignore' });
  const cdp = await new Cdp(port).connect();
  await cdp.waitFor('!!window.__game && !!window.__room');
  const entry = { nick, proc, cdp, profile };
  launched.push(entry);
  return entry;
}

async function cleanup() {
  for (const c of launched) {
    try { c.proc.kill('SIGKILL'); } catch { /* ignore */ }
    try { rmSync(c.profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 加载 → 按 W → 入局（与玩家真实操作一致） */
async function enterMatch(client) {
  await client.cdp.waitFor(`window.__game.scene.isActive('GameScene')`, 30000);
  await client.cdp.waitFor(`window.__startGate.phase === 'ready'`, 30000);
  await client.cdp.eval(`(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', keyCode: 87, which: 87, bubbles: true }));
    return true;
  })()`);
  await client.cdp.waitFor(
    `(() => {
      const s = window.__game.scene.getScene('GameScene');
      return window.__startGate.phase === 'playing' && s && s.online && s.online.localNetId >= 0 && !!s.online.localPlayer;
    })()`,
    30000,
  );
}

async function main() {
  console.log(`复活画面回归（不滑行）→ ${BASE}\n`);
  const tag = Math.random().toString(36).slice(2, 6);

  const portA = await freePort(9510);
  const a = await launch(`rspA_${tag}`, portA);
  await enterMatch(a);
  const b = await launch(`rspB_${tag}`, portA + 1);
  await enterMatch(b);
  await a.cdp.waitFor(`window.__game.scene.getScene('GameScene').players.length === 2`, 15000);
  await sleep(1500); // 等位置插值缓冲稳定

  // A 端：逐帧记录远端玩家（B）的渲染位置 + 复活事件
  const setup = await a.cdp.eval(`(() => {
    const s = window.__game.scene.getScene('GameScene');
    const other = s.players.map((p) => s.online.netIdOf(p)).find((id) => id >= 0 && id !== s.online.localNetId);
    window.__rec = [];
    window.__respawns = [];
    s.events.on('postupdate', () => {
      const p = s.online.playerOf(other);
      if (!p) return;
      window.__rec.push({ t: Math.round(performance.now()), x: Math.round(p.container.x), y: Math.round(p.container.y) });
    });
    s.events.on('player-respawn', (p) => {
      if (s.online.netIdOf(p) !== other) return;
      window.__respawns.push({ t: Math.round(performance.now()), x: Math.round(p.container.x), y: Math.round(p.container.y) });
    });
    return { other, rtt: s.online.diag().rtt };
  })()`);
  console.log(`  观察目标：B 的座位 ${setup.other}，rtt ${setup.rtt}ms`);

  // 让 B 先走开再死：否则"死亡点 ≈ 出生点"，滑行画面无从判定
  await b.cdp.eval(`(() => {
    const s = window.__game.scene.getScene('GameScene');
    const orig = s.inputManager.readP1.bind(s.inputManager);
    window.__origRead = orig;
    s.inputManager.readP1 = () => { const c = orig(); c.moveX = 1; return c; };
    return true;
  })()`);
  await sleep(1100);
  await b.cdp.eval(`(() => {
    const s = window.__game.scene.getScene('GameScene');
    if (window.__origRead) s.inputManager.readP1 = window.__origRead;
    return true;
  })()`);
  await sleep(300);

  // A 打死 B（协议层伤害，效果与真实子弹一致）
  const killed = await a.cdp.eval(`(() => {
    const s = window.__game.scene.getScene('GameScene');
    const other = s.players.map((p) => s.online.netIdOf(p)).find((id) => id >= 0 && id !== s.online.localNetId);
    s.online.send({ t: 'dmg', target: other, src: s.online.localNetId, amount: 400, kind: 'bullet', crit: false, attack: 70001, ignoreInvuln: true, weapon: 'ak47' });
    return { other };
  })()`);
  check('从 A 端上报致命伤害', !!killed && killed.other >= 0, JSON.stringify(killed));

  // 先确认 B 真的死了（有延迟时 dmg 往返需要时间），再等 3 秒复活
  await b.cdp.waitFor(
    `(() => { const s = window.__game.scene.getScene('GameScene'); const p = s.online.localPlayer; return p && p.health.isDead; })()`,
    10000,
  );
  await b.cdp.waitFor(
    `(() => { const s = window.__game.scene.getScene('GameScene'); const p = s.online.localPlayer; return p && !p.health.isDead; })()`,
    15000,
  );
  await sleep(1200);

  const data = await a.cdp.eval('({ rec: window.__rec, respawns: window.__respawns })');
  const diag = await a.cdp.eval(`window.__game.scene.getScene('GameScene').online.diag()`);
  console.log(`  复活守卫丢弃的"死亡点在途样本"：${diag?.respawnDrops ?? 0} 条`);

  const respawn = data.respawns[data.respawns.length - 1];
  if (!respawn) {
    check('A 端收到 B 的复活事件', false);
    return;
  }
  const spawn = { x: respawn.x, y: respawn.y };
  const before = data.rec.filter((r) => r.t < respawn.t);
  const death = before[before.length - 1];
  const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
  const span = dist(death, spawn);
  console.log(`  死亡点=(${death.x},${death.y}) 出生点=(${spawn.x},${spawn.y}) 间距=${Math.round(span)}px`);

  const after = data.rec.filter((r) => r.t >= respawn.t);

  // ① 复活之后不该再出现在死亡点上（出现 = 插值缓冲被在途的旧位置灌回去了）
  const snapBack = after.filter((r) => dist(r, death) < 60);

  // ② "滑行"判据：位置落在「死亡点 → 出生点」走廊的**中间段**。
  //    两端各留 80px 死区，避免把"复活后在出生点附近起身/走动"误判成滑行。
  const dirX = (spawn.x - death.x) / (span || 1);
  const dirY = (spawn.y - death.y) / (span || 1);
  const sliding = after.filter((r) => {
    const relX = r.x - death.x;
    const relY = r.y - death.y;
    const along = (relX * dirX + relY * dirY) / (span || 1);
    const perp = Math.abs(relX * -dirY + relY * dirX);
    return perp < 50 && along > 0.05 && along < 0.95 && dist(r, spawn) > 80 && dist(r, death) > 80;
  });
  const slidMs = sliding.length ? sliding[sliding.length - 1].t - sliding[0].t : 0;
  console.log(`  复活后前 20 帧 [相对时间, x, y] = ${JSON.stringify(after.slice(0, 20).map((r) => [r.t - respawn.t, r.x, r.y]))}`);

  if (span < 200) {
    // 死亡点离出生点太近时，"滑行"与"正常移动"不可区分，本项不判定
    console.log('  ℹ️ 死亡点与出生点过近，跳过"滑行"判定');
  } else {
    check(
      '复活后不会再被拉回死亡点',
      snapBack.length === 0,
      `帧数=${snapBack.length} 示例=${JSON.stringify(snapBack.slice(0, 6))}`,
    );
    check(
      '复活后没有"从死亡点滑到出生点"的中间帧',
      sliding.length === 0,
      `中间帧=${sliding.length} 时长=${slidMs}ms 示例=${JSON.stringify(sliding.slice(0, 6))}`,
    );
  }
  // 复活当帧就该出现在出生点（允许一点落体偏差）
  check('复活当帧直接出现在出生点', after.length > 0 && dist(after[0], spawn) <= 40, JSON.stringify(after[0]));
  check('两个客户端没有运行时报错', a.cdp.exceptions.length === 0 && b.cdp.exceptions.length === 0,
    JSON.stringify([...a.cdp.exceptions, ...b.cdp.exceptions].slice(0, 3)));
}

main()
  .catch((err) => {
    failures++;
    console.error(`\n❌ 复活画面回归异常: ${err?.stack ?? err}`);
  })
  .finally(async () => {
    await cleanup();
    console.log(failures === 0 ? '\n✅ 复活画面回归全部通过' : `\n❌ 复活画面回归失败 ${failures} 项`);
    // 无头 Chrome 退出可能拖住事件循环，直接结束进程
    setTimeout(() => process.exit(failures === 0 ? 0 : 1), 300);
  });
