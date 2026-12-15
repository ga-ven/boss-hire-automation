/**
 * 重新给 boss-cli 打「不抢浏览器前台」补丁。
 *
 * 背景：boss-cli 每次会话命令都调用 page.bringToFront()，会把 Chrome 窗口
 * 提到系统前台，打断用户用电脑。发消息/读列表走 CDP 输入与 evaluate，
 * 并不依赖窗口前台，所以默认关掉它。
 *
 * 何时需要重跑：执行过 npm install / npm ci / 升级 @joohw/boss-cli 之后，
 * node_modules 里的源码会被还原，本补丁就失效，重跑本脚本即可。
 *
 * 用法：node scripts/patch-no-front.mjs
 * 恢复原行为：设环境变量 BOSS_BRING_TO_FRONT=1（无需改代码，补丁已内置开关）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TARGET = path.join(ROOT, 'node_modules', '@joohw', 'boss-cli', 'dist', 'common', 'boss_session_page.js');

const ORIGINAL = '                setSessionPage(page);\n                await page.bringToFront();\n                await installBossPageGuards(page);';
const PATCHED = `                setSessionPage(page);
                // [PATCH/boss-hire] 默认不把浏览器窗口提到前台，避免自动化抢用户焦点。
                // 发消息/读列表走 CDP 输入与 evaluate，不依赖窗口前台。
                // 如个别操作需要前台，设 BOSS_BRING_TO_FRONT=1 恢复原行为。
                if (process.env.BOSS_BRING_TO_FRONT === '1') {
                    await page.bringToFront();
                }
                await installBossPageGuards(page);`;

if (!fs.existsSync(TARGET)) {
  console.error(`[patch] ❌ 找不到 boss-cli 文件：${TARGET}`);
  process.exit(1);
}
const src = fs.readFileSync(TARGET, 'utf8');
if (src.includes('[PATCH/boss-hire]')) {
  console.log('[patch] ✅ 补丁已在，无需重复执行');
  process.exit(0);
}
if (!src.includes(ORIGINAL)) {
  console.error('[patch] ❌ 源码结构与预期不符（可能 boss-cli 版本升级了），未改动。请人工核对 bringToFront 调用点。');
  process.exit(1);
}
fs.writeFileSync(TARGET, src.replace(ORIGINAL, PATCHED), 'utf8');
console.log('[patch] ✅ 已打上「不抢浏览器前台」补丁');
