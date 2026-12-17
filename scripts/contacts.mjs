/**
 * 应聘者联系方式记录 + Excel 导出。
 *
 * 数据来源：
 *   - greet-live.mjs 打招呼成功时记一条（source=greet）；
 *   - auto-reply.mjs 打开会话时从 boss chat 输出里提取微信号（source=reply），
 *     按姓名合并到同一条记录。
 *
 * 落盘：
 *   state/contacts.json  — 按日期（Asia/Shanghai）分组的原始记录
 *   state/应聘者微信号.xlsx  — 按交换日期归档，每个日期一个 sheet，sheet 名即日期
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';
import { ROOT } from './lib/boss.mjs';

const STORE = path.join(ROOT, 'state', 'contacts.json');
const REPLIED = path.join(ROOT, 'state', 'replied.json');
const XLSX_FILE = path.join(ROOT, 'state', '应聘者微信号.xlsx');

/** 北京时间 YYYY-MM-DD（不能用 UTC，凌晨跑会差一天） */
export function localDate(d = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

/**
 * 剔除候选人消息开头的「姓名 + 沟通岗位」前缀（列表页拼出来的），只留正文。
 * 用「岗位词前后都有空格」锚定，正文里「老师您好」这类没有空格的表述不会被误伤。
 * 兼容英文姓名带空格（如 "Feng Zhiyin 家庭老师 ..."）与易变的时间前缀。
 */
function cleanCandidateMessage(text = '') {
  let s = String(text).replace(/\s+/g, ' ').trim();
  s = s.replace(/^(?:昨天|今天|前天|星期[一二三四五六日天]|周[一二三四五六日天])\s*/, '');
  s = s.replace(/^\d{1,2}:\d{2}\s*/, '');
  s = s.replace(/^\d{1,2}月\d{1,2}日\s*/, '');
  s = s.replace(/^.+?\s+(?:家庭老师|家庭教师|家教老师|教师|老师|家教)\s+/, '');
  return s.trim();
}

/** 北京时间 YYYY-MM-DD HH:mm（把 ISO 时间戳转成可读的本地时间） */
function localDatetime(iso = '') {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = localDate(d);
  const hm = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
  return `${day} ${hm}`;
}

/**
 * 从 boss chat 文本解析候选人期望城市：
 *   「期望: 阳江 · 教师 面议」→ 阳江；「期望: 广州 & 清远 · 主持人」→ 广州（多城市取第一个）
 * 用于 reply 来源落表（这类人 job 为空、岗位城市未知），地区改按期望城市填。
 */
export function expectCityFromText(text = '') {
  const m = String(text).match(/期望[:：]\s*([^\r\n·•]+?)\s*[·•]/);
  if (!m) return '';
  return m[1].trim().split(/[&＆、,，/]/)[0].trim();
}

/** 从 boss chat 文本里提取微信号；跳过平台打码的 ***** */
export function extractWechat(text = '') {
  const patterns = [
    /([^\s:：]{1,20})的微信号[:：]\s*([A-Za-z0-9_-]{4,40})/g,
    /微信号[:：]\s*([A-Za-z0-9_-]{4,40})/g,
  ];
  let found = '';
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      const v = m[m.length - 1];
      if (/^\*{3,}$/.test(v)) continue; // 打码
      found = v;
    }
    if (found) break;
  }
  return found;
}

function readStore() {
  return fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : {};
}

/** 记录/合并一位应聘者；空值不覆盖已有值 */
export function recordContact(fields = {}) {
  if (!fields.name) return null;
  const all = readStore();
  const day = localDate();
  const list = all[day] ??= [];
  let rec = list.find((x) => x.name === fields.name);
  if (!rec) {
    rec = { name: fields.name };
    list.push(rec);
  }
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    rec[k] = v;
  }
  rec.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(all, null, 2), 'utf8');
  return rec;
}

/** 从老数据的 info「基本信息｜湛江 · 行政 6-10K」里取期望工作地区（｜后、·前那段） */
export function expectCityFromInfo(info = '') {
  const m = String(info).match(/｜\s*([^·|]+?)\s*·/);
  return m ? m[1].trim() : '';
}

/** 期望工作地区：新数据用 expectCity，老数据从 info 解析 */
export function expectRegion(rec = {}) {
  if (rec.expectCity) return String(rec.expectCity).trim();
  return expectCityFromInfo(rec.info);
}

/** 应聘岗位：只留岗位名，去掉「_ 湛江 5-6K」这类城市+薪资后缀（用户要求不出现湛江） */
export function applyJobPlain(rec = {}, defaultApplyJob = '') {
  let job = String(rec.job ?? '').replace(/\s+/g, ' ').trim();
  if (!job) job = String(defaultApplyJob ?? '').replace(/\s+/g, ' ').trim();
  if (job.includes('_')) job = job.split('_')[0].trim();
  return job;
}

// 表头 = Excel 里的筛选按钮。「期望工作地区」放最前方便按城市筛。
const HEADERS = ['序号', '姓名', '微信号', '期望工作地区', '应聘岗位', '岗位', '个人信息', '说话人ID', '打招呼时间', '最近回复时间', '备注'];
const WIDTHS = [6, 14, 22, 16, 14, 24, 60, 16, 22, 22, 24];

// 非教育类候选人单独一张 sheet：谁 / 干嘛的（期望岗位）/ 为什么被跳过。
// 数据来自 replied.json 里 note=skipped_industry（旧版直接跳过）或 rejected（已发婉拒）的记录。
const SKIPPED_SHEET = '非教育类候选人';
const SKIPPED_HEADERS = ['序号', '姓名', '期望岗位（干嘛的）', '候选人消息', '处理结果', '跳过原因', '已发婉拒话术', '说话人ID', '处理时间'];
const SKIPPED_WIDTHS = [6, 14, 26, 60, 14, 46, 60, 18, 20];

/** 从 replied.json 提取非教育类（行业筛选未通过）候选人，按处理时间倒序 */
function skippedRows() {
  if (!fs.existsSync(REPLIED)) return [];
  let replied;
  try { replied = JSON.parse(fs.readFileSync(REPLIED, 'utf8')); } catch { return []; }
  const rows = Object.entries(replied)
    .filter(([, v]) => v && (v.note === 'skipped_industry' || v.note === 'rejected'))
    .map(([dataId, v]) => ({
      dataId,
      name: v.name ?? '',
      expectJob: v.expectJob ?? '',
      lastMessage: cleanCandidateMessage(v.lastMessage ?? ''),
      note: v.note,
      reason: v.reason ?? '',
      reply: v.reply ?? '',
      sentOk: v.sentOk === true,
      repliedAt: v.repliedAt ?? '',
    }))
    .sort((a, b) => (b.repliedAt || '').localeCompare(a.repliedAt || ''));
  return rows.map((r, i) => [
    i + 1,
    r.name,
    r.expectJob,
    r.lastMessage,
    r.note === 'rejected' ? (r.sentOk ? '已发婉拒' : '婉拒发送失败') : '直接跳过',
    r.reason,
    r.reply,
    r.dataId,
    localDatetime(r.repliedAt),
  ]);
}

/** 把 contacts.json 导出为 xlsx，每个日期一个 sheet；outFile 可指定输出路径（默认正式文件） */
export function exportContactsXlsx(outFile = XLSX_FILE) {
  const all = readStore();
  const wb = XLSX.utils.book_new();
  const days = Object.keys(all).sort();

  // 应聘岗位缺值时，从配置里的默认岗位取岗位名（只取岗位名，不带城市）
  let defaultApplyJob = '';
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    defaultApplyJob = cfg.jobs?.defaultApplyJob ?? '';
  } catch { /* ignore */ }

  const addSheet = (day, rows) => {
    const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...rows]);
    ws['!cols'] = WIDTHS.map((wch) => ({ wch }));
    // 表头筛选：整张表加筛选按钮，「期望工作地区」列可直接下拉选湛江/江门等
    if (rows.length > 0) {
      ws['!autofilter'] = { ref: `A1:${XLSX.utils.encode_col(HEADERS.length - 1)}${rows.length + 1}` };
    }
    XLSX.utils.book_append_sheet(wb, ws, day);
  };
  if (days.length === 0) {
    addSheet(localDate(), []);
  } else {
    for (const day of days) {
      const rows = (all[day] ?? []).map((r, i) => {
        return [
          i + 1, r.name ?? '', r.wechat ?? '', expectRegion(r), applyJobPlain(r, defaultApplyJob), r.job ?? '', r.info ?? '',
          r.dataId ?? '', r.greetedAt ?? '', r.repliedAt ?? '', r.note ?? '',
        ];
      });
      addSheet(day, rows);
    }
  }

  // 非教育类候选人单独一张 sheet（谁 / 干嘛的 / 为什么跳过），始终生成，哪怕为空。
  const skipped = skippedRows();
  const wsSkip = XLSX.utils.aoa_to_sheet([SKIPPED_HEADERS, ...skipped]);
  wsSkip['!cols'] = SKIPPED_WIDTHS.map((wch) => ({ wch }));
  if (skipped.length > 0) {
    wsSkip['!autofilter'] = { ref: `A1:${XLSX.utils.encode_col(SKIPPED_HEADERS.length - 1)}${skipped.length + 1}` };
  }
  XLSX.utils.book_append_sheet(wb, wsSkip, SKIPPED_SHEET);

  XLSX.writeFile(wb, outFile);
  const sheets = days.length ? days : [localDate()];
  return { file: outFile, sheets, skippedCount: skipped.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = exportContactsXlsx();
  console.log(`[contacts] 已导出 ${r.file}`);
  console.log(`[contacts] sheets: ${r.sheets.join(', ')}`);
}
