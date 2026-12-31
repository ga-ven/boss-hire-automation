/**
 * 补发「会话已被打开变已读、但当时发送失败」的候选人。
 *
 * 背景：auto-reply.mjs 靠 `list --unread` 捞人。一旦某轮打开会话读消息（变为已读）
 * 却因 CDP 超时/换微信按钮不可用导致发送失败，该会话就再也不会出现在未读列表，
 * 标准流程永远补不回来。本脚本不走未读筛选，改为按 data-id / 姓名直接打开会话补发。
 *
 * 补发清单来自 state/retry-queue.json（由 AI 生成话术写入），格式同 ai-replies.json 数组：
 *   [{ dataId, name, message, reply, keywords, intent }]
 *
 * 铁律：只发文本 + 官方 action wechat；绝不发微信号/手机号/变体词；不写死城市。
 *
 * 用法：
 *   node scripts/retry-failed.mjs            # dry-run：只打印将补发内容
 *   node scripts/retry-failed.mjs --send     # 真发（打开会话 → 发文本 → 官方换微信）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boss, ROOT, readConfig, sleep, randInt } from './lib/boss.mjs';
import { extractWechat, recordContact, expectCityFromText } from './contacts.mjs';
import { learnReply } from './lib/learned-replies.mjs';
import { judgeIndustry, industryConfig } from './lib/industry-filter.mjs';

const argv = process.argv.slice(2);
const SEND = argv.includes('--send');
const NO_WECHAT = argv.includes('--no-wechat');
const limitIdx = argv.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? Number(argv[limitIdx + 1]) : null;
const STATE_DIR = path.join(ROOT, 'state');
const QUEUE_FILE = path.join(STATE_DIR, 'retry-queue.json');
const REPLIED_FILE = path.join(STATE_DIR, 'replied.json');
const LOG_DIR = path.join(STATE_DIR, 'runs');
const cfg = readConfig();
const IND = industryConfig(cfg);
const MAX_FAIL = cfg.greet.maxConsecutiveFailures ?? 3;
const SESSION_LOCK_FILE = path.join(os.homedir(), '.boss-cli', '.cache', 'session.lock');
function sessionLockBusy() {
  try {
    const meta = JSON.parse(fs.readFileSync(SESSION_LOCK_FILE, 'utf8'));
    if (Number.isInteger(meta?.pid) && meta.pid > 0 && meta.pid !== process.pid) {
      try { process.kill(meta.pid, 0); return meta.pid; } catch (e) { if (e.code === 'EPERM') return meta.pid; fs.rmSync(SESSION_LOCK_FILE, { force: true }); }
    }
  } catch { /* ignore */ }
  return 0;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const queue = readJson(QUEUE_FILE, []);
if (!Array.isArray(queue) || queue.length === 0) {
  console.log('[retry] retry-queue.json 为空或不是数组，无事可做。');
  process.exit(0);
}
const valid = queue.filter((r) => r.dataId && r.name && r.reply?.trim()).slice(0, LIMIT ?? undefined);
console.log(`[retry] 待补发 ${valid.length}/${queue.length} 人｜模式：${SEND ? '【真发】' : 'dry-run'}`);
valid.forEach((r, i) => {
  console.log(`  ${i + 1}. ${r.name}（${r.dataId}）｜意图:${r.intent ?? '未标注'}`);
  console.log(`     原话: ${(r.message ?? '').slice(0, 60)}`);
  console.log(`     回复: ${r.reply}`);
});
if (!SEND) {
  console.log('[retry] dry-run 结束。加 --send 真发。');
  process.exit(0);
}

const replied = readJson(REPLIED_FILE, {});
fs.mkdirSync(LOG_DIR, { recursive: true });
const runLog = [];
let consecutiveFail = 0;

for (let i = 0; i < valid.length; i++) {
  const r = valid[i];
  const busyPid = sessionLockBusy();
  if (busyPid) {
    console.log(`[retry] ⛔ 会话锁被 pid=${busyPid} 占用，停止本批（剩余条目保留在队列中）`);
    break;
  }
  console.log(`[retry] (${i + 1}/${valid.length}) 补发：${r.name}（${r.dataId}）`);
  // 防重复：状态库里已成功回复过同一条消息的，跳过（避免骚扰）
  const rec = replied[r.dataId];
  if (rec && rec.note === 'ok' && rec.lastMessage && r.message && rec.lastMessage.slice(0, 30) === r.message.slice(0, 30)) {
    console.log(`[retry]   ⏭️ 已成功回复过同一条消息，跳过`);
    continue;
  }
  try {
    // 按姓名打开会话（这些会话已读，不在未读列表，data-id 定位不到，走姓名兜底）
    const chat = boss(['chat', r.name, '--strict'], { timeoutMs: 240_000 });
    // 用「正向」成功标志判断：boss chat 失败时输出「未在聊天列表中找到候选人」，
    // 旧正则「未找到」匹配不到它 → 会话没切换仍继续 send，话术会发到上一个人身上（串台）。
    if (!/成功进入候选人聊天/.test(chat.text)) {
      if (/Boss session is busy|session\.lock/i.test(chat.text)) {
        console.log(`[retry]   ⛔ 会话锁冲突，停止本批（队列条目保留）`);
        break;
      }
      console.log(`[retry]   ❌ 打开会话失败：${chat.text.slice(0, 120)}`);
      consecutiveFail += 1;
      if (consecutiveFail >= MAX_FAIL) { console.log(`[retry] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
      continue;
    }
    // 行业筛选与 auto-reply.mjs 保持一致：非教育类不换微信/不落表/不沉淀
    if (IND.enabled) {
      const j = judgeIndustry(chat.text, IND);
      if (!j.pass) {
        const missMode = IND.onMiss ?? 'reply';
        let rejectedOk = false;
        let rejectedLine = '';
        if (missMode === 'reply') {
          const rej = boss(['send', '--text', IND.rejectReply], { timeoutMs: 240_000 });
          rejectedOk = /已发送消息/.test(rej.text);
          rejectedLine = rej.text.split(/\r?\n/).find((l) => /已发送|失败|错误/.test(l)) ?? rej.text.slice(0, 100);
        }
        console.log(`[retry]   ⛔ 行业筛选未通过（${j.reason}）→ ${missMode === 'reply' ? `已发婉拒(${rejectedOk ? '成功' : '失败'})` : '完全跳过'}，不换微信/不落表`);
        replied[r.dataId] = { name: r.name, repliedAt: new Date().toISOString(), note: missMode === 'reply' ? 'rejected' : 'skipped_industry', reason: j.reason, expectJob: j.expectJob, lastMessage: (r.message ?? '').slice(0, 200), source: 'retry' };
        fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
        continue;
      }
      console.log(`[retry]   ✅ 行业筛选通过（${j.reason}）`);
    }
    const wechat = extractWechat(chat.text);
    if (wechat) recordContact({ name: r.name, dataId: r.dataId, wechat, expectCity: expectCityFromText(chat.text), repliedAt: new Date().toISOString(), source: 'retry' });
    // 对方已换过微信 / 我方已发起申请：只发文本，不重复点换微信
    const alreadyExchanged = /请求交换微信已发送|已交换微信|对方的微信号|微信号[:：]/.test(chat.text);

    const sent = boss(['send', '--text', r.reply.trim()], { timeoutMs: 240_000 });
    const sentOk = /已发送消息/.test(sent.text);
    const sentLine = sent.text.split(/\r?\n/).find((l) => /已发送|失败|错误|未找到/.test(l)) ?? sent.text.slice(0, 100);

    let wxOk = alreadyExchanged;
    let wxLine = alreadyExchanged ? '已交换/已发起，跳过' : '';
    if (!alreadyExchanged && !NO_WECHAT) {
      const wx = boss(['action', 'wechat'], { timeoutMs: 240_000 });
      wxOk = /已点击「换微信」并在弹窗中确认/.test(wx.text);
      wxLine = wx.text.split(/\r?\n/).find((l) => /换微信|交换|失败|错误|不可用/.test(l)) ?? wx.text.slice(0, 100);
    }

    const ok = sentOk && wxOk;
    runLog.push({ name: r.name, dataId: r.dataId, at: new Date().toISOString(), intent: r.intent, keywords: r.keywords, reply: r.reply, source: 'retry', sentOk, wxOk, alreadyExchanged, sentLine, wxLine });
    consecutiveFail = ok ? 0 : consecutiveFail + 1;

    replied[r.dataId] = {
      name: r.name, repliedAt: new Date().toISOString(), note: ok ? 'ok' : 'failed',
      exchanged: alreadyExchanged, matchedRule: `补发·${r.intent ?? ''}`,
      lastMessage: (r.message ?? '').slice(0, 200), source: 'retry',
      ...(ok ? {} : { error: `${sentLine}｜${wxLine}` }),
    };
    // 发送成功即沉淀话术，下次同类消息由 auto-reply 直接命中
    if (sentOk && (r.keywords ?? []).length) {
      const lr = learnReply({ keywords: r.keywords, intent: r.intent, reply: r.reply });
      console.log(`[retry]   📚 已沉淀话术（${lr.count} 条）`);
    }
    fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
    console.log(`[retry]   ${ok ? '✅ 已补发 + 交换微信' : `⚠️ 发送:${sentOk ? 'OK' : sentLine}｜交换:${wxOk ? 'OK' : wxLine}`}`);
    if (consecutiveFail >= MAX_FAIL) { console.log(`[retry] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
  } catch (e) {
    console.log(`[retry]   ❌ ${e.message.slice(0, 140)}`);
    consecutiveFail += 1;
    if (consecutiveFail >= MAX_FAIL) { console.log(`[retry] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
  }
  if (i < valid.length - 1) {
    const wait = randInt(cfg.greet.delayMinMs, cfg.greet.delayMaxMs);
    console.log(`[retry]   等待 ${Math.round(wait / 1000)} 秒…`);
    await sleep(wait);
  }
}

// 保留未成功的条目；已从 replied.json 进入终态（成功 / 已婉拒 / 行业跳过）的一律移除，
// 避免行业筛选婉拒过的人下一轮又被重复婉拒。
const remain = queue.filter((r) => {
  const log = runLog.find((x) => x.dataId === r.dataId);
  if (log && log.sentOk && log.wxOk) return false;
  const rec = replied[r.dataId];
  if (rec && ['ok', 'rejected', 'skipped_industry'].includes(rec.note)) {
    const last = (rec.lastMessage ?? '').replace(/\s+/g, '');
    const now = (r.message ?? '').replace(/\s+/g, '').slice(0, 120);
    if (!last || (now && last.includes(now.slice(0, 30)))) return false;
  }
  return true;
});
fs.writeFileSync(QUEUE_FILE, JSON.stringify(remain, null, 2), 'utf8');

const okCount = runLog.filter((x) => x.sentOk && x.wxOk).length;
const logFile = path.join(LOG_DIR, `retry-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(logFile, JSON.stringify(runLog, null, 2), 'utf8');
console.log('');
console.log(`[retry] 完成：成功 ${okCount}，失败 ${runLog.length - okCount}`);
console.log(`[retry] 明细：${path.relative(ROOT, logFile)}`);
