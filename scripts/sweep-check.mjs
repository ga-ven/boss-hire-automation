/**
 * 只读体检：扫描今天的会话，找出「对方发了消息、我方没回复 / 没发起交换微信」的人。
 * 不发任何消息，只输出诊断 JSON 到 stdout，并写 state/sweep-report.json。
 *
 * 判定标准（逐会话读完整聊天）：
 *   - wechatState: exchanged(有微信号/已交换) | requested(请求已发送) | none(未发起)
 *   - lastFrom: candidate(最后是对方消息) | me(最后是我方) | system
 *   - 需要处理 = wechatState==='none' 且 最后一条有效消息来自 candidate 且并非跳过词
 *   - 已交换/已发起申请但对方没通过：不算遗漏（按铁律不重复发起）
 */
import fs from 'node:fs';
import path from 'node:path';
import { boss, ROOT } from './lib/boss.mjs';

const STATE_DIR = path.join(ROOT, 'state');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const SKIP_WORDS = cfg.autoReply?.skipKeywords ?? [];
const LIMIT = 60;

// 今日会话候选：从 boss list 取全部，过滤出今天有时间的（含未读）
const list = boss(['list'], { timeoutMs: 240_000 }).text;
const lines = list.split(/\r?\n/).filter((l) => /^(\d+)\.\s/.test(l));
const todayPrefix = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD 本地
const candidates = [];
for (const l of lines) {
  const m = l.match(/^\s*\d+\.\s+(.+?)｜/);
  if (!m) continue;
  const name = m[1].trim();
  // 只处理今天时间的（"昨天"/更早跳过），未读的也一定是近期的
  const isToday = /时间:(\d{2}:\d{2})/.test(l);
  const isUnread = /未读:/.test(l);
  if (isToday || isUnread) candidates.push(name);
}
console.log(`[sweep] 今日会话候选 ${candidates.length} 人`);

const report = [];
for (const name of candidates.slice(0, LIMIT)) {
  const chat = boss(['chat', name, '--strict'], { timeoutMs: 240_000 }).text;
  if (/未找到|没有找到|不存在|未匹配/.test(chat) && !/完整聊天消息/.test(chat)) {
    report.push({ name, error: '打开会话失败' });
    continue;
  }
  const msgs = chat.split(/\r?\n/).filter((l) => /^\[(candidate|me|system)\]/.test(l));
  // 交换微信状态（基于完整聊天）
  let wechatState = 'none';
  if (/对方的微信号|微信号[:：]|已交换微信/.test(chat)) wechatState = 'exchanged';
  else if (/请求交换微信已发送/.test(chat)) wechatState = 'requested';
  // 最后一条非 system 消息
  const effective = msgs.filter((l) => !l.startsWith('[system]'));
  const last = effective[effective.length - 1] ?? '';
  const lastFrom = last.startsWith('[candidate]') ? 'candidate' : last.startsWith('[me]') ? 'me' : 'none';
  const lastText = last.replace(/^\[(candidate|me)\]\s*[\d:]+\s*/, '').trim();
  const isSkip = SKIP_WORDS.some((w) => lastText.includes(w));
  const need = wechatState === 'none' && lastFrom === 'candidate' && !isSkip;
  report.push({ name, wechatState, lastFrom, lastText: lastText.slice(0, 60), isSkip, need, msgCount: msgs.length });
  console.log(`  ${need ? '✅需处理' : '  —    '} ${name} | 微信=${wechatState} 最后=${lastFrom} 跳过词=${isSkip} | ${lastText.slice(0, 40)}`);
}

const needList = report.filter((r) => r.need);
fs.writeFileSync(path.join(STATE_DIR, 'sweep-report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(`\n[sweep] 需补处理 ${needList.length} 人: ${needList.map((r) => r.name).join('、') || '无'}`);
console.log(`[sweep] 报告: state/sweep-report.json`);
