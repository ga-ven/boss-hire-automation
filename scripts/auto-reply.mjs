/**
 * 自动回复新打招呼的候选人 + 走平台官方「交换微信」。
 *
 * 设计原则（见 README 三条铁律）：
 *   1. 只走官方 action wechat，绝不发微信号 / 变体词；
 *   2. 限速：单轮上限 + 随机间隔 + 连续失败熔断；
 *   3. 去重：状态库 + 检查会话里是否已交换过微信，不重复打扰。
 *
 * 同名候选人：BOSS 允许多个「陈女士」，且 `chat --index` 会因处理一人后列表重排而错位。
 * 故用 CDP 读聊天列表每行的唯一 `data-id`，按 data-id 点击打开会话，状态库也以 data-id 为 key。
 *
 * 流程：
 *   list --unread（切到未读筛选） → CDP 读 data-id/姓名/消息 → 逐个按 data-id 点击
 *   → send 匹配话术 → action wechat → 落盘
 *
 * 用法：
 *   node scripts/auto-reply.mjs                 # dry-run：只列将要处理的人
 *   node scripts/auto-reply.mjs --send          # 真发（受 config.greet.perRunLimit 限制）
 *   node scripts/auto-reply.mjs --send --limit 3
 */
import fs from 'node:fs';
import path from 'node:path';
import { boss, ROOT, readConfig, sleep, randInt } from './lib/boss.mjs';
import { extractWechat, recordContact, expectCityFromText } from './contacts.mjs';
import { loadLearned, matchLearned, bumpUsed } from './lib/learned-replies.mjs';
import { judgeIndustry, industryConfig } from './lib/industry-filter.mjs';

const argv = process.argv.slice(2);
const SEND = argv.includes('--send');
const limitIdx = argv.indexOf('--limit');
const limitArg = limitIdx >= 0 ? Number(argv[limitIdx + 1]) : null;

const cfg = readConfig();
const LIMIT = Number.isFinite(limitArg) ? limitArg : cfg.greet.perRunLimit;
const MAX_FAIL = cfg.greet.maxConsecutiveFailures ?? 3;

// 话术从 config.json 的 autoReply 读取（见 config.example.json 说明）。
const AR = cfg.autoReply ?? {};
// 行业筛选：交换微信前先看候选人「期望」岗位是不是教育类，不是就完全跳过。
const IND = industryConfig(cfg);
const SKIP_WORDS = AR.skipKeywords ?? [];
const RULES = AR.rules ?? [];
const DEFAULT_REPLY = AR.defaultReply ?? '您好～方便发下简历，说下您擅长的科目和可授课区域吗？';
// 已交换微信后对方继续发消息：改用引导话术，轮换着发，不重复点「换微信」。
const FOLLOW_UPS = AR.exchangedFollowUpReplies?.length
  ? AR.exchangedFollowUpReplies
  : AR.exchangedFollowUpReply
    ? [AR.exchangedFollowUpReply]
    : ['您好～刚才的交换微信申请麻烦您通过一下，我们在微信上细聊岗位和科目～'];
// 我方已发起交换微信申请、但对方还没通过：引导对方通过申请并加我们微信，不重复点「换微信」。
const PENDING_REPLIES = AR.wechatRequestPendingReplies?.length
  ? AR.wechatRequestPendingReplies
  : ['您好～之前在平台上给您发过交换微信的申请，麻烦您通过一下哈～加上后岗位细节、科目和待遇我在微信上跟您说清楚～'];
// 对方主动加了我们的微信好友、我方还没通过验证：应回「我这边通过一下」，
// 绝不能套用 exchanged 的「您加一下我的微信」（会把主客说反）。
const FRIEND_PENDING_REPLIES = AR.friendRequestPendingReplies?.length
  ? AR.friendRequestPendingReplies
  : ['收到啦～我这边通过一下您的好友申请，咱们微信上细聊～教师岗位的具体科目、区域和待遇我在微信上跟您说清楚。'];

/**
 * 按候选人消息选话术。优先级：
 *   跳过词 → config 固定规则 → AI 沉淀话术库 → 默认话术。
 * 都没命中（或只有默认话术兜底）时标记 needsAI=true：本轮不硬发泛话，
 * 交给定时任务里的 AI 生成更贴合的回复，生成后沉淀进话术库，下次即命中。
 */
const LEARNED = loadLearned();
function pickReply(message) {
  const text = (message ?? '').trim();
  if (SKIP_WORDS.some((w) => text.includes(w))) return { skip: true, name: '命中跳过词', reply: '' };
  for (const rule of RULES) {
    if ((rule.keywords ?? []).some((w) => text.includes(w))) {
      return { skip: false, name: rule.name, reply: rule.reply, source: 'config' };
    }
  }
  const learned = matchLearned(text, LEARNED);
  if (learned) {
    bumpUsed(learned.rule.keywords ?? []);
    return { skip: false, name: `AI沉淀·${learned.rule.intent || '话术'}`, reply: learned.reply, source: 'learned' };
  }
  // 话术用不上：交给 AI 生成，不硬套默认话术
  return { skip: false, name: '话术用不上→待AI', reply: DEFAULT_REPLY, source: 'default', needsAI: true };
}

const STATE_DIR = path.join(ROOT, 'state');
const REPLIED_FILE = path.join(STATE_DIR, 'replied.json');
const LOG_DIR = path.join(STATE_DIR, 'runs');
// AI 待办：话术用不上的消息落到这里，由定时任务里的 AI 生成回复后写 ai-replies.json 补发。
const AI_PENDING_FILE = path.join(STATE_DIR, 'ai-pending.json');

// ---------------- CDP 辅助（读列表 / 按 data-id 点击） ----------------
const PORT = 53470;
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

/** 读未读列表每行的 data-id + 姓名 + 消息（从 DOM 结构提取，不靠序号） */
async function readUnreadRows(send) {
  return await evaluate(send, `(() => {
    const out = [];
    for (const item of document.querySelectorAll('.geek-item[data-id]')) {
      const dataId = item.getAttribute('data-id');
      const top = item.querySelector('.geek-item-top');
      const nameNode = top?.querySelector('.geek-item-name, .name, [class*=name]');
      const name = (nameNode?.textContent || top?.textContent || '').replace(/\\s+/g,' ').trim().split(' ')[0];
      // 消息预览：优先 .geek-item-desc / .last-message，否则取 item 文本去掉姓名/时间后的尾部
      const msgNode = item.querySelector('.geek-item-desc, .last-message, .message, [class*=desc]');
      let message = (msgNode?.textContent || '').replace(/\\s+/g,' ').trim();
      if (!message) {
        const raw = (item.textContent || '').replace(/\\s+/g, ' ').trim();
        message = raw.replace(/^[^ ]*\\s*/, '').replace(/\\d{1,2}:\\d{2}|\\d+月\\d+日/g, '').trim();
      }
      const unreadBadge = item.querySelector('[class*=badge], [class*=unread], .num');
      out.push({ dataId, name, message, unread: unreadBadge ? (unreadBadge.textContent||'').trim() : '' });
    }
    return out;
  })()`);
}

/** 按 data-id 点击打开会话；行不在当前 DOM 时按姓名文本兜底定位 */
async function openByDataId(send, dataId, name) {
  const pos = await evaluate(send, `(() => {
    const byId = document.querySelector('.geek-item[data-id="${dataId}"]');
    // 兜底：列表被筛选/虚拟化挤出时，用姓名在可见行里找
    const el = byId || [...document.querySelectorAll('.geek-item[data-id]')]
      .find((x) => ((x.querySelector('.geek-item-name, .name, [class*=name]')?.textContent || '').trim().split(/\\s+/)[0]) === ${JSON.stringify(name || '')});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) return null; // 滚动后仍不在视口 → 交给 boss chat 兜底
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!pos) return false; // 交给调用方用 boss chat 按姓名打开
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await new Promise((r) => setTimeout(r, 700));
  return true;
}

/**
 * 判断对方消息是不是「对方主动加了微信、我方还没通过好友验证」。
 * 这类消息必须回「我这边通过一下」，不能当成 exchanged 让对方「加一下我的微信」。
 * 用对方消息文本判断，且要求「加」相关动作与「通过」同现，避免误伤「我加了您微信，您通过下」提供方申请的场景——
 * 后者同样属于我方待通过，故一并归入 friend_pending。
 */
function isFriendRequestPending(message) {
  const t = (message ?? '').replace(/\s+/g, '');
  // 明确表达：对方加了 / 加过微信，等我方通过验证
  return /(加(了|过|您|你|一下|下)|添加|好友申请).{0,12}(没|未|还没|没有)?通过/.test(t)
    || /(通过|通过了|通过下|通过一下).{0,10}(加|好友)/.test(t)
    || /(加了|添加).{0,6}(微信|好友|您|你)/.test(t) && /(通过|验证)/.test(t);
}

/**
 * 从 boss chat 输出判断微信交换状态：
 *   'exchanged'      = 真正换到了微信号（对方同意，聊天里出现微信号）
 *   'requested'      = 我方发起了交换申请，但对方还没通过（只有「请求交换微信已发送」）
 *   'friend_pending' = 对方主动加了微信好友、我方还没通过验证（由对方消息识别）
 *   'none'           = 尚未发起
 * 前三种都不重复点「换微信」，只是话术不同。
 */
function wechatState(chatText, candidateMessage) {
  // 对方消息优先：明确说「加了但没通过 / 通过一下好友」时，无论聊天历史里有没有旧微信号，
  // 都要按「我方待通过」处理，否则会错套 exchanged 的「您加一下我的微信」。
  if (isFriendRequestPending(candidateMessage)) return 'friend_pending';
  // 「对方的微信号 / 微信号：」表示平台已真正交换成功
  if (/对方的微信号|已交换微信|微信号[:：]/.test(chatText)) return 'exchanged';
  // 仅显示请求已发送（含 [送达]），对方尚未通过
  if (/请求交换微信已发送/.test(chatText)) return 'requested';
  return 'none';
}

// ---------------- 1. 切到未读筛选 + CDP 读列表 ----------------
console.log('[reply] 切换到未读筛选…');
const ls = boss(['list', '--unread'], { timeoutMs: 240_000 });
const { ws, send } = await cdp();
let rows;
try {
  rows = await readUnreadRows(send);
} finally {
  ws.close();
}
console.log(`[reply] CDP 读到未读会话 ${rows.length} 行`);
if (rows.length === 0) {
  console.log('[reply] 没有未读会话，结束。');
  process.exit(0);
}

// ---------------- 2. 过滤状态库 + 预选话术 ----------------
const replied = fs.existsSync(REPLIED_FILE) ? JSON.parse(fs.readFileSync(REPLIED_FILE, 'utf8')) : {};
// 去重按「同一人 + 同一条消息」：对方发了新消息就要重新处理，不能因为历史处理过就永久跳过。
// 状态库里存 lastMessage（消息前 200 字），与当前消息不同则重新进队列。
// 归一化：列表消息文本带易变前缀（昨天/今天/前天、昨天 xx:xx、月日），同一条消息隔几轮前缀会变，
// 若直接比字符串会误判成「新消息」→ 多轮监听里对同一条老消息反复重发。比对时剥掉这些前缀。
function normalizeMsg(s) {
  return (s ?? '')
    .replace(/(昨天|今天|前天|星期[一二三四五六日天]|周[一二三四五六日天])/g, '')
    .replace(/\d{1,2}:\d{2}/g, '')
    .replace(/\d{1,2}月\d{1,2}日/g, '')
    .replace(/\s+/g, '');
}
// 可选跳过名单（环境变量 REPLY_SKIP_IDS，逗号分隔 data-id）：
// 个别会话行因平台 DOM 异常按 data-id 定位不到时，跳过它继续处理其他人，避免整轮崩溃。
const SKIP_IDS = new Set(
  (process.env.REPLY_SKIP_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
);
const queue = rows.filter((p) => {
  if (SKIP_IDS.has(p.dataId)) {
    console.log(`[reply] ⏭️ ${p.name}（${p.dataId}）在跳过名单，本轮不处理`);
    return false;
  }
  const rec = replied[p.dataId];
  // 已终结的状态：ok=正常回复过、rejected=已发婉拒、skipped_industry=行业跳过。
  // 这些状态只要对方没发新消息就不再重复处理（避免同一条消息反复发婉拒/话术）。
  const DONE = new Set(['ok', 'rejected', 'skipped_industry']);
  if (!rec || !DONE.has(rec.note)) return true;
  const last = normalizeMsg(rec.lastMessage);
  const now = normalizeMsg(p.message);
  // 旧状态记录没有 lastMessage 字段 ⇒ 无法判断是否新消息，保守地重新处理一次
  if (!last) {
    console.log(`[reply] ↻ ${p.name}（${p.dataId}）旧状态无消息快照，重新处理`);
    return true;
  }
  if (now && last !== now) {
    console.log(`[reply] ↻ ${p.name}（${p.dataId}）有新消息，重新处理`);
    return true;
  }
  return false;
});
const todo = queue.slice(0, LIMIT);
const planned = todo.map((p) => {
  const plan = pickReply(p.message);
  // 状态库里换过微信的人，真发时会改用引导话术；这里先给 dry-run 一个提示。
  if (!plan.skip && replied[p.dataId]?.exchanged) plan.followUpHint = true;
  return { ...p, plan };
});

console.log(`[reply] 状态库已处理 ${rows.length - queue.length} 人｜本次上限 ${todo.length} 人｜模式：${SEND ? '【真发·消耗额度】' : 'dry-run（不消耗）'}`);
console.log('待处理名单（按 data-id 精确定位，含按消息匹配的话术）：');
planned.forEach((p, i) => {
  console.log(`  ${i + 1}. ${p.name}｜id=${p.dataId}｜未读${p.unread}`);
  console.log(`     对方消息: ${p.message.slice(0, 60)}`);
  if (p.plan.skip) console.log(`     ⏭️ 匹配【${p.plan.name}】→ 跳过（交人工）`);
  else if (p.plan.needsAI) console.log(`     🤖 【${p.plan.name}】→ 话术用不上，本轮跳过，交 AI 生成`);
  else if (p.plan.followUpHint) console.log(`     ↪️ 已换过微信：对方有新消息 → 改用引导话术（不再重复发起请求）`);
  else console.log(`     💬 匹配【${p.plan.name}】→ ${p.plan.reply}`);
});
console.log('');

if (!SEND) {
  console.log('[reply] dry-run 结束。加 --send 真发。');
  process.exit(0);
}

// ---------------- 3. 真发 ----------------
fs.mkdirSync(LOG_DIR, { recursive: true });
const runLog = [];
let consecutiveFail = 0;
const c = await cdp();

try {
  for (let i = 0; i < planned.length; i++) {
    const p = planned[i];
    console.log(`[reply] (${i + 1}/${planned.length}) 处理：${p.name}（id=${p.dataId}）`);

    if (p.plan.skip) {
      console.log(`[reply]   ⏭️ 命中跳过词，跳过（不回复、不换微信）`);
      replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'skipped', reason: 'skip_keyword', message: p.message.slice(0, 120), lastMessage: p.message.slice(0, 200) };
      fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
      continue;
    }

    // 3a. 按 data-id 精确打开会话；行不在 DOM 时靠后面的 boss chat 按姓名兜底
    const opened = await openByDataId(c.send, p.dataId, p.name);
    if (!opened) console.log(`[reply]   ℹ️ 列表行未定位到（data-id=${p.dataId}），改用按姓名打开会话`);
    const chat = boss(['chat', p.name], { timeoutMs: 240_000 });
    // 【关键防护】会话没真正切到目标人时，绝不能 send！
    // 系统播报行（如「XX的微信号：XXX」）会被 list --unread 捞进来，但它没有对应 .geek-item，
    // boss chat 会报「未在聊天列表中找到候选人」且会话停留在上一个成功打开的人 →
    // 若继续 send，话术就会发错人（实测林女士被串台连收 3 条别人的话术）。
    if (!/成功进入候选人聊天/.test(chat.text)) {
      console.log(`[reply]   ⛔ 会话打开失败（${chat.text.slice(0, 60)}），跳过本条，不发消息/不点换微信，避免发错人`);
      replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'open_failed', error: chat.text.slice(0, 120), lastMessage: p.message.slice(0, 200) };
      fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
      continue;
    }
    // 【行业筛选】交换微信前先看候选人「期望」岗位 / 消息是不是教育类。
    // 非教育类（不合适）→ 按 onMiss 处理：默认发一条固定婉拒话术（不换微信、不落表、不沉淀）；
    //   onMiss=skip 则完全跳过不回复；onMiss=log-only 只记不动作。
    // 放在 needsAI 之前，避免不合适的人还去麻烦 AI 生成回复。
    if (IND.enabled) {
      const j = judgeIndustry(chat.text, IND);
      if (!j.pass) {
        const missMode = IND.onMiss ?? 'reply';
        if (missMode === 'reply') {
          const rejected = boss(['send', '--text', IND.rejectReply], { timeoutMs: 240_000 });
          const rejectedOk = /已发送消息/.test(rejected.text);
          const rejectedLine = rejected.text.split(/\r?\n/).find((l) => /已发送|失败|错误/.test(l)) ?? rejected.text.slice(0, 100);
          runLog.push({ name: p.name, dataId: p.dataId, at: new Date().toISOString(), industryRejected: true, reason: j.reason, sentOk: rejectedOk, sentLine: rejectedLine, wxOk: false });
          replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'rejected', reason: j.reason, expectJob: j.expectJob, reply: IND.rejectReply, sentOk: rejectedOk, ...(rejectedOk ? {} : { error: rejectedLine }), lastMessage: p.message.slice(0, 200) };
          consecutiveFail = rejectedOk ? 0 : consecutiveFail + 1;
          console.log(`[reply]   ⛔ 行业筛选未通过（${j.reason}）→ 已发固定婉拒话术（${rejectedOk ? '成功' : '失败:' + rejectedLine}），不换微信/不落表`);
          if (consecutiveFail >= MAX_FAIL) { console.log(`[reply] 连续失败 ${consecutiveFail} 次，熔断停止。`); break; }
        } else {
          console.log(`[reply]   ⛔ 行业筛选未通过（${j.reason}）→ onMiss=${missMode}，完全跳过：不回复、不换微信、不落表`);
          replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'skipped_industry', reason: j.reason, expectJob: j.expectJob, lastMessage: p.message.slice(0, 200) };
        }
        fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
        continue;
      }
      console.log(`[reply]   ✅ 行业筛选通过（${j.reason}）`);
    }

    // 话术用不上：本轮不硬发默认话术，落待办交给 AI 生成后补发
    if (p.plan.needsAI && !replied[p.dataId]?.exchanged) {
      const pending = fs.existsSync(AI_PENDING_FILE) ? JSON.parse(fs.readFileSync(AI_PENDING_FILE, 'utf8')) : {};
      pending[p.dataId] = {
        name: p.name, dataId: p.dataId, message: p.message.slice(0, 300),
        at: new Date().toISOString(), status: 'pending',
      };
      fs.writeFileSync(AI_PENDING_FILE, JSON.stringify(pending, null, 2), 'utf8');
      console.log(`[reply]   🤖 话术用不上 → 已落 AI 待办（${p.dataId}），本轮不发送`);
      continue;
    }

    // 交换微信后平台会在聊天里显示「XX的微信号：XXX」，顺手提取并落表
    const wechat = extractWechat(chat.text);
    if (wechat) recordContact({ name: p.name, dataId: p.dataId, wechat, expectCity: expectCityFromText(chat.text), repliedAt: new Date().toISOString(), source: 'reply' });
    const wxState = wechatState(chat.text, p.message);
    const exchanged = wxState === 'exchanged';          // 真正换到微信号：引导加微信
    const requested = wxState === 'requested';          // 我方发起申请、对方未通过：引导对方通过并加微信
    const friendPending = wxState === 'friend_pending'; // 对方加了我方微信、我方未通过：我方通过一下
    // 已换过微信 / 已发起申请的人再发消息：继续回复，按状态选用对应话术，按次数轮换避免复读。
    const followUpCount = Number(replied[p.dataId]?.followUpCount ?? 0);
    let reply = p.plan.reply;
    let matchedRule = p.plan.name;
    if (friendPending) {
      reply = FRIEND_PENDING_REPLIES[followUpCount % FRIEND_PENDING_REPLIES.length];
      matchedRule = '对方加微信·我方待通过';
      console.log(`[reply]   ℹ️ 对方加了微信、我方未通过 → 用「我方通过一下」话术，不重复发起`);
    } else if (exchanged) {
      reply = FOLLOW_UPS[followUpCount % FOLLOW_UPS.length];
      matchedRule = '已换微信·引导加微信';
      console.log(`[reply]   ℹ️ 已换到微信 → 用引导加微信话术，不再发起请求`);
    } else if (requested) {
      reply = PENDING_REPLIES[followUpCount % PENDING_REPLIES.length];
      matchedRule = '已发起交换·引导对方通过并加微信';
      console.log(`[reply]   ℹ️ 我方已发起交换、对方未通过 → 用引导通过申请话术，不重复发起`);
    }

    // 3b. 发匹配的话术
    const sent = boss(['send', '--text', reply], { timeoutMs: 240_000 });
    const sentOk = /已发送消息/.test(sent.text);
    const sentLine = sent.text.split(/\r?\n/).find((l) => /已发送|失败|错误/.test(l)) ?? sent.text.slice(0, 100);

    // 3c. 官方交换微信（已换到 / 我方已发起申请 / 对方加我方待通过 都跳过，避免重复点击）
    const wxSkip = exchanged || requested || friendPending;
    let wxOk = wxSkip;
    let wxLine = exchanged ? '已交换过，跳过' : requested ? '我方已发起交换申请，跳过重复发起' : friendPending ? '对方加我方微信待通过，跳过重复发起' : '';
    let wx = { text: '' };
    if (!wxSkip) {
      wx = boss(['action', 'wechat'], { timeoutMs: 240_000 });
      wxOk = /已点击「换微信」并在弹窗中确认/.test(wx.text);
      wxLine = wx.text.split(/\r?\n/).find((l) => /换微信|交换|失败|错误|不可用/.test(l)) ?? wx.text.slice(0, 100);
    }

    const ok = sentOk && wxOk;
    runLog.push({ name: p.name, dataId: p.dataId, at: new Date().toISOString(), matchedRule, reply, candidateMessage: p.message.slice(0, 200), sentOk, wxOk, exchanged, requested, friendPending, wxState, sentLine, wxLine });

    if (ok) {
      consecutiveFail = 0;
      replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'ok', exchanged, matchedRule, lastMessage: p.message.slice(0, 200), ...((exchanged || requested || friendPending) ? { followUpCount: followUpCount + 1 } : {}) };
      console.log(`[reply]   ✅ 已回复${friendPending ? '（我方通过好友申请，跳过请求）' : exchanged ? '（引导加微信，跳过请求）' : requested ? '（引导对方通过交换申请，跳过重复发起）' : ' + 已发起交换微信'}`);
    } else {
      consecutiveFail += 1;
      replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'failed', sentOk, wxOk, error: wxLine, lastMessage: p.message.slice(0, 200) };
      console.log(`[reply]   ⚠️ 回复:${sentOk ? 'OK' : sentLine}｜交换微信:${wxOk ? 'OK' : wxLine}`);
      if (consecutiveFail >= MAX_FAIL) {
        console.log(`[reply] 连续失败 ${consecutiveFail} 次，熔断停止。`);
        break;
      }
    }
    fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');

    if (i < planned.length - 1) {
      const wait = randInt(cfg.greet.delayMinMs, cfg.greet.delayMaxMs);
      console.log(`[reply]   等待 ${Math.round(wait / 1000)} 秒…`);
      await sleep(wait);
    }
  }
} finally {
  c.ws.close();
}

const okCount = runLog.filter((x) => x.sentOk && x.wxOk).length;
const logFile = path.join(LOG_DIR, `auto-reply-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(logFile, JSON.stringify(runLog, null, 2), 'utf8');
console.log('');
console.log(`[reply] 完成：成功 ${okCount}，失败 ${runLog.length - okCount}`);
console.log(`[reply] 明细：${path.relative(ROOT, logFile)}`);
