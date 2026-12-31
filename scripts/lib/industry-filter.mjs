/**
 * 行业筛选：判断候选人是否为家教/教育行业，决定要不要走官方「交换微信」。
 *
 * 背景：候选人来源五花八门，投的虽是家教岗，但有些人真实期望是行政、销售、后勤等，
 * 不该浪费交换微信的额度。交换微信前先看候选人「期望」岗位：
 *   - 命中教育类关键词 → 通过，照常回复 + 交换微信；
 *   - 未命中（含读不到期望）→ 按配置处理（默认完全跳过：不回复、不换微信、不落表）。
 *
 * 数据源（命中任一即通过）：
 *   1. `boss chat` 输出里的「期望:」字段（候选人真实求职期望）；
 *   2. 候选人自己发的消息正文（[candidate] 行，含打招呼第一句）；
 *   3. 人才摘要里的「近期经历 / 教育经历」条目（2026-12-29 放宽：期望写饮品师，
 *      但简历是「汉语言文学教育」本科、对话也提到初中支教，属于教育背景，不应误拒）。
 * 例如候选人期望写「临床试验」，但打招呼时说「寒假想找一份家教兼职、认真辅导」，
 * 原本会被跳过，现在按第 2 条命中「家教」即通过。
 * 刻意不用的字段：
 *   - 「沟通职位:」——我方挂的岗位，人人都显示「家教老师」，筛不出东西；
 *   - `[you]` 我方话术行——里面的「家教老师」是我方说的，不算候选人提及；
 *   - `[system]` 系统播报行——如「沟通的职位-家庭教师」。
 * `boss preview`（完整在线简历）平台每日限量、且只对推荐页/搜索页的人可用，
 * 对已在聊天会话里的候选人用不了，故不作为数据源。
 *
 * 用法：
 *   import { judgeIndustry, expectJobFromChat } from './lib/industry-filter.mjs';
 *   const result = judgeIndustry(chatText, cfg.autoReply?.industryFilter);
 *   // result = { pass, expectJob, hit, reason, skipped }
 */
import { readConfig } from './boss.mjs';

/** 默认「不合适」婉拒话术；可在 config.json 的 autoReply.industryFilter.rejectReply 覆盖。
 *  铁律：不写死城市（统一广东角度）、不写任何联系方式、不作效果承诺、只婉拒不换微信。 */
export const DEFAULT_REJECT_REPLY =
  '您好～感谢您的关注！不过我们这边目前主要招广东的家教老师岗位，跟您期望的方向可能不太匹配，就不占用您时间啦，祝您求职顺利～';

/** 默认教育类关键词（白名单）；可在 config.json 的 autoReply.industryFilter.educationKeywords 覆盖 */
export const DEFAULT_EDU_KEYWORDS = [
  '教师', '老师', '家教', '家庭老师', '家庭教师', '助教', '培训', '辅导',
  '讲师', '教育', '教学', '幼教', '早教', '学科', '班主任', '校长',
  '语文', '数学', '英语', '物理', '化学', '生物', '历史', '地理', '奥数',
  '音乐', '美术', '体育', '钢琴', '书法', '支教', '师范',
  '小学', '初中', '高中',
];

/**
 * 从 boss chat 文本里提取候选人「期望」岗位那一行。
 * 格式示例：
 *   期望: 湛江 · 数学教师 5-10K   → 湛江 · 数学教师 5-10K
 *   期望: 深圳 教育培训            → 深圳 教育培训
 */
export function expectJobFromChat(text = '') {
  const m = String(text).match(/^期望[:：]\s*(.+?)\s*$/m);
  return m ? m[1].trim() : '';
}

/** 读行业筛选配置，返回规范化后的对象（未配置时给默认值） */
export function industryConfig(cfg = readConfig()) {
  const f = cfg.autoReply?.industryFilter ?? {};
  return {
    enabled: f.enabled !== false, // 默认开启；显式 false 才关闭
    educationKeywords: Array.isArray(f.educationKeywords) && f.educationKeywords.length
      ? f.educationKeywords
      : DEFAULT_EDU_KEYWORDS,
    mode: f.mode ?? 'loose', // loose=期望命中任一教育词即通过；strict=预留
    onMiss: f.onMiss ?? 'reply', // reply=发一条固定婉拒话术（默认）；skip=完全跳过不回复；log-only=只记不动作
    rejectReply: typeof f.rejectReply === 'string' && f.rejectReply.trim()
      ? f.rejectReply.trim()
      : DEFAULT_REJECT_REPLY,
  };
}

/**
 * 从 boss chat 文本里提取候选人自己发的消息正文（只取 [candidate] 行）。
 * 严格排除 [you]（我方话术）、[system]（系统播报/沟通职位）、简历头部字段，
 * 避免把「我方挂的家教岗位」或「我方话术里的家教老师」误判成候选人提及。
 */
export function candidateMessagesFromChat(text = '') {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => /^\s*\[candidate\]/i.test(line))
    .map((line) => line.replace(/^\s*\[candidate\]\s*/i, ''))
    .join('\n');
}

/**
 * 从 boss chat 的人才摘要里提取「近期经历 / 教育经历」条目，用于识别教育背景。
 * 只取编号经历行（如「2. 岭南师范学院 · 汉语言文学教育 · 本科」），
 * 不取「沟通职位:」（我方挂的岗位）与对话正文。
 */
export function resumeExperienceFromChat(text = '') {
  const header = String(text).split(/完整聊天消息[:：]/)[0];
  return header
    .split(/\r?\n/)
    .filter((line) => /^\s*\d+\.\s*/.test(line))
    .map((line) => line.replace(/^\s*\d+\.\s*/, ''))
    .join('\n');
}

/**
 * 判断候选人是否教育行业。
 * 通过条件（任一命中即可）：期望岗位命中教育词 OR 候选人消息正文命中教育词 OR 简历经历命中教育词。
 * @param {string} chatText  boss chat 的完整输出文本
 * @param {object} filterCfg industryConfig() 返回值（可选，不传则读 config）
 * @returns {{pass:boolean, expectJob:string, hit:string, reason:string}}
 *   pass=true 通过；pass=false 应跳过。expectJob/hit/reason 供日志与观察用。
 */
export function judgeIndustry(chatText = '', filterCfg = null) {
  const conf = filterCfg ?? industryConfig();
  const expectJob = expectJobFromChat(chatText);

  // 条件 1：期望岗位命中教育关键词（原逻辑）
  if (expectJob) {
    const hit = conf.educationKeywords.find((k) => expectJob.includes(k));
    if (hit) {
      return { pass: true, expectJob, hit, reason: `期望命中教育关键词「${hit}」` };
    }
  }

  // 条件 2：候选人消息正文（含打招呼）命中教育关键词
  const candMsgs = candidateMessagesFromChat(chatText);
  if (candMsgs) {
    const hit = conf.educationKeywords.find((k) => candMsgs.includes(k));
    if (hit) {
      return { pass: true, expectJob, hit, reason: `候选人消息提及教育关键词「${hit}」`, viaMessage: true };
    }
  }

  // 条件 3：人才摘要里的简历教育/经历命中教育关键词（如师范类院校、教育专业、支教）
  const resume = resumeExperienceFromChat(chatText);
  if (resume) {
    const hit = conf.educationKeywords.find((k) => resume.includes(k));
    if (hit) {
      return { pass: true, expectJob, hit, reason: `简历经历命中教育关键词「${hit}」`, viaResume: true };
    }
  }

  if (!expectJob) {
    return { pass: false, expectJob: '', hit: '', reason: '读不到期望岗位字段，且候选人消息/简历经历未提及教育关键词' };
  }
  return { pass: false, expectJob, hit: '', reason: `期望、候选人消息与简历经历均未命中教育关键词（期望「${expectJob}」）` };
}
