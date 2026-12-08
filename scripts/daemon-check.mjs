/**
 * 保活守护脚本：由 Windows 计划任务每 15 分钟调用一次。
 *
 * 做三件事：
 *   1. 检测 CDP 53470 是否就绪；
 *   2. 不通则调用 keepalive.mjs 拉起 Chrome；
 *   3. 验收：CDP 通 + 页面在 BOSS 已登录区（非登录页）→ 成功；否则写日志告警。
 *
 * 与 keepalive.mjs 的区别：keepalive 只负责"拉起"，本脚本负责"检测+拉起+验收+记录"。
 * 由 Windows 任务计划程序启动，脱离 WorkBuddy 会话，实现真正跨会话保活。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = 53470;
const LOG = path.join(ROOT, 'state', 'daemon.log');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, line, 'utf8');
  console.log(line.trim());
}

async function cdpStatus() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

async function pageUrls() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) });
    const pages = await r.json();
    return pages.map((p) => p.url ?? '').filter((u) => u.includes('zhipin.com'));
  } catch {
    return [];
  }
}

// 1. 检测
let ok = await cdpStatus();
if (ok) {
  log(`CDP ${PORT} 已就绪，无需拉起。`);
} else {
  log(`CDP ${PORT} 不通，调用 keepalive.mjs 拉起…`);
  const r = spawnSync(process.execPath, [path.join(HERE, 'keepalive.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  log(`keepalive 输出：${(r.stdout ?? '').trim().replace(/\s+/g, ' ').slice(0, 200)}`);
  if (r.status !== 0) log(`⚠️ keepalive 退出码 ${r.status}：${(r.stderr ?? '').trim().slice(0, 200)}`);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  ok = await cdpStatus();
}

// 2. 验收：CDP 通 + 页面在 BOSS 已登录区
if (!ok) {
  log('❌ 验收失败：CDP 仍不通，需人工检查。');
  process.exit(1);
}

const urls = await pageUrls();
const onLogin = urls.some((u) => u.includes('/web/user/') || u.includes('header-login'));
const onBoss = urls.some((u) => u.includes('/web/chat/') || u.includes('/web/frame/'));

if (onLogin) {
  log('⚠️ 验收告警：页面停在登录页 ⇒ 登录态已失效，需人工扫码（boss login）。');
  process.exit(2);
}
if (urls.length === 0) {
  log('ℹ️ CDP 通但无 BOSS 页面（可能停在 newtab）——下次 boss-cli 命令会自动导航。');
} else if (onBoss) {
  log(`✅ 验收通过：BOSS 页面 ${urls[0].slice(0, 80)}`);
} else {
  log(`ℹ️ BOSS 页面：${urls[0].slice(0, 80)}`);
}

// 3. 日志裁剪（保留最近 500 行）
try {
  const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length > 500) fs.writeFileSync(LOG, lines.slice(-500).join('\n') + '\n', 'utf8');
} catch { /* ignore */ }
