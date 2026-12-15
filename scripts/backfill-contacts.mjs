/**
 * 扫描全部聊天会话，把交换过微信的应聘者落表（姓名/微信号/个人信息），
 * 按「微信号出现的那天」归档到对应日期的 sheet。
 *
 * 数据来源：boss list 的全部会话 → 逐个 boss chat 读聊天记录。
 * 只读取，不发送消息、不消耗打招呼额度。
 *
 * 用法：node scripts/backfill-contacts.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { boss, ROOT } from './lib/boss.mjs';
import { exportContactsXlsx, localDate } from './contacts.mjs';

const STORE = path.join(ROOT, 'state', 'contacts.json');

/** 解析 boss list 的候选人姓名 */
function parseNames(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*\d+\.\s*(.+?)\s*｜/);
    if (m) names.push(m[1].trim());
  }
  return names;
}

/** 从聊天记录里找微信号 + 它出现的日期；平台打码(*****)跳过 */
function parseWechatWithDate(text) {
  const re = /(?:(\d{2})-(\d{2})\s+)?(\d{2}):(\d{2})\s+[^\r\n]*?的微信号[:：]\s*([A-Za-z0-9_-]{4,40})/g;
  let m, result = null;
  while ((m = re.exec(text))) {
    const wechat = m[5];
    if (/^\*{3,}$/.test(wechat)) continue;
    const year = new Date().getFullYear();
    const date = m[1] && m[2] ? `${year}-${m[1]}-${m[2]}` : localDate();
    result = { wechat, date, at: `${m[3]}:${m[4]}` };
  }
  return result;
}

/** 解析人才摘要 */
function parseProfile(text) {
  const grab = (re) => { const m = text.match(re); return m ? m[1].trim() : ''; };
  const basic = grab(/基本信息[:：]\s*([^\r\n]+)/);
  const expect = grab(/期望[:：]\s*([^\r\n]+)/);
  const job = grab(/沟通职位[:：]\s*([^\r\n]+)/);
  return { info: [basic, expect].filter(Boolean).join('｜'), job: job || undefined };
}

/** 按指定日期写入，同名合并，空值不覆盖 */
function writeOnDate(fields, date) {
  const all = fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : {};
  const list = all[date] ??= [];
  let rec = list.find((x) => x.name === fields.name);
  if (!rec) { rec = { name: fields.name }; list.push(rec); }
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    rec[k] = v;
  }
  rec.updatedAt = new Date().toISOString();
  fs.writeFileSync(STORE, JSON.stringify(all, null, 2), 'utf8');
}

// 1. 读出全部会话姓名
const list = boss(['list'], { timeoutMs: 240_000 });
const names = parseNames(list.text);
console.log(`[backfill] 聊天列表共 ${names.length} 人，开始逐个扫描…`);

let withWechat = 0, noWechat = 0, skipped = 0;
for (const name of names) {
  const r = boss(['chat', name], { timeoutMs: 240_000 });
  if (!/成功进入候选人聊天/.test(r.text)) {
    console.log(`[backfill] ⚠️ ${name}：无法打开，跳过`);
    skipped++;
    continue;
  }
  const wx = parseWechatWithDate(r.text);
  const profile = parseProfile(r.text);
  if (!wx) {
    console.log(`[backfill] - ${name}：无可用微信号（打码或未交换）`);
    noWechat++;
    continue;
  }
  writeOnDate({
    name,
    wechat: wx.wechat,
    job: profile.job || '教师',
    info: profile.info,
    note: `微信交换于 ${wx.date} ${wx.at}`,
  }, wx.date);
  console.log(`[backfill] ✅ ${name}｜${wx.wechat}｜${wx.date} ${wx.at}｜${profile.info.slice(0, 50)}`);
  withWechat++;
}

const x = exportContactsXlsx();
console.log(`[backfill] 完成：有微信 ${withWechat}，无微信 ${noWechat}，跳过 ${skipped}`);
console.log(`[backfill] Excel：${x.file}｜sheets: ${x.sheets.join(', ')}`);
