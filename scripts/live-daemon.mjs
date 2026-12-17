/**
 * 常驻招聘监听守护进程 —— 把「每小时 20 分钟监听 + 40 分钟空档」改成接近实时轮询。
 *
 * 设计：
 *   - 本进程长期运行，每 REPLY_POLL_MS（默认 10 分钟）跑一轮单轮自动回复；
 *     单轮 auto-reply 读未读→回复→官方换微信→结束，不再等满 20 分钟，故空档从 40 分钟压到 10 分钟。
 *   - 每 GREET_EVERY_N（默认 6 轮≈1 小时）跑一次打招呼（daily-pipeline --greet-only），
 *     额度/付费弹层/轮转逻辑全复用原流水线，本进程不重复实现。
 *   - 每轮导出 Excel（无新增也便宜），微信号即时落表。
 *   - 进程级 PID 锁：防止被重复拉起多个实例；看门狗据此判断在不在。
 *
 * 外部调度：WorkBuddy 每小时看门狗只负责「进程不在才拉起」+ 处理 ai-pending（AI 兜底需 AI 参与）。
 *
 * 用法：
 *   node scripts/live-daemon.mjs              # 前台常驻（调试用；Ctrl+C 优雅退出）
 *   node scripts/live-daemon.mjs --start      # 后台脱离启动（detached+unref，看门狗用）
 *   node scripts/live-daemon.mjs --status     # 只读：打印进程是否在跑
 *   node scripts/live-daemon.mjs --stop       # 停止常驻进程
 *
 * 可调环境变量：
 *   LIVE_REPLY_POLL_MS   回复轮询间隔（默认 600000=10 分钟）
 *   LIVE_GREET_EVERY_N   每 N 轮回复打招呼一次（默认 6 ≈ 1 小时）
 *   BOSS_BRING_TO_FRONT  发消息时切前台开关，常驻模式强制为 1（后台页合成输入会卡死）
 */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = 53470;
const PID_FILE = path.join(ROOT, 'state', 'live-daemon.pid');
const LOG = path.join(ROOT, 'state', 'live-daemon.log');
const POLL_MS = Number(process.env.LIVE_REPLY_POLL_MS ?? 10 * 60_000);
const GREET_EVERY_N = Number(process.env.LIVE_GREET_EVERY_N ?? 6);
const argv = process.argv.slice(2);

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, line, 'utf8');
  console.log(line.trim());
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}

function readPid() {
  try {
    const p = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch { return null; }
}

async function cdpOk() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

async function onLoginPage() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
    const pages = await r.json();
    return pages.some((p) => (p.url ?? '').includes('/web/user/') || (p.url ?? '').includes('header-login'));
  } catch { return false; }
}

function runSync(script, args = [], env = {}) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 900_000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function keyLines(out, re) {
  return out.split(/\r?\n/).filter((l) => re.test(l)).slice(-6).join(' | ').slice(0, 500);
}

// ---------- 控制命令 ----------
if (argv.includes('--status')) {
  const pid = readPid();
  console.log(pid && pidAlive(pid) ? `RUNNING pid=${pid}` : 'STOPPED');
  process.exit(0);
}
if (argv.includes('--stop')) {
  const pid = readPid();
  if (!pid || !pidAlive(pid)) { console.log('常驻进程未在运行。'); try { fs.unlinkSync(PID_FILE); } catch {} process.exit(0); }
  try { process.kill(pid, 'SIGTERM'); console.log(`已发送停止信号 pid=${pid}`); }
  catch (e) { console.log(`停止失败：${e.message}`); }
  process.exit(0);
}
if (argv.includes('--start')) {
  const pid = readPid();
  if (pid && pidAlive(pid)) { console.log(`常驻进程已在运行 pid=${pid}，不重复拉起。`); process.exit(0); }
  // detached + unref：脱离父进程，WorkBuddy 会话结束后继续存活
  const child = spawn(process.execPath, [path.join(HERE, 'live-daemon.mjs')], {
    cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, BOSS_BRING_TO_FRONT: '1' },
  });
  child.unref();
  log(`[start] 已后台拉起常驻进程 pid=${child.pid}`);
  process.exit(0);
}

// ---------- 常驻主循环 ----------
const existing = readPid();
if (existing && pidAlive(existing)) {
  console.log(`已有常驻实例 pid=${existing}，本进程退出。`);
  process.exit(0);
}
fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
fs.writeFileSync(PID_FILE, String(process.pid));
let stopping = false;
function cleanup() {
  if (stopping) return;
  stopping = true;
  try { fs.unlinkSync(PID_FILE); } catch {}
  log('常驻进程已停止，PID 锁已清理。');
}
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('exit', () => { try { fs.unlinkSync(PID_FILE); } catch {} });

log(`=== 常驻监听启动 pid=${process.pid}｜回复间隔 ${POLL_MS / 60000} 分钟｜每 ${GREET_EVERY_N} 轮打招呼 ===`);
let round = 0;
let consecutiveDown = 0;
while (!stopping) {
  round += 1;
  try {
    // 1. 保活
    if (!(await cdpOk())) {
      log('CDP 不通，尝试 keepalive 拉起…');
      const k = runSync('keepalive.mjs', [], {});
      log(`keepalive: ${keyLines(k.out, /已就绪|已启动|已断开|失败|❌/) || k.out.slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, 3000));
      if (!(await cdpOk())) {
        consecutiveDown += 1;
        log(`❌ CDP 仍不通（连续 ${consecutiveDown} 次），本轮跳过。`);
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }
    }
    consecutiveDown = 0;
    // 2. 登录态
    if (await onLoginPage()) {
      log('⚠️ 页面停在登录页，登录态失效，本轮跳过（需人工扫码 boss login）。');
      await new Promise((r) => setTimeout(r, POLL_MS));
      continue;
    }
    // 3. 打招呼（低频，复用原流水线，带 bringToFront）
    if ((round - 1) % GREET_EVERY_N === 0) {
      log(`--- 第 ${round} 轮：打招呼专项（--greet-only）---`);
      const g = runSync('daily-pipeline.mjs', ['--greet-only'], { BOSS_BRING_TO_FRONT: '1' });
      log(`打招呼：${keyLines(g.out, /打招呼总计|付费弹层|切岗校验|✅ Excel|停止原因/) || g.out.slice(0, 160)}`);
    }
    // 4. 单轮自动回复（带 bringToFront，后台页合成输入才不卡）
    log(`--- 第 ${round} 轮：单轮自动回复 ---`);
    const r = runSync('auto-reply.mjs', ['--send'], { BOSS_BRING_TO_FRONT: '1' });
    log(`回复：${keyLines(r.out, /完成：|没有未读|✅|⏭️|⚠️|熔断/) || r.out.slice(0, 160)}`);
    if (r.err) log(`stderr: ${r.err.slice(0, 200)}`);
    // 每轮都把新抓到的微信号落表（本地 xlsx 写入，不碰 CDP，很便宜）。
    // greet-only 轮已经导过一次，这里再导一次无副作用，保证「回复轮」拿到的号也能即时进表。
    const x = runSync('contacts.mjs', []);
    log(`Excel：${keyLines(x.out, /已导出|sheets:/) || x.out.slice(0, 120)}`);
  } catch (e) {
    log(`❌ 本轮异常：${e.message.slice(0, 200)}`);
  }
  log(`--- 第 ${round} 轮结束，${POLL_MS / 60000} 分钟后继续 ---`);
  await new Promise((r) => setTimeout(r, POLL_MS));
}

// 日志裁剪（保留最近 400 行）
try {
  const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length > 400) fs.writeFileSync(LOG, lines.slice(-400).join('\n') + '\n', 'utf8');
} catch { /* ignore */ }
