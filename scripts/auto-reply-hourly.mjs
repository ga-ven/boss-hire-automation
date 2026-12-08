/**
 * 定时自动回复包装脚本：由 Windows 计划任务每小时调用一次。
 *
 * 流程：
 *   1. 检测 CDP 53470，不通则先跑 keepalive 拉起（等保活计划任务也行，这里自保更稳）；
 *   2. 跑 auto-reply.mjs --send（脚本内置去重/跳过词/限速/熔断）；
 *   3. 输出写入 state/auto-reply-hourly.log（自动裁剪）。
 *
 * 与 daemon-check.mjs（保活）的分工：保活每 15 分钟只管浏览器，本脚本每小时只管回复。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = 53470;
const LOG = path.join(ROOT, 'state', 'auto-reply-hourly.log');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, line, 'utf8');
  console.log(line.trim());
}

async function cdpOk() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

// 1. 登录态保护
if (!(await cdpOk())) {
  log('CDP 不通，先尝试 keepalive 拉起…');
  const k = spawnSync(process.execPath, [path.join(HERE, 'keepalive.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 120_000,
  });
  log(`keepalive: ${(k.stdout ?? '').trim().replace(/\s+/g, ' ').slice(0, 160)}`);
  await new Promise((r) => setTimeout(r, 3000));
  if (!(await cdpOk())) {
    log('❌ CDP 仍不通，本次跳过自动回复（可能需人工扫码）。');
    process.exit(1);
  }
}

// 2. 确认页面已登录（非登录页），再跑回复
let onLoginPage = false;
try {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
  const pages = await r.json();
  onLoginPage = pages.some((p) => (p.url ?? '').includes('/web/user/') || (p.url ?? '').includes('header-login'));
} catch { /* ignore */ }
if (onLoginPage) {
  log('⚠️ 页面停在登录页，登录态失效，本次跳过（需人工扫码）。');
  process.exit(2);
}

// 3. 跑自动回复
log('运行 auto-reply --send…');
const r = spawnSync(process.execPath, [path.join(HERE, 'auto-reply.mjs'), '--send'], {
  cwd: ROOT, encoding: 'utf8', timeout: 900_000,
});
const out = (r.stdout ?? '').trim();
const err = (r.stderr ?? '').trim();
// 只记录关键行，避免日志过长
const keyLines = out.split(/\r?\n/).filter((l) => /未读打招呼|完成：|✅|⏭️|⚠️|熔断|登录态|没有未读/.test(l));
log(`退出码 ${r.status}｜${keyLines.slice(-8).join(' | ').slice(0, 600)}`);
if (err) log(`stderr: ${err.slice(0, 300)}`);
if (r.status !== 0) log(`⚠️ auto-reply 非零退出，下次会重试。`);

// 4. 日志裁剪（保留最近 300 行）
try {
  const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length > 300) fs.writeFileSync(LOG, lines.slice(-300).join('\n') + '\n', 'utf8');
} catch { /* ignore */ }
