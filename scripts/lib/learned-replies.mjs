/**
 * AI 学习话术库：保存「话术用不上时由 AI 生成、并验证有效」的回复。
 * 独立文件，不碰 config.json；按关键词/意图匹配，命中即复用，不再问 AI。
 *
 * 文件：state/learned-replies.json
 * 结构：
 * {
 *   "rules": [
 *     { "keywords": ["几点上班","工作时间"],
 *       "intent": "问工作时间",
 *       "reply": "...",
 *       "source": "ai",
 *       "createdAt": "...", "usedCount": 3 }
     ]
 * }
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './boss.mjs';

export const LEARNED_FILE = path.join(ROOT, 'state', 'learned-replies.json');
const MAX_RULES = 100; // 防止无限膨胀

const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();

export function loadLearned() {
  try {
    const data = JSON.parse(fs.readFileSync(LEARNED_FILE, 'utf8'));
    return Array.isArray(data.rules) ? data.rules : [];
  } catch {
    return [];
  }
}

/** 按关键词匹配沉淀话术：对方消息包含任一关键词即命中；返回 {rule, reply} 或 null */
export function matchLearned(message, rules = loadLearned()) {
  const text = norm(message);
  if (!text) return null;
  // 命中多的优先，避免泛词抢答；同分按 usedCount 高的优先
  let best = null;
  let bestScore = 0;
  for (const rule of rules) {
    const kws = (rule.keywords ?? []).map(norm).filter((w) => w.length >= 2);
    if (!kws.length) continue;
    const hit = kws.filter((w) => text.includes(w)).length;
    if (!hit) continue;
    const score = hit * 100 + Number(rule.usedCount ?? 0);
    if (score > bestScore) {
      best = rule;
      bestScore = score;
    }
  }
  return best ? { rule: best, reply: best.reply } : null;
}

/** 沉淀一条 AI 回复；同意图（关键词重合）则更新，否则新增。 */
export function learnReply({ keywords = [], intent = '', reply = '' } = {}) {
  if (!reply.trim()) return { ok: false, reason: 'empty reply' };
  const rules = loadLearned();
  const kws = [...new Set(keywords.map((k) => String(k).trim()).filter(Boolean))].slice(0, 8);
  if (!kws.length) return { ok: false, reason: 'no keywords' };

  const nk = kws.map(norm);
  const idx = rules.findIndex((r) => {
    const rk = (r.keywords ?? []).map(norm);
    return rk.some((w) => nk.includes(w));
  });
  if (idx >= 0) {
    rules[idx] = {
      ...rules[idx],
      keywords: kws,
      intent: intent || rules[idx].intent,
      reply: reply.trim(),
      source: 'ai',
      updatedAt: new Date().toISOString(),
    };
  } else {
    rules.push({
      keywords: kws,
      intent,
      reply: reply.trim(),
      source: 'ai',
      usedCount: 0,
      createdAt: new Date().toISOString(),
    });
  }
  const trimmed = rules.slice(-MAX_RULES);
  fs.mkdirSync(path.dirname(LEARNED_FILE), { recursive: true });
  fs.writeFileSync(LEARNED_FILE, JSON.stringify({ rules: trimmed }, null, 2), 'utf8');
  return { ok: true, count: trimmed.length };
}

/** 命中沉淀话术后累加使用次数 */
export function bumpUsed(keywords = []) {
  const rules = loadLearned();
  const nk = keywords.map(norm);
  const hit = rules.find((r) => (r.keywords ?? []).map(norm).some((w) => nk.includes(w)));
  if (!hit) return;
  hit.usedCount = Number(hit.usedCount ?? 0) + 1;
  fs.writeFileSync(LEARNED_FILE, JSON.stringify({ rules }, null, 2), 'utf8');
}
