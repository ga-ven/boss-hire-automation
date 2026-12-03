/**
 * 自动回复新打招呼的候选人 + 走平台官方「交换微信」。
 *
 * 设计原则（见 README 三条铁律）：
 *   1. 只走官方 action wechat，绝不发微信号 / 变体词；
 *   2. 限速：单轮上限 + 随机间隔 + 连续失败熔断；
 *   3. 去重：状态库 + 检查会话里是否已交换过微信，不重复打扰。
 *
 * 流程：
 *   list --unread  →  逐个打开会话  →  send 预置常用语  →  action wechat  →  落盘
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
// 不再用预置常用语第 1 条——实测对所有人都甩同一句会被当成群发/抢单引流。
const AR = cfg.autoReply ?? {};
const SKIP_WORDS = AR.skipKeywords ?? [];
const RULES = AR.rules ?? [];
const DEFAULT_REPLY =
  AR.defaultReply ?? '您好～方便发下简历，说下您擅长的科目和可授课区域吗？';

/** 按候选人消息选话术：先判跳过词，再按顺序匹配规则，都不中则用默认。 */
function pickReply(message) {
  const text = (message ?? '').trim();
  if (SKIP_WORDS.some((w) => text.includes(w))) {
    return { skip: true, name: '命中跳过词', reply: '' };
  }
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

/** 解析 list --unread 输出：1. 姓名｜岗位｜未读:N｜时间:..｜消息:.. */
function parseUnread(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(\d+)\.\s*(.+?)\s*｜\s*(.+?)\s*｜\s*未读:(\d+)\s*｜\s*时间:(.+?)\s*｜\s*消息:(.*)$/);
    if (!m) continue;
    out.push({ idx: Number(m[1]), name: m[2].trim(), job: m[3].trim(), unread: Number(m[4]), time: m[5].trim(), message: m[6].trim() });
  }
  return out;
}

/** 从 boss chat <姓名> 的完整输出里判断是否已交换过微信 */
function alreadyExchangedWechat(chatText) {
  return /请求交换微信已发送|已交换微信|对方的微信号|微信号[:：]/.test(chatText);
}

// ---------------- 1. 读未读名单 ----------------
console.log('[reply] 读取未读打招呼…');
const ls = boss(['list', '--unread'], { timeoutMs: 240_000 });
const unread = parseUnread(ls.text);
console.log(`[reply] 未读打招呼 ${unread.length} 人`);
if (unread.length === 0) {
  console.log('[reply] 没有未读打招呼，结束。');
  process.exit(0);
}

// ---------------- 2. 读状态库，过滤已处理 ----------------
const replied = fs.existsSync(REPLIED_FILE) ? JSON.parse(fs.readFileSync(REPLIED_FILE, 'utf8')) : {};
const queue = unread.filter((p) => replied[p.name]?.note !== 'ok');
const todo = queue.slice(0, LIMIT);

// 为每个人预选话术（按消息内容）
const planned = todo.map((p) => ({ ...p, plan: pickReply(p.message) }));
const willSkip = planned.filter((x) => x.plan.skip);

console.log(`[reply] 状态库已处理 ${unread.length - queue.length} 人｜本次上限 ${todo.length} 人｜模式：${SEND ? '【真发·消耗额度】' : 'dry-run（不消耗）'}`);
console.log('待处理名单（含按消息匹配的话术）：');
planned.forEach((p, i) => {
  console.log(`  ${i + 1}. ${p.name}｜${p.job}｜未读${p.unread}`);
  console.log(`     对方消息: ${p.message.slice(0, 60)}`);
  if (p.plan.skip) console.log(`     ⏭️ 匹配【${p.plan.name}】→ 跳过，不回复不换微信（交人工处理）`);
  else console.log(`     💬 匹配【${p.plan.name}】→ ${p.plan.reply}`);
});
if (willSkip.length) console.log(`[reply] 其中 ${willSkip.length} 人命中跳过词，本次不处理。`);
console.log('');

if (!SEND) {
  console.log('[reply] dry-run 结束。加 --send 真发。');
  process.exit(0);
}

// ---------------- 3. 真发 ----------------
fs.mkdirSync(LOG_DIR, { recursive: true });
const runLog = [];
let consecutiveFail = 0;

for (let i = 0; i < todo.length; i++) {
  const p = planned[i];
  console.log(`[reply] (${i + 1}/${todo.length}) 处理：${p.name}`);

  // 3a'. 命中跳过词（明确拒绝/质疑）→ 整条跳过，交人工处理，不硬推
  if (p.plan.skip) {
    console.log(`[reply]   ⏭️ 命中跳过词，跳过（不回复、不换微信）`);
    replied[p.name] = { repliedAt: new Date().toISOString(), note: 'skipped', reason: 'skip_keyword', message: p.message.slice(0, 120) };
    fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');
    continue;
  }

  // 3a. 打开会话，判断该会话是否已交换过微信
  // 注意：「已交换微信」只跳过「发起微信请求」这一步，不跳过回复——
  // 对方可能在交换微信后继续追问，仍需回复（实测阿西姆 14:09 换微信、14:30 又问问题）。
  const chat = boss(['chat', p.name, '--strict'], { timeoutMs: 240_000 });
  const exchanged = alreadyExchangedWechat(chat.text);
  if (exchanged) console.log(`[reply]   ℹ️ 该会话已交换过微信，本次只回复、不再发起微信请求`);

  // 3b. 发按消息匹配的话术
  const sent = boss(['send', '--text', p.plan.reply], { timeoutMs: 240_000 });
  const sentOk = /已发送消息/.test(sent.text);
  const sentLine = sent.text.split(/\r?\n/).find((l) => /已发送|失败|错误/.test(l)) ?? sent.text.slice(0, 100);

  // 3c. 走平台官方「交换微信」（已交换过的跳过）
  let wxOk = exchanged ? true : false;
  let wxLine = exchanged ? '已交换过，跳过' : '';
  let wx = { text: '' };
  if (!exchanged) {
    wx = boss(['action', 'wechat'], { timeoutMs: 240_000 });
    wxOk = /已点击「换微信」并在弹窗中确认/.test(wx.text);
    wxLine = wx.text.split(/\r?\n/).find((l) => /换微信|交换|失败|错误|不可用/.test(l)) ?? wx.text.slice(0, 100);
  }

  const ok = sentOk && wxOk;
  runLog.push({ name: p.name, at: new Date().toISOString(), matchedRule: p.plan.name, reply: p.plan.reply, candidateMessage: p.message.slice(0, 200), sentOk, wxOk, exchanged, sentOutput: sent.text.slice(0, 400), wxOutput: wx.text.slice(0, 400) });

  if (ok) {
    consecutiveFail = 0;
    replied[p.name] = { repliedAt: new Date().toISOString(), note: 'ok', exchanged };
    console.log(`[reply]   ✅ 已回复${exchanged ? '（已换过微信，跳过微信请求）' : ' + 已发起交换微信'}`);
  } else {
    consecutiveFail += 1;
    replied[p.name] = { repliedAt: new Date().toISOString(), note: 'failed', sentOk, wxOk, error: wxLine };
    console.log(`[reply]   ⚠️ 回复:${sentOk ? 'OK' : '失败'}｜交换微信:${wxOk ? 'OK' : wxLine}`);
    if (consecutiveFail >= MAX_FAIL) {
      console.log(`[reply] 连续失败 ${consecutiveFail} 次，熔断停止。`);
      break;
    }
  }
  fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied, null, 2), 'utf8');

  if (i < todo.length - 1) {
    const wait = randInt(cfg.greet.delayMinMs, cfg.greet.delayMaxMs);
    console.log(`[reply]   等待 ${Math.round(wait / 1000)} 秒…`);
    await sleep(wait);
  }
}

const okCount = runLog.filter((x) => x.sentOk && x.wxOk).length;
const logFile = path.join(LOG_DIR, `auto-reply-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(logFile, JSON.stringify(runLog, null, 2), 'utf8');
console.log('');
console.log(`[reply] 完成：成功 ${okCount}，失败 ${runLog.length - okCount}`);
console.log(`[reply] 明细：${path.relative(ROOT, logFile)}`);
