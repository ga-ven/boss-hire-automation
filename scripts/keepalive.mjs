/**
 * BOSS 浏览器保活脚本。
 *
 * 思路：直接调用 boss-cli 自己的 connectBrowser() 拉起 Chrome —— 参数百分百正确
 * （puppeteer.defaultArgs + 固定 profile + CDP 53470），且它内部用 detached+unref，
 * Node 退出后 Chrome 应保留。随后立刻断开 CDP 并 process.exit，
 * 让 Chrome 成为完全独立的常驻进程。
 *
 * 用法：
 *   node scripts/keepalive.mjs          # 已有 CDP 53470 则跳过；否则启动
 */
import { connectBrowser } from '@joohw/boss-cli/dist/browser/cdp_browser.js';

const PORT = 53470;

// 已有实例则不重复启动
try {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
  if (r.ok) {
    console.log(`[keepalive] CDP ${PORT} 已就绪，跳过启动。`);
    process.exit(0);
  }
} catch { /* 端口不通，继续启动 */ }

console.log('[keepalive] 调用 boss-cli connectBrowser 启动 Chrome…');
let browser;
try {
  browser = await connectBrowser();
  console.log(`[keepalive] Chrome 已启动，版本：${await browser.version()}`);
} catch (e) {
  console.error(`[keepalive] 启动失败：${e.message}`);
  process.exit(1);
}

// 断开 CDP —— 不调用 browser.close()（那会关闭 Chrome）
await browser.disconnect();
console.log('[keepalive] 已断开 CDP，Chrome 应独立常驻。');
process.exit(0);
