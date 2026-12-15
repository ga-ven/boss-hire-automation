/**
 * 给 boss-cli 的 CDP 连接加显式 protocolTimeout（快速失败，避免后台挂起干等 180 秒）。
 *
 * 背景：puppeteer 默认 protocolTimeout=180_000（180s）。浏览器窗口进入后台/最小化后
 * （document.visibilityState=hidden），BOSS 页面里的 CDP 调用偶发卡住，默认要干等满
 * 180s 才超时熔断，把整轮监听拖垮——表现为「点了浏览器（恢复 visible）才继续回复」。
 * 把单次 CDP 调用超时缩短到 30s，挂起即快速失败、下一轮重试，全程无需前台。
 *
 * 何时需要重跑：执行过 npm install / npm ci / 升级 @joohw/boss-cli 之后。
 * 用法：node scripts/patch-protocol-timeout.mjs
 * 调节超时：设环境变量 BOSS_PROTOCOL_TIMEOUT_MS（毫秒，默认 30000）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TARGET = path.join(ROOT, 'node_modules', '@joohw', 'boss-cli', 'dist', 'browser', 'cdp_browser.js');

const MARK = '[PATCH/boss-hire][protocol-timeout]';
const ORIGINAL = '            defaultViewport: launchViewportFromEnv(),';
const PATCHED = `            defaultViewport: launchViewportFromEnv(),
            // ${MARK} 后台挂起快速失败（可用 BOSS_PROTOCOL_TIMEOUT_MS 覆盖）
            protocolTimeout: Number(process.env.BOSS_PROTOCOL_TIMEOUT_MS || 30000),`;

if (!fs.existsSync(TARGET)) {
  console.error(`[patch] ❌ 找不到 boss-cli 文件：${TARGET}`);
  process.exit(1);
}
const src = fs.readFileSync(TARGET, 'utf8');
if (src.includes(MARK)) {
  console.log('[patch] ✅ protocolTimeout 补丁已在，无需重复执行');
  process.exit(0);
}
const hits = src.split(ORIGINAL).length - 1;
if (hits !== 2) {
  console.error(`[patch] ❌ 预期 2 处 puppeteer.connect，实际找到 ${hits} 处（版本可能升级），未改动。请人工核对。`);
  process.exit(1);
}
fs.writeFileSync(TARGET, src.split(ORIGINAL).join(PATCHED), 'utf8');
console.log('[patch] ✅ 已给 2 处 puppeteer.connect 加上 protocolTimeout=30000（可通过 BOSS_PROTOCOL_TIMEOUT_MS 调整）');
