/**
 * AI 回复补发：读取 AI 生成的话术，打开对应会话发送 + 走官方交换微信 + 沉淀话术。
 *
 * 背景：auto-reply.mjs 遇到「话术用不上」的消息会把人落进 state/ai-pending.json 并跳过，
 * 由定时任务里的 AI 读取这些消息生成更贴合的回复，写入 state/ai-replies.json，
 * 本脚本再把回复真发出去，并把回复 + 关键词沉淀到 state/learned-replies.json，
 * 下次同类消息由 auto-reply.mjs 直接命中沉淀话术，不再需要 AI。
 *
 * 目标只有：让对方愿意走官方「交换微信」，有问题到微信上聊。
 * 铁律：只发文本 + 官方 action wechat；绝不发微信号/手机号/变体词。
 *
 * 用法：
 *   node scripts/ai-reply.mjs            # dry-run：只读 ai-replies.json，打印将发内容
 *   node scripts/ai-reply.mjs --send     # 真发（打开会话 → 发文本 → exchange wechat）
 *   node scripts/ai-reply.mjs --send --no-wechat  # 只发文本不发交换请求（调试用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { boss, ROOT, readConfig, sleep, randInt } from './lib/boss.mjs';
import { extractWechat, recordContact, expectCityFromText } from './contacts.mjs';
import { learnReply } from './lib/learned-replies.mjs';
import { judgeIndustry, industryConfig } from './lib/industry-filter.mjs';
import { lastChatMessage } from './lib/reply-dedup.mjs';

const argv = process.argv.slice(2);
const SEND = argv.includes('--send');
const NO_WECHAT = argv.includes('--no-wechat');
const STATE_DIR = path.join(ROOT, 'state');
const REPLIES_FILE = path.join(STATE_DIR, 'ai-replies.json');
const PENDING_FILE = path.join(STATE_DIR, 'ai-pending.json');
const REPLIED_FILE = path.join(STATE_DIR, 'replied.json');
const LOG_DIR = path.join(STATE_DIR, 'runs');
const cfg = readConfig();
const MAX_FAIL = cfg.greet.maxConsecutiveFailures ?? 3;
const IND = industryConfig(cfg); // 行业筛选：非教育类候选人跳过发送/换微信
const PORT = 53470;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// ---------------- CDP（复用 auto-reply 的方式）----------------
async function cdp() {
  const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = pages.find((p) => p.url?.includes('zhipin.com'));
  if (!page) throw new Error('未找到 BOSS 页面（CDP 未就绪？先跑 keepalive.mjs）');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((resolve, reject) => pending.set(i, { resolve, reject }));
  };
  return { ws, send };
}

async function evaluate(send, expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? 'JS 执行异常');
  return r.result?.value;
}

async function openByDataId(send, dataId) {
  const pos = await evaluate(send, `(() => {
    const el = document.querySelector('.geek-item[data-id="${dataId}"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!pos) throw new Error(`未找到 data-id=${dataId} 的会话行`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await new Promise((r) => setTimeout(r, 700));
}

function alreadyExchangedWechat(chatText) {
  return /请求交换微信已发送|已交换微信|对方的微信号|微信号[:：]/.test(chatText);
}

// ---------------- 读取 AI 回复 ----------------
const replies = readJson(REPLIES_FILE, []);
if (!Array.isArray(replies) || replies.length === 0) {
  console.log('[ai-reply] ai-replies.json 为空或不是数组，无事可做。');
  process.exit(0);
}

const valid = replies.filter((r) => r.dataId && r.reply?.trim() && !r.skip);
console.log(`[ai-reply] 待补发 ${valid.length}/${replies.length} 条｜模式：${SEND ? '【真发】' : 'dry-run'}`);
valid.forEach((r, i) => {
  console.log(`  ${i + 1}. ${r.name ?? ''}（${r.dataId}）｜意图:${r.intent ?? '未标注'}｜关键词:${(r.keywords ?? []).join('/')}`);
  console.log(`     AI回复: ${r.reply.slice(0, 100)}`);
});
if (!SEND) {
  console.log('[ai-reply] dry-run 结束。加 --send 真发。');
  process.exit(0);
}

// 切到未读列表（补发需要能看到会话行），按 data-id 打开
console.log('[ai-reply] 切换到未读筛选…');
boss(['list', '--unread'], { timeoutMs: 240_000 });
const replied = readJson(REPLIED_FILE, {});
fs.mkdirSync(LOG_DIR, { recursive: true });
const runLog = [];
let consecutiveFail = 0;
const c = await cdp();

try {
  for (let i = 0; i < valid.length; i++) {
    const r = valid[i];
    console.log(`[ai-reply] (${i + 1}/${valid.length}) 补发：${r.name ?? ''}（${r.dataId}）`);
    try {
      // 优先按 data-id 在未读列表里点开会话行。但 auto-reply 读消息时已把会话标记为已读，
      // 会话行会滑出未读列表 → data-id 定位失败（欧阳女士/卢玉娟均栽在这里）。
      // 这种情况降级为「按姓名打开」——下方 boss chat 本来就支持按名字定位任意会话
      // （retry-failed.mjs 已验证），不依赖未读列表。
      try {
        await openByDataId(c.send, r.dataId);
      } catch (e) {
        console.log(`[ai-reply]   ↪️ ${e.message.slice(0, 80)}，降级按姓名「${r.name ?? ''}」打开会话`);
      }
      const chat = boss(['chat', r.name, '--strict'], { timeoutMs: 240_000 });
      // 【关键防护】会话没真正切到目标人时不发消息——否则 boss send 会把话术发到上一个
      // 成功打开的会话（实测系统播报行被 list --unread 捞进来会触发串台）。
      if (!/成功进入候选人聊天/.test(chat.text)) {
        console.log(`[ai-reply]   ⛔ 会话打开失败（${chat.text.slice(0, 60)}），跳过本条，不发消息/不点换微信`);
        const pending = readJson(PENDING_FILE, {});
        if (pending[r.dataId]) { pending[r.dataId].status = 'stuck'; pending[r.dataId].reason = '会话按姓名也打不开，停止重试'; fs.writeFileSync(PENDING_FILE, JSON.stringify(pending, null, 2), 'utf8'); }
        consecutiveFail += 1;
        if (consecutiveFail >= MAX_FAIL) { console.log(`[ai-reply] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
        continue;
      }
      // 【行业筛选】交换微信前先看候选人「期望」岗位 / 消息是不是教育类。
      // 非教育类（不合适）→ 按 onMiss 处理：默认发一条固定婉拒话术（不换微信、不沉淀）；清掉 pending。
      if (IND.enabled) {
        const j = judgeIndustry(chat.text, IND);
        if (!j.pass) {
          const missMode = IND.onMiss ?? 'reply';
          let rejectedOk = false;
          let rejectedLine = '';
          if (missMode === 'reply') {
            const rejected = boss(['send', '--text', IND.rejectReply], { timeoutMs: 240_000 });
            rejectedOk = /已发送消息/.test(rejected.text);
            rejectedLine = rejected.text.split(/\r?\n/).find((l) => /已发送|失败|错误/.test(l)) ?? rejected.text.slice(0, 100);
            console.log(`[ai-reply]   ⛔ 行业筛选未通过（${j.reason}）→ 已发固定婉拒话术（${rejectedOk ? '成功' : '失败:' + rejectedLine}），不换微信/不沉淀`);
          } else {
            console.log(`[ai-reply]   ⛔ 行业筛选未通过（${j.reason}）→ onMiss=${missMode}，完全跳过`);
          }
          replied[r.dataId] = {
            name: r.name, repliedAt: new Date().toISOString(), note: missMode === 'reply' ? 'rejected' : 'skipped_industry',
            reason: j.reason, expectJob: j.expectJob, ...(missMode === 'reply' ? { reply: IND.rejectReply, sentOk: rejectedOk, ...(rejectedOk ? {} : { error: rejectedLine }) } : {}),
            lastMessage: (r.message ?? '').slice(0, 200), source: 'ai-reply',
          };
          fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
          const pending = readJson(PENDING_FILE, {});
          if (pending[r.dataId]) { delete pending[r.dataId]; fs.writeFileSync(PENDING_FILE, JSON.stringify(pending, null, 2), 'utf8'); }
          runLog.push({ name: r.name, dataId: r.dataId, at: new Date().toISOString(), industryRejected: missMode === 'reply', skippedIndustry: missMode !== 'reply', reason: j.reason, sentOk: rejectedOk, wxOk: false });
          consecutiveFail = missMode === 'reply' && !rejectedOk ? consecutiveFail + 1 : 0;
          if (consecutiveFail >= MAX_FAIL) { console.log(`[ai-reply] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
          continue;
        }
        console.log(`[ai-reply]   ✅ 行业筛选通过（${j.reason}）`);
      }

      const wechat = extractWechat(chat.text);
      if (wechat) recordContact({ name: r.name, dataId: r.dataId, wechat, expectCity: expectCityFromText(chat.text), repliedAt: new Date().toISOString(), source: 'ai-reply' });
      const exchanged = alreadyExchangedWechat(chat.text);

      const sent = boss(['send', '--text', r.reply.trim()], { timeoutMs: 240_000 });
      const sentOk = /已发送消息/.test(sent.text);

      let wxOk = exchanged;
      let wxLine = exchanged ? '已交换过，跳过' : '';
      if (!exchanged && !NO_WECHAT) {
        const wx = boss(['action', 'wechat'], { timeoutMs: 240_000 });
        wxOk = /已点击「换微信」并在弹窗中确认/.test(wx.text);
        wxLine = wx.text.split(/\r?\n/).find((l) => /换微信|交换|失败|错误|不可用/.test(l)) ?? wx.text.slice(0, 100);
      }

      const ok = sentOk && wxOk;
      runLog.push({ name: r.name, dataId: r.dataId, at: new Date().toISOString(), intent: r.intent, keywords: r.keywords, reply: r.reply, source: 'ai', sentOk, wxOk, exchanged });
      consecutiveFail = ok ? 0 : consecutiveFail + 1;

      const lastCand = lastChatMessage(chat.text);
      replied[r.dataId] = {
        name: r.name, repliedAt: new Date().toISOString(), note: ok ? 'ok' : 'failed',
        exchanged, matchedRule: `AI生成·${r.intent ?? ''}`, reply: r.reply.trim(), sentOk,
        lastMessage: (r.message ?? '').slice(0, 200),
        ...(lastCand?.role === 'candidate' ? { lastCandidateMessage: lastCand.text.slice(0, 200) } : {}),
        source: 'ai-reply',
      };
      // 发送成功即沉淀话术；同意图下次自动命中
      if (sentOk && (r.keywords ?? []).length) {
        const lr = learnReply({ keywords: r.keywords, intent: r.intent, reply: r.reply });
        console.log(`[ai-reply]   📚 已沉淀话术（${lr.count} 条）`);
      }
      console.log(`[ai-reply]   ${ok ? '✅ 已补发 + 交换微信' : `⚠️ 发送:${sentOk ? 'OK' : 'FAIL'}｜交换:${wxOk ? 'OK' : wxLine}`}`);

      fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
      // 清掉这条 pending
      const pending = readJson(PENDING_FILE, {});
      if (pending[r.dataId]) { delete pending[r.dataId]; fs.writeFileSync(PENDING_FILE, JSON.stringify(pending, null, 2), 'utf8'); }

      if (consecutiveFail >= MAX_FAIL) { console.log(`[ai-reply] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
    } catch (e) {
      console.log(`[ai-reply]   ❌ ${e.message.slice(0, 120)}`);
      consecutiveFail += 1;
      if (consecutiveFail >= MAX_FAIL) { console.log(`[ai-reply] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
    }
    if (i < valid.length - 1) {
      const wait = randInt(cfg.greet.delayMinMs, cfg.greet.delayMaxMs);
      console.log(`[ai-reply]   等待 ${Math.round(wait / 1000)} 秒…`);
      await sleep(wait);
    }
  }
} finally {
  c.ws.close();
}

// 清空已处理的 ai-replies（保留未成功/跳过的，避免重复发）
const remain = replies.filter((r) => {
  const log = runLog.find((x) => x.dataId === r.dataId);
  if (log?.skippedIndustry) return false; // 行业不符已跳过，不再重试
  return !log || !(log.sentOk && log.wxOk);
});
fs.writeFileSync(REPLIES_FILE, JSON.stringify(remain, null, 2), 'utf8');

const skippedCount = runLog.filter((x) => x.skippedIndustry).length;
const okCount = runLog.filter((x) => x.sentOk && x.wxOk).length;
const logFile = path.join(LOG_DIR, `ai-reply-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(logFile, JSON.stringify(runLog, null, 2), 'utf8');
console.log('');
console.log(`[ai-reply] 完成：成功 ${okCount}，失败 ${runLog.length - okCount - skippedCount}，行业跳过 ${skippedCount}`);
console.log(`[ai-reply] 明细：${path.relative(ROOT, logFile)}`);
