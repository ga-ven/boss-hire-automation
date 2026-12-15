/**
 * 实时打招呼（修复版）。
 *
 * 背景：BOSS 推荐页每次「重新进入」或「切换岗位」都会换一批候选人。
 * 原 greet.mjs 先重进推荐页（列表已换人）、再对旧名单逐个 `greet --job`
 * （每次又触发岗位重选 → 再次刷新列表），导致必然「未在推荐列表中找到目标」。
 *
 * 修复：
 *   1. 用 `recommend`（无参数）读当前列表 —— 不切岗位、不刷新；
 *   2. 打招呼用 `greet <姓名>`（不带 --job）—— 不触发岗位重选；
 *   3. 名单当场解析、当场使用，不依赖可能过期的 last-scan.json。
 *
 * 用法：
 *   node scripts/greet-live.mjs            # dry-run
 *   node scripts/greet-live.mjs --send     # 真发（受 config.greet.perRunLimit 限制）
 *   node scripts/greet-live.mjs --send --limit 3
 *   node scripts/greet-live.mjs --send --no-reply  # 只打招呼，不串联自动回复（daily-pipeline 用）
 *   node scripts/greet-live.mjs --send --no-reply --job "教师 _ 河源 5-6K"  # 先切到指定岗位再打
 */
import fs from 'node:fs';
import path from 'node:path';
import { boss, ROOT, readConfig, sleep, randInt } from './lib/boss.mjs';
import { recordContact } from './contacts.mjs';
import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const SEND = argv.includes('--send');
const NO_REPLY = argv.includes('--no-reply'); // 由 daily-pipeline 统一在打满后跑回复
const limitIdx = argv.indexOf('--limit');
const limitArg = limitIdx >= 0 ? Number(argv[limitIdx + 1]) : null;
const jobIdx = argv.indexOf('--job');
// 岗位下拉全名形如「教师 _ 河源 5-6K」。CLI 搜索框带薪资后缀会匹配失败，
// 去掉末尾薪资区间即可稳定切岗（实测「教师 _ 河源」可命中）。
const jobArgRaw = jobIdx >= 0 ? argv[jobIdx + 1] : null;
const jobArg = jobArgRaw ? jobArgRaw.replace(/\s*\d+-\d+[Kk]\s*$/, '').trim() : null;

const cfg = readConfig();
const LIMIT = Number.isFinite(limitArg) ? limitArg : cfg.greet.perRunLimit;
const MAX_FAIL = cfg.greet.maxConsecutiveFailures ?? 3;

const GREETED_FILE = path.join(ROOT, 'state', 'greeted.json');
const LOG_DIR = path.join(ROOT, 'state', 'runs');

function parseRecommend(text) {
  const items = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const m = line.match(
      /^\s*-\s*(\d+)\.\s*(.+?)\s*｜\s*薪资[:：](.*?)\s*｜\s*信息[:：](.*?)\s*｜\s*期望[:：](.*?)\s*｜\s*(可打招呼|已打招呼)\s*$/,
    );
    if (m) {
      cur = {
        idx: Number(m[1]),
        name: m[2].trim(),
        salary: m[3].trim(),
        info: m[4].trim(),
        expect: m[5].trim(),
        status: m[6],
      };
      items.push(cur);
      continue;
    }
    const a = line.match(/^\s*优势[:：]\s*(.*)$/);
    if (a && cur) cur.advantage = a[1].trim();
  }
  return items;
}

function parseChatList(text) {
  const names = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(\d+)\.\s*(.+?)\s*｜\s*(.+?)\s*｜/);
    if (m) names.add(m[2].trim());
  }
  return names;
}

// ---------------- 0. 先读聊天列表用于排重 ----------------
// 注意：boss list 会把页面导航到 /web/chat/index，必须在 recommend 之前调用。
let contacted = new Set();
if (cfg.filters.excludeContacted) {
  const ls = boss(['list'], { timeoutMs: 240_000 });
  contacted = parseChatList(ls.text);
  console.log(`[live] 聊天列表已联系 ${contacted.size} 人，用于排重`);
}

// ---------------- 1. 实时读当前推荐列表（不切岗位，并回到推荐页） ----------------
console.log('[live] 读取当前推荐页（不切换岗位）…');
const rec = boss(jobArg ? ['recommend', jobArg] : ['recommend'], { timeoutMs: 240_000 });
const all = parseRecommend(rec.text);
const jobLine = rec.text.split(/\r?\n/).find((l) => l.startsWith('当前岗位：')) ?? '当前岗位：未知';
if (jobArg) {
  const current = jobLine.replace(/^当前岗位：/, '').trim();
  const norm = (s) => s.replace(/\s+/g, '').toLowerCase();
  if (!norm(current).includes(norm(jobArg))) {
    console.log(`[live] ⚠️ 期望岗位「${jobArgRaw}」，实际「${current}」，本轮不打招呼以防打错岗位。`);
    process.exit(3);
  }
}
if (all.length === 0) {
  console.error('[live] 未能解析到候选人。原始输出：\n' + rec.text.slice(0, 800));
  process.exit(1);
}
console.log(`[live] ${jobLine}｜原始 ${all.length} 条`);

// 去重（推荐页每人渲染两次）
const dedup = new Map();
for (const it of all) {
  const key = `${it.name}|${it.salary}|${it.info}`;
  if (!dedup.has(key)) dedup.set(key, { ...it, dupCount: 1 });
  else dedup.get(key).dupCount += 1;
}
const uniq = [...dedup.values()];
console.log(`[live] 去重后 ${uniq.length} 人`);

// ---------------- 2. 排除：已联系 / 已打过招呼 ----------------
const greeted = fs.existsSync(GREETED_FILE)
  ? JSON.parse(fs.readFileSync(GREETED_FILE, 'utf8'))
  : {};
const jobKey = jobLine.replace(/^当前岗位：/, '').trim();
const jobState = (greeted[jobKey] ??= {});

const { expectKeywords, cityKeywords } = cfg.filters;
const queue = [];
const skipped = [];
for (const p of uniq) {
  const reasons = [];
  if (p.status !== '可打招呼') reasons.push(`状态=${p.status}`);
  if (jobState[p.name]?.note === 'ok') reasons.push('已打过招呼（状态库）');
  if (contacted.has(p.name)) reasons.push('已在聊天列表');
  if (expectKeywords.length && !expectKeywords.some((k) => p.expect.includes(k)))
    reasons.push('期望岗位不匹配');
  if (cityKeywords.length && !cityKeywords.some((k) => p.expect.includes(k)))
    reasons.push('城市不匹配');
  if (reasons.length) skipped.push({ name: p.name, reasons });
  else queue.push(p);
}

const todo = queue.slice(0, LIMIT);
console.log(`[live] 可打招呼 ${queue.length} 人｜本次 ${SEND ? '真发' : 'dry-run'} 上限 ${todo.length} 人`);
console.log('待打招呼名单：');
todo.forEach((p, i) => console.log(`  ${i + 1}. ${p.name}｜${p.salary}｜${p.expect}`));
console.log('');

if (!SEND) {
  console.log('[live] dry-run 结束。加 --send 真发。');
  process.exit(0);
}

// ---------------- 3. 逐个打招呼（不带 --job，避免刷新列表） ----------------
fs.mkdirSync(LOG_DIR, { recursive: true });
const runLog = [];
let consecutiveFail = 0;
let paywall = false;

for (let i = 0; i < todo.length; i++) {
  const p = todo[i];
  console.log(`[live] (${i + 1}/${todo.length}) 打招呼：${p.name}`);
  const r = boss(['greet', p.name], { timeoutMs: 240_000 });
  const ok = /已对.+点击[“"]打招呼[”"]/.test(r.text);
  const lines = r.text.split(/\r?\n/).filter((l) => l.trim());
  const resultLine =
    lines.find((l) => /已对|已打招呼|失败|无法|未找到|弹层|权益/.test(l)) ?? lines[0] ?? '(无输出)';
  runLog.push({ name: p.name, at: new Date().toISOString(), ok, output: r.text.slice(0, 600) });

  // 额度打满：立刻停，不再对剩下的人反复点击（会被平台记为异常行为）
  if (/付费弹层|主动沟通数已达上限|需付费购买/.test(r.text)) {
    paywall = true;
    jobState[p.name] = { greetedAt: new Date().toISOString(), note: 'paywall-stop' };
    fs.writeFileSync(GREETED_FILE, JSON.stringify(greeted, null, 2), 'utf8');
    console.log(`[live]   ⛔ ${resultLine}`);
    console.log('[live] PAYWALL: 今日主动沟通额度已打满，停止本轮。');
    break;
  }

  if (ok) {
    consecutiveFail = 0;
    const greetedAt = new Date().toISOString();
    jobState[p.name] = { greetedAt, note: 'ok' };
    recordContact({ name: p.name, job: jobLine.replace(/^当前岗位：/, '').trim(), greetedAt, source: 'greet' });
    console.log(`[live]   ✅ ${resultLine}`);
  } else {
    consecutiveFail += 1;
    jobState[p.name] = { greetedAt: new Date().toISOString(), note: 'failed', error: resultLine };
    console.log(`[live]   ❌ ${resultLine}`);
    if (consecutiveFail >= MAX_FAIL) {
      console.log(`[live] 连续失败 ${consecutiveFail} 次，熔断停止。`);
      break;
    }
  }
  fs.writeFileSync(GREETED_FILE, JSON.stringify(greeted, null, 2), 'utf8');

  if (i < todo.length - 1) {
    const wait = randInt(cfg.greet.delayMinMs, cfg.greet.delayMaxMs);
    console.log(`[live]   等待 ${Math.round(wait / 1000)} 秒…`);
    await sleep(wait);
  }
}

const okCount = runLog.filter((x) => x.ok).length;
const logFile = path.join(LOG_DIR, `greet-live-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(logFile, JSON.stringify(runLog, null, 2), 'utf8');
console.log('');
console.log(`[live] 完成：成功 ${okCount}，失败 ${runLog.length - okCount}${paywall ? '（付费弹层中断）' : ''}`);
console.log(`[live] 明细：${path.relative(ROOT, logFile)}`);

// ---------------- 4. 自动回复新打招呼的人（真发时串联） ----------------
// 定时任务只调用本脚本，故把 auto-reply 串在末尾，确保「打招呼 → 自动回复+换微信」
// 一次跑完，无需改动定时任务的 prompt。
if (SEND && !NO_REPLY && cfg.autoReplyOnGreet !== false) {
  console.log('');
  console.log('[live] === 接着运行 auto-reply（回复未读打招呼 + 官方交换微信）===');
  const replyScript = path.join(ROOT, 'scripts', 'auto-reply.mjs');
  const r = spawnSync(process.execPath, [replyScript, '--send'], {
    encoding: 'utf8',
    timeout: 600_000,
    cwd: ROOT,
  });
  console.log(r.stdout ?? '');
  if (r.stderr) console.error(r.stderr);
  if (r.error) console.error(`[live] auto-reply 启动失败：${r.error.message}`);
}
