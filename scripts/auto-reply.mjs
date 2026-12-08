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

const argv = process.argv.slice(2);
const SEND = argv.includes('--send');
const limitIdx = argv.indexOf('--limit');
const limitArg = limitIdx >= 0 ? Number(argv[limitIdx + 1]) : null;

const cfg = readConfig();
const LIMIT = Number.isFinite(limitArg) ? limitArg : cfg.greet.perRunLimit;
const MAX_FAIL = cfg.greet.maxConsecutiveFailures ?? 3;

// 话术从 config.json 的 autoReply 读取（见 config.example.json 说明）。
const AR = cfg.autoReply ?? {};
const SKIP_WORDS = AR.skipKeywords ?? [];
const RULES = AR.rules ?? [];
const DEFAULT_REPLY = AR.defaultReply ?? '您好～方便发下简历，说下您擅长的科目和可授课区域吗？';

/** 按候选人消息选话术：先判跳过词，再按顺序匹配规则，都不中则用默认。 */
function pickReply(message) {
  const text = (message ?? '').trim();
  if (SKIP_WORDS.some((w) => text.includes(w))) return { skip: true, name: '命中跳过词', reply: '' };
  for (const rule of RULES) {
    if ((rule.keywords ?? []).some((w) => text.includes(w))) {
      return { skip: false, name: rule.name, reply: rule.reply };
    }
  }
  return { skip: false, name: '默认话术', reply: DEFAULT_REPLY };
}

const STATE_DIR = path.join(ROOT, 'state');
const REPLIED_FILE = path.join(STATE_DIR, 'replied.json');
const LOG_DIR = path.join(STATE_DIR, 'runs');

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

/** 按 data-id 点击打开会话 */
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

/** 从 boss chat 输出判断是否已交换过微信 */
function alreadyExchangedWechat(chatText) {
  return /请求交换微信已发送|已交换微信|对方的微信号|微信号[:：]/.test(chatText);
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
const queue = rows.filter((p) => {
  const rec = replied[p.dataId];
  if (!rec || rec.note !== 'ok') return true;
  const last = (rec.lastMessage ?? '').replace(/\s+/g, '');
  const now = (p.message ?? '').replace(/\s+/g, '');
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
const planned = todo.map((p) => ({ ...p, plan: pickReply(p.message) }));

console.log(`[reply] 状态库已处理 ${rows.length - queue.length} 人｜本次上限 ${todo.length} 人｜模式：${SEND ? '【真发·消耗额度】' : 'dry-run（不消耗）'}`);
console.log('待处理名单（按 data-id 精确定位，含按消息匹配的话术）：');
planned.forEach((p, i) => {
  console.log(`  ${i + 1}. ${p.name}｜id=${p.dataId}｜未读${p.unread}`);
  console.log(`     对方消息: ${p.message.slice(0, 60)}`);
  if (p.plan.skip) console.log(`     ⏭️ 匹配【${p.plan.name}】→ 跳过（交人工）`);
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

    // 3a. 按 data-id 精确打开会话
    await openByDataId(c.send, p.dataId);
    const chat = boss(['chat', p.name], { timeoutMs: 240_000 });
    const exchanged = alreadyExchangedWechat(chat.text);
    if (exchanged) console.log(`[reply]   ℹ️ 该会话已交换过微信，本次只回复、不再发起请求`);

    // 3b. 发匹配的话术
    const sent = boss(['send', '--text', p.plan.reply], { timeoutMs: 240_000 });
    const sentOk = /已发送消息/.test(sent.text);
    const sentLine = sent.text.split(/\r?\n/).find((l) => /已发送|失败|错误/.test(l)) ?? sent.text.slice(0, 100);

    // 3c. 官方交换微信（已换过则跳过）
    let wxOk = exchanged;
    let wxLine = exchanged ? '已交换过，跳过' : '';
    let wx = { text: '' };
    if (!exchanged) {
      wx = boss(['action', 'wechat'], { timeoutMs: 240_000 });
      wxOk = /已点击「换微信」并在弹窗中确认/.test(wx.text);
      wxLine = wx.text.split(/\r?\n/).find((l) => /换微信|交换|失败|错误|不可用/.test(l)) ?? wx.text.slice(0, 100);
    }

    const ok = sentOk && wxOk;
    runLog.push({ name: p.name, dataId: p.dataId, at: new Date().toISOString(), matchedRule: p.plan.name, reply: p.plan.reply, candidateMessage: p.message.slice(0, 200), sentOk, wxOk, exchanged, sentLine, wxLine });

    if (ok) {
      consecutiveFail = 0;
      replied[p.dataId] = { name: p.name, repliedAt: new Date().toISOString(), note: 'ok', exchanged, matchedRule: p.plan.name, lastMessage: p.message.slice(0, 200) };
      console.log(`[reply]   ✅ 已回复${exchanged ? '（已换过微信，跳过请求）' : ' + 已发起交换微信'}`);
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
