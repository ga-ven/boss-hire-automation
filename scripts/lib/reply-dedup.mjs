/**
 * 回复判重辅助：区分「候选人真的发了新消息」和「列表预览变了我方消息」。
 *
 * 重复发送的成因：
 *   `list --unread` 每行预览是会话最后一条消息摘要，可能是我方刚发出的婉拒/引导话术，
 *   并带 [已读]/[送达] 标记以及易变的「姓名 + 岗位 + 时间」前缀。
 *   旧逻辑把这条预览和上次保存的「候选人消息」直接比对，一旦我方发过消息，
 *   下一轮就会误判为「对方发了新消息」，于是同一句话被反复发送（如卓俊林 12-25 01:03 / 09:30）。
 *
 * 两层防护：
 *   1. 预览归一化 + 识别「我方消息/系统播报」→ 打开会话前就拦掉绝大多数重复；
 *   2. 打开会话后，以 boss chat 带发送者角色的 [candidate] / [you] 行做权威判定：
 *      最近一条对话不是候选人发的，或候选人最新消息与上次相同 → 一律跳过。
 */

/** 已终结状态：这些状态只要对方没有新消息就不能再发 */
export const DONE_NOTES = new Set(['ok', 'rejected', 'skipped_industry', 'skipped']);

/** 是否属于已终结记录（婉拒没真正发出的不算，允许下一轮重试） */
export function isTerminalRecord(rec) {
  if (!rec || !DONE_NOTES.has(rec.note)) return false;
  if (rec.note === 'rejected' && rec.sentOk === false) return false;
  return true;
}

const READ_MARKER = /\[(?:已读|送达|已发送|未读|失败)\]/g;
const PREFIX_TIME = /^(?:(?:昨天|今天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}:\d{2})\s*)+/;
const NAME_JOB_PREFIX = /^\S+\s+\S*(?:老师|教师|家教)\s+/;

/**
 * 归一化消息文本，剥掉易变前缀与发送状态标记，只保留消息正文用于比对。
 * @param {string} s 原始文本
 * @param {string} name 候选人姓名（用于精确剥离「姓名 + 岗位」前缀）
 */
export function normalizeMsg(s, name = '') {
  let t = String(s ?? '').replace(READ_MARKER, '');
  t = t.replace(PREFIX_TIME, '');
  const n = String(name ?? '').trim();
  if (n) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`^${esc}\\s+\\S+\\s+`), '');
  }
  t = t.replace(NAME_JOB_PREFIX, '');
  return t.replace(/\s+/g, '');
}

/**
 * 判断未读列表预览是不是「我方发出的消息」或「系统播报」，而非候选人新消息。
 * 我方发出的消息在列表里通常带 [已读]/[送达]，且内容会与 rec.reply 一致。
 */
export function isSystemOrOwnPreview(msg, rec = {}) {
  const raw = String(msg ?? '');
  if (/\[(?:已读|送达)\]/.test(raw)) return true;
  if (/的微信号[:：]|请求交换微信已发送|对方想发送附件简历|沟通的职位|已交换微信/.test(raw)) return true;
  const now = normalizeMsg(raw, rec.name ?? '');
  if (!now) return true;
  const sent = [rec.reply, rec.lastReply]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => normalizeMsg(x, rec.name ?? ''));
  return sent.some((s) => s && (now === s || now.includes(s)));
}

/**
 * 从 boss chat 输出里取最后一条真实对话消息（忽略 [system] 与简历头部字段）。
 * boss-cli 格式为 `[candidate] 昨天 14:03 消息正文` / `[you] 14:05 消息正文`。
 * @returns {{role:'candidate'|'you', text:string}|null}
 */
export function lastChatMessage(chatText = '') {
  let last = null;
  for (const line of String(chatText ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*\[(candidate|you)\]\s*(.*)$/i);
    if (!m) continue;
    const role = m[1].toLowerCase();
    const text = m[2]
      .replace(/^(?:(?:昨天|今天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{4}[-/]\d{1,2}[-/]\d{1,2})\s*)?/, '')
      .replace(/^\d{1,2}:\d{2}\s*/, '')
      .trim();
    last = { role, text };
  }
  return last;
}

/**
 * 打开会话后的权威判重。
 * @param {string} chatText boss chat 输出
 * @param {object} rec 状态库中该 dataId 的记录
 * @param {string} name 候选人姓名
 * @returns {{hasNew:boolean, reason:string, last:object|null}}
 */
export function hasNewCandidateMessage(chatText, rec = {}, name = '') {
  const last = lastChatMessage(chatText);
  if (!last) return { hasNew: false, reason: '会话中读不到 [candidate]/[you] 消息行', last: null };
  // 最近一条是我方发的：对已终结的人，说明对方没再说话，绝不再发。
  // 仅上一轮发送/打开失败（未真正发出）时允许重试。
  if (last.role === 'you') {
    if (isTerminalRecord(rec)) {
      return { hasNew: false, reason: '最近一条是我方消息，候选人无新消息', last };
    }
    return { hasNew: true, reason: '最近一条是我方消息，但上轮未终结，允许重试', last };
  }
  const who = name || rec.name || '';
  const now = normalizeMsg(last.text, who);
  const prev = normalizeMsg(rec.lastCandidateMessage || rec.lastMessage, who);
  if (prev && now === prev) {
    return { hasNew: false, reason: '候选人最新消息与上次处理相同', last };
  }
  if (!prev && isSystemOrOwnPreview(last.text, rec)) {
    return { hasNew: false, reason: '消息与我方话术相同', last };
  }
  return { hasNew: true, reason: '候选人发了新消息', last };
}
