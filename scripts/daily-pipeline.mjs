/**
 * 每小时招聘流水线：保活 → 多岗位打满招呼 → 自动回复未读 → 导出应聘者 Excel。
 *
 * 流程：
 *   1. 检测 CDP 53470，不通则 keepalive 拉起；停在登录页则跳过（需人工扫码）。
 *   2. 读「当日额度状态」state/quota-state.json：
 *      - 当天已因付费弹层打满 → 跳过打招呼，直接进第 4 步（只处理未读消息）；
 *      - 否则自动发现全部开放岗位（推荐页岗位下拉），逐个岗位循环打招呼，
 *        遇到付费弹层立即写状态并停止当天所有打招呼；某岗位无人可打就切下一个岗位。
 *   3. 跑 auto-reply.mjs --send（持续监听 20 分钟，覆盖陆续到达的未读消息），走官方交换微信。
 *   4. 导出 state/应聘者微信号.xlsx，按交换日期归档，每个日期一个 sheet。
 *
 * 关键记录写入 state/daily-pipeline.log（自动裁剪到 300 行）。
 *
 * 用法：
 *   node scripts/daily-pipeline.mjs            # 正常跑
 *   node scripts/daily-pipeline.mjs --check    # 只读自检：看今日额度状态 + 岗位列表，不发任何消息
 *   node scripts/daily-pipeline.mjs --greet-only # 只打招呼+导表，跳过回复监听（常驻进程 live-daemon 按小时调用）
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { exportContactsXlsx, localDate } from './contacts.mjs';
import { readConfig } from './lib/boss.mjs';

const CHECK_ONLY = process.argv.includes('--check');
const GREET_ONLY = process.argv.includes('--greet-only');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = 53470;
const LOG = path.join(ROOT, 'state', 'daily-pipeline.log');
const QUOTA_FILE = path.join(ROOT, 'state', 'quota-state.json');
const JOBS_FILE = path.join(ROOT, 'state', 'open-jobs.json');
const ROTATION_FILE = path.join(ROOT, 'state', 'greet-rotation.json'); // 岗位轮转：各岗位上次打招呼日期
const MAX_GREET_ROUNDS = 20;   // 全局安全下限：至少覆盖当前开放岗位各 1 轮，防跑飞
const MAX_ROUNDS_PER_JOB = 3;  // 单个岗位最多 3 轮（每轮由 config.greet.perRunLimit 限人数）
const REPLY_LISTEN_MS = Number(process.env.REPLY_LISTEN_MS ?? 20 * 60_000); // 回复持续监听时长：默认 20 分钟，覆盖陆续进来的新消息（可用环境变量覆盖）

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

function run(script, args = [], timeout = 900_000) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function keyLines(out, re) {
  return out.split(/\r?\n/).filter((l) => re.test(l)).slice(-10).join(' | ').slice(0, 500);
}

// ---------------- 当日额度状态 ----------------
function readQuota() {
  try {
    const q = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    return q.date === localDate() ? q : { date: localDate(), exhausted: false };
  } catch {
    return { date: localDate(), exhausted: false };
  }
}
function writeQuota(patch = {}) {
  const q = { ...readQuota(), date: localDate(), ...patch, updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(QUOTA_FILE), { recursive: true });
  fs.writeFileSync(QUOTA_FILE, JSON.stringify(q, null, 2), 'utf8');
  return q;
}

// ---------------- 岗位轮转状态（保证每个岗位都被覆盖）----------------
// 结构：{ "岗位全名": "YYYY-MM-DD" }，值为该岗位最近一次真正打到人的本地日期。
function readRotation() {
  try {
    const r = JSON.parse(fs.readFileSync(ROTATION_FILE, 'utf8'));
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {};
  } catch { return {}; }
}
function markGreeted(job) {
  const r = readRotation();
  r[job] = localDate();
  fs.mkdirSync(path.dirname(ROTATION_FILE), { recursive: true });
  fs.writeFileSync(ROTATION_FILE, JSON.stringify(r, null, 2), 'utf8');
}
// 排序：从未打过的排最前 → 打过的按日期升序（越久没打越靠前）→ 同日保持原顺序。
// 这样每天额度只够打几个岗位时，会优先把还没轮到的岗位覆盖掉，而不是天天卡在第一个。
function sortByRotation(jobs, rotation) {
  return jobs
    .map((title, i) => ({ title, i, date: rotation[title] || '' }))
    .sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date); // '' 最小 → 未打过优先
      return a.i - b.i;                                          // 稳定：同日按原顺序
    })
    .map((x) => x.title);
}

// ---------------- 待打招呼岗位 ----------------
function resolveJobs(cfg) {
  const jc = cfg.jobs ?? {};
  let jobs = [];
  if (jc.mode === 'list' && Array.isArray(jc.list) && jc.list.length) {
    jobs = jc.list;
    log(`岗位来源：config.jobs.list（${jobs.length} 个）`);
  } else {
    const p = run('positions.mjs', [], 300_000);
    if (p.status === 0) {
      try {
        jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')).openTitles ?? [];
        log(`岗位来源：职位管理开放岗位（${jobs.length} 个）`);
      } catch (e) { log(`⚠️ 读取岗位文件失败：${e.message}`); }
    } else {
      log(`⚠️ 岗位自动发现失败：${keyLines(p.out + p.err, /❌|失败/) || '(无输出)'}`);
    }
    if (!jobs.length && cfg.jobKeyword) {
      jobs = [cfg.jobKeyword];
      log(`⚠️ 回退到 config.jobKeyword：${cfg.jobKeyword}`);
    }
  }
  const exclude = jc.exclude ?? [];
  if (exclude.length) jobs = jobs.filter((t) => !exclude.some((k) => t.includes(k)));
  return jobs;
}

// ---------------- 1. 登录态保护 ----------------
log('=== 每小时流水线开始 ===');
if (!(await cdpOk())) {
  log('CDP 不通，尝试 keepalive 拉起…');
  const k = spawnSync(process.execPath, [path.join(HERE, 'keepalive.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 120_000,
  });
  log(`keepalive: ${(k.stdout ?? '').trim().replace(/\s+/g, ' ').slice(0, 160)}`);
  await new Promise((r) => setTimeout(r, 3000));
  if (!(await cdpOk())) {
    log('❌ CDP 仍不通，跳过本轮流水线（可能需人工扫码）。');
    process.exit(1);
  }
}
try {
  const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
  if (pages.some((p) => (p.url ?? '').includes('/web/user/') || (p.url ?? '').includes('header-login'))) {
    log('⚠️ 页面停在登录页，登录态失效，跳过（需人工扫码）。');
    process.exit(2);
  }
} catch { /* ignore */ }

// ---------------- 2. 多岗位打招呼（额度打满则全天跳过）----------------
const cfg = readConfig();
let greetRounds = 0, greetOk = 0, greetFail = 0, stopReason = '';
const quota = readQuota();

if (CHECK_ONLY) {
  log(`[check] 今日 ${localDate()} 额度状态：${quota.exhausted ? `已打满（${quota.reason ?? ''}），本轮将只处理未读消息` : '未打满，将逐岗位打招呼'}`);
  const rotation = readRotation();
  const jobs = sortByRotation(resolveJobs(cfg), rotation);
  log(`[check] 岗位 ${jobs.length} 个（按最久未打优先）：${jobs.join(' | ')}`);
  log(`[check] 轮转状态：${jobs.map((t) => `${t}=${rotation[t] || '从未'}`).join(' | ')}`);
  log('[check] 自检结束（未发送任何消息）');
  process.exit(0);
}

if (quota.exhausted) {
  log(`✅ 今日招呼额度已于 ${quota.at ?? '（未知时间）'} 打满（${quota.reason ?? ''}），本轮跳过打招呼，只处理未读消息。`);
  stopReason = '当日额度已打满（全天只处理未读消息）';
} else {
  const rotation = readRotation();
  const jobs = sortByRotation(resolveJobs(cfg), rotation);
  log(`待打招呼岗位 ${jobs.length} 个（按最久未打优先）：${jobs.join(' | ')}`);

  outer:
  for (const job of jobs) {
    if (greetRounds >= MAX_GREET_ROUNDS) { stopReason = `达到全局安全上限 ${MAX_GREET_ROUNDS} 轮`; break; }
    log(`=== 岗位：${job} ===`);
    let jobOk = 0, jobFail = 0, jobRounds = 0;
    for (let i = 1; i <= MAX_ROUNDS_PER_JOB; i++) {
      if (greetRounds >= MAX_GREET_ROUNDS) { stopReason = `达到全局安全上限 ${MAX_GREET_ROUNDS} 轮`; break outer; }
      greetRounds += 1;
      jobRounds = i;
      log(`--- 【${job}】打招呼第 ${i}/${MAX_ROUNDS_PER_JOB} 轮（全局第 ${greetRounds}/${MAX_GREET_ROUNDS} 轮）---`);
      const g = run('greet-live.mjs', ['--send', '--no-reply', '--job', job]);
      const summary = keyLines(g.out, /当前岗位|可打招呼|完成：|✅|❌|付费弹层|熔断|PAYWALL/);
      log(`第${i}轮 退出码${g.status}｜${summary || '(无输出)'}`);
      if (g.err) log(`stderr: ${g.err.slice(0, 200)}`);

      const m = g.out.match(/完成：成功\s*(\d+)，失败\s*(\d+)/);
      if (m) {
        const okN = Number(m[1]), failN = Number(m[2]);
        jobOk += okN; jobFail += failN; greetOk += okN; greetFail += failN;
        // 本岗位真正打到人了 → 记为今天已覆盖，明天轮转时它排到队尾，让位给没打过的岗位
        if (okN > 0) markGreeted(job);
      }

      // 额度打满：写当日状态，后面所有岗位都不再打
      if (g.out.includes('PAYWALL') || /付费弹层|主动沟通数已达上限|需付费购买/.test(g.out)) {
        writeQuota({ exhausted: true, reason: '付费弹层（今日主动沟通数已达上限）', at: new Date().toISOString() });
        stopReason = '付费弹层（今日额度已打满，后续岗位停止）';
        break outer;
      }
      if (/可打招呼\s*0\s*人/.test(g.out)) {
        log(`【${job}】当前无可打招呼的人，切换到下一个岗位。`);
        break;
      }
      if (g.status === 3) {
        log(`⚠️ 【${job}】切岗校验未通过，跳过该岗位（未打招呼）。`);
        break;
      }
      if (g.status !== 0) {
        stopReason = `【${job}】打招呼脚本异常退出（码 ${g.status}），停止后续岗位。`;
        break outer;
      }
      await new Promise((r) => setTimeout(r, 20_000));
    }
    log(`【${job}】结束：${jobRounds} 轮，成功 ${jobOk}，失败 ${jobFail}`);
  }
  if (!stopReason) stopReason = `已跑完 ${jobs.length} 个岗位`;
  log(`打招呼总计：${greetRounds} 轮，成功 ${greetOk}，失败 ${greetFail}；停止原因：${stopReason}`);
  if (!readQuota().exhausted) writeQuota({ exhausted: false, reason: stopReason, rounds: greetRounds, ok: greetOk, fail: greetFail });
}

// ---------------- 3. 自动回复未读消息（持续监听 20 分钟）----------------
// 常驻进程模式下用 --greet-only 跳过这段（回复由 live-daemon 高频单轮处理）。
if (GREET_ONLY) {
  log('[greet-only] 跳过回复监听，直接导出 Excel。');
  try {
    const x = exportContactsXlsx();
    log(`✅ Excel 已导出：${x.file}｜sheets: ${x.sheets.join(', ')}（当天 ${localDate()}）`);
  } catch (e) {
    log(`❌ Excel 导出失败：${e.message}`);
  }
  log('=== 打招呼专项结束（--greet-only）===');
  process.exit(0);
}
// 消息是陆续到达的，某轮读到「没有未读」不代表后续没有新消息，必须持续监听满时长。
let replyOk = 0, replyFail = 0, replyRounds = 0;
const replyDeadline = Date.now() + REPLY_LISTEN_MS;
let consecutiveEmpty = 0;
while (Date.now() < replyDeadline) {
  replyRounds += 1;
  const r = run('auto-reply.mjs', ['--send']);
  const summary = keyLines(r.out, /完成：|没有未读|✅|⏭️|⚠️|熔断/);
  log(`回复第${replyRounds}轮 退出码${r.status}｜${summary || '(无输出)'}`);
  if (r.err) log(`stderr: ${r.err.slice(0, 200)}`);
  const m = r.out.match(/完成：成功\s*(\d+)，失败\s*(\d+)/);
  if (m) { replyOk += Number(m[1]); replyFail += Number(m[2]); }
  if (/没有未读会话，结束/.test(r.out)) consecutiveEmpty += 1;
  else consecutiveEmpty = 0;
  if (r.status !== 0) { log(`⚠️ 回复脚本非零退出（码 ${r.status}），停止后续轮次。`); break; }
  const leftMs = replyDeadline - Date.now();
  if (leftMs <= 0) break;
  // 空轮只短暂等待并继续监听，不提前结束；空轮越多间隔略拉长，避免无意义空跑。
  const waitMs = Math.min(consecutiveEmpty >= 2 ? 20_000 : 8_000, leftMs);
  await new Promise((r) => setTimeout(r, waitMs));
}
log(`回复结束：持续监听 ${Math.round(REPLY_LISTEN_MS / 60_000)} 分钟，共 ${replyRounds} 轮，成功 ${replyOk}，失败 ${replyFail}`);

// ---------------- 3.5 补发「已读未回」积压队列（每轮限量，避免与下一小时重叠）----------------
// 背景：历史会话锁冲突曾把未读会话点开却没发出消息，这些人不再出现在未读列表里。
// 由 retry-queue.json 承接，每小时消化少量，走同一套行业筛选 + 官方交换微信。
try {
  const rq = run('retry-failed.mjs', ['--send', '--limit', '6']);
  const summary = keyLines(rq.out, /待补发|完成：|⛔|❌|✅ 行业筛选/);
  log(`补发积压：退出码${rq.status}｜${summary || '(无输出)'}`);
} catch (e) {
  log(`⚠️ 补发积压异常：${e.message}`);
}

// ---------------- 4. 导出 Excel ----------------
try {
  const x = exportContactsXlsx();
  log(`✅ Excel 已导出：${x.file}｜sheets: ${x.sheets.join(', ')}（当天 ${localDate()}）`);
} catch (e) {
  log(`❌ Excel 导出失败：${e.message}`);
}
log('=== 每小时流水线结束 ===');

// 日志裁剪（保留最近 300 行）
try {
  const lines = fs.readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length > 300) fs.writeFileSync(LOG, lines.slice(-300).join('\n') + '\n', 'utf8');
} catch { /* ignore */ }
