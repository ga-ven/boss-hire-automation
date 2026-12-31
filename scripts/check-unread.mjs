/**
 * 只读诊断：通过 CDP 查看当前 BOSS 聊天列表与未读徽标，不点击、不发消息、不占 session.lock。
 * 用法：node scripts/check-unread.mjs
 */
const PORT = 53470;
const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = pages.find((p) => p.url?.includes('zhipin.com'));
if (!page) { console.log('未找到 BOSS 页面'); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pend = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) {
    const { res, rej } = pend.get(m.id);
    pend.delete(m.id);
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
  }
};
await new Promise((r) => { ws.onopen = r; });
const ev = async (expr) => {
  const r = await new Promise((res, rej) => {
    const i = ++id;
    pend.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
  });
  return r.result?.value;
};
const info = await ev(`(() => {
  const items = [...document.querySelectorAll('.geek-item[data-id]')].map(el => ({
    id: el.getAttribute('data-id'),
    text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
    badge: (el.querySelector('[class*=badge], [class*=unread], .num')?.textContent || '').trim()
  }));
  return { total: items.length, unread: items.filter(x => x.badge), items };
})()`);
console.log(`会话行总数 ${info.total}，带未读徽标 ${info.unread.length}`);
if (info.unread.length) {
  console.log('--- 未读 ---');
  for (const x of info.unread) console.log(`${x.badge} | ${x.id} | ${x.text}`);
}
console.log('--- 全部会话行（前 45）---');
for (const x of info.items.slice(0, 45)) console.log(`${x.badge ? '[未读' + x.badge + ']' : '[已读]'} ${x.id} | ${x.text}`);
ws.close();
