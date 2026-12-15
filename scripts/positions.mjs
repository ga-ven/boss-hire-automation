/**
 * 发现当前可用于打招呼的开放岗位（只读，不消耗额度）。
 *
 * 背景：boss-cli 的 `boss positions` 走侧边栏进 /web/chat/job/list，
 * 账号实测会跳回推荐页、抓不到列表。真正的「在招岗位」在推荐页
 * iframe 的岗位下拉里，本项目就按这个列表逐个打招呼。
 *
 * 做法：
 *   1. 先跑一次 `boss recommend`（只读）让页面停在推荐页；
 *   2. 用 CDP 打开岗位下拉，读取 .job-selecter-options .job-list .job-item .label；
 *   3. 写完 state/open-jobs.json 后把下拉收起。
 *
 * 用法：
 *   node scripts/positions.mjs            # 打印岗位摘要，并写 state/open-jobs.json
 *   node scripts/positions.mjs --no-write # 只打印，不落盘
 *
 * 产出 state/open-jobs.json：
 *   { fetchedAt, source, jobs:[...], openTitles:[岗位全名...] }
 */
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLI_ENTRY, ROOT } from './lib/boss.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.BOSS_CDP_PORT || 53470;
const OUT = path.join(ROOT, 'state', 'open-jobs.json');
const NO_WRITE = process.argv.includes('--no-write');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readDropdown() {
  const box = document.querySelector('.job-selecter-options');
  if (!box) return [];
  return [...document.querySelectorAll('.job-selecter-options .job-list .job-item')]
    .map((x) => (x.querySelector('.label')?.textContent || x.textContent || '')
      .replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

async function main() {
  // 1. 让页面进入推荐页（CLI 自己会处理 iframe 与加载状态，最稳）
  const warm = spawnSync(process.execPath, [CLI_ENTRY, 'recommend'], {
    cwd: ROOT, encoding: 'utf8', timeout: 240_000, maxBuffer: 32 * 1024 * 1024,
  });
  const warmOut = `${warm.stdout ?? ''}${warm.stderr ?? ''}`;
  if (!warmOut.includes('当前岗位：')) {
    throw new Error(`进入推荐页失败：${warmOut.slice(0, 200)}`);
  }

  // 2. 连接 CDP，在 recommend iframe 里读岗位下拉
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null,
  });
  let titles = [];
  try {
    const pages = (await browser.pages()).filter((p) => {
      try { return new URL(p.url()).hostname.includes('zhipin.com'); } catch { return false; }
    });
    if (!pages.length) throw new Error('没有找到已登录的 zhipin.com 页面');
    const page = pages[0];
    let frame = page.frames().find((f) => f.url().includes('/web/frame/recommend/'));
    if (!frame) {
      await page.waitForFunction(
        () => [...document.querySelectorAll('iframe')].some((f) => (f.src || '').includes('/web/frame/recommend/')),
        { timeout: 15_000 },
      ).catch(() => {});
      frame = page.frames().find((f) => f.url().includes('/web/frame/recommend/'));
    }
    if (!frame) throw new Error('推荐页 iframe 未就绪');

    // 下拉可能已开着
    let opened = await frame.evaluate(readDropdown);
    if (!opened.length) {
      const clicked = await frame.evaluate(() => {
        const h = document.querySelector('.job-selecter-wrap .ui-dropmenu-label');
        if (!(h instanceof HTMLElement)) return false;
        h.click();
        return true;
      });
      if (!clicked) throw new Error('未找到岗位下拉入口');
      for (let i = 0; i < 20 && !opened.length; i++) {
        await sleep(400);
        opened = await frame.evaluate(readDropdown);
      }
    }
    titles = opened;
    // 收起下拉，避免影响后续 greet 操作
    await frame.evaluate(() => {
      const h = document.querySelector('.job-selecter-wrap .ui-dropmenu-label');
      if (h instanceof HTMLElement) h.click();
    }).catch(() => {});
  } finally {
    await browser.disconnect();
  }

  if (!titles.length) throw new Error('岗位下拉为空，未能发现开放岗位');
  const uniq = [...new Set(titles)];
  const result = {
    fetchedAt: new Date().toISOString(),
    source: '推荐页岗位下拉（职位管理开放岗位）',
    jobs: uniq.map((title) => ({ title })),
    openTitles: uniq,
  };
  if (!NO_WRITE) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');
  }
  console.log(`发现开放岗位 ${uniq.length} 个：`);
  uniq.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));
  if (!NO_WRITE) console.log(`已写入 ${path.relative(ROOT, OUT)}`);
}

main().catch((e) => {
  console.error(`[positions] ❌ ${e.message}`);
  process.exit(1);
});
