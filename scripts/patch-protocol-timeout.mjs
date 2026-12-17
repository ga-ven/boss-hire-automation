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
 * 调节超时：设环境变量 BOSS_PROTOCOL_TIMEOUT_MS（毫秒，默认 90000）。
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
            protocolTimeout: Number(process.env.BOSS_PROTOCOL_TIMEOUT_MS || 90000),`;

if (!fs.existsSync(TARGET)) {
  console.error(`[patch] ❌ 找不到 boss-cli 文件：${TARGET}`);
  process.exit(1);
}
const src = fs.readFileSync(TARGET, 'utf8');
// 默认值单一来源：环境变量 > 90000。补丁里写死这个默认值，运行期仍可用环境变量覆盖。
const DEFAULT_TIMEOUT = Number(process.env.BOSS_PROTOCOL_TIMEOUT_MS || 90000);
const patchedBlock = `            defaultViewport: launchViewportFromEnv(),
            // ${MARK} 后台挂起快速失败（可用 BOSS_PROTOCOL_TIMEOUT_MS 覆盖）
            protocolTimeout: Number(process.env.BOSS_PROTOCOL_TIMEOUT_MS || ${DEFAULT_TIMEOUT}),`;

if (src.includes(MARK)) {
  // 幂等且可自修复：MARK 已在但默认值是旧值（如 30000）时，顺手校正为新默认值。
  const fixed = src.replace(
    /protocolTimeout: Number\(process\.env\.BOSS_PROTOCOL_TIMEOUT_MS \|\| \d+\),/g,
    `protocolTimeout: Number(process.env.BOSS_PROTOCOL_TIMEOUT_MS || ${DEFAULT_TIMEOUT}),`,
  );
  if (fixed !== src) {
    fs.writeFileSync(TARGET, fixed, 'utf8');
    console.log(`[patch] ✅ 补丁已在，已将默认值校正为 ${DEFAULT_TIMEOUT}`);
  } else {
    console.log(`[patch] ✅ protocolTimeout 补丁已在且默认值为 ${DEFAULT_TIMEOUT}，无需重复执行`);
  }
  process.exit(0);
}
const hits = src.split(ORIGINAL).length - 1;
if (hits !== 2) {
  console.error(`[patch] ❌ 预期 2 处 puppeteer.connect，实际找到 ${hits} 处（版本可能升级），未改动。请人工核对。`);
  process.exit(1);
}
// 用运行时算出的默认值替换模板里的占位默认值，避免两处默认值漂移。
const blockToWrite = PATCHED.replace('|| 90000)', `|| ${DEFAULT_TIMEOUT})`);
fs.writeFileSync(TARGET, src.split(ORIGINAL).join(blockToWrite), 'utf8');
console.log(`[patch] ✅ 已给 2 处 puppeteer.connect 加上 protocolTimeout=${DEFAULT_TIMEOUT}（可通过 BOSS_PROTOCOL_TIMEOUT_MS 调整）`);
