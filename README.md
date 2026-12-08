# BOSS 直聘招聘自动化 · BOSS Zhipin Recruiting Automation

把「筛选候选人 → 主动打招呼 → 引导加微信」这条 HR 日常链路做成一条命令。

底座是 [`@joohw/boss-cli`](https://www.npmjs.com/package/@joohw/boss-cli)（GPL-3.0）—— 用 CDP 驱动**本机 Chrome**、复用你自己的登录态，数据只落本地 `~/.boss-cli/`，不经任何第三方服务器。

![Node](https://img.shields.io/badge/node-%3E%3D18-339933) ![Status](https://img.shields.io/badge/status-自用%20%2F%20personal%20use-orange)

**关键词**：BOSS直聘自动化 · BOSS直聘打招呼脚本 · 招聘自动化 · 候选人筛选 · HR 工具 · 招聘提效 · BOSS Zhipin automation · recruiting automation · talent acquisition · browser automation

---

## 目录

- [为什么值得一看](#为什么值得一看)
- [三条铁律](#三条铁律)
- [日常用法](#日常用法)
- [保活](#保活)
- [命令映射](#命令映射)
- [前置准备清单](#前置准备清单)
- [实测记录](#实测记录)
- [常见问题 FAQ](#常见问题-faq)
- [免责声明](#免责声明)

---

## 为什么值得一看

- **不做违规的事**：只调用平台官方「交换微信」，永不代发微信号 —— 平台明确说过这条会被封
- **不白烧额度**：扫描和筛选是纯只读的，`dry-run` 可以随便跑；只有加 `--send` 才消耗打招呼次数
- **三样刹车都在**：单轮上限、25–70 秒随机间隔、连续失败熔断
- **两层去重**：页面内重复（推荐页会把同一个人渲染两次，实测 30 条只有 15 人）+ 跨天重复（本地状态库）
- **坑都写下来了**：登录态不跨 Chrome 重启、冷启动 7 分钟被 CLI 误判成「浏览器崩溃」—— 这些不看文档要花一晚上

---

## 三条铁律

### 1. 加微信只能走平台官方「交换微信」，绝不发微信号

BOSS 官方治理公告原文：

> 「该招聘者高频索要求职者微信，**但并非通过平台交换功能**，而是通过隐晦方式引导求职者至站外沟通，相关账号已被平台处置。」

平台明确表示能识别「**发图片、拼音或变体词暗示微信号**」这类花招。力度参考：2026-03 单月封禁 **1.3 万个**引流账号，其中**约 90% 在求职者举报前就被 AI 主动拦截**。

**风控看的是行为模式，不看你动机是不是真心招聘。** 只要脚本高频发微信号，一样命中。

⇒ 自动化只做 **`boss action wechat`（发起官方交换微信请求）**，永不替人「发微信号」。

### 2. 限速：单轮上限 + 随机间隔

打招呼**要消耗额度**（官方 help 原话："会消耗打招呼次数且单次成本较高"）。默认：单轮 ≤ 5 人、相邻间隔随机 25–70 秒。

### 3. 去重

两个层面都要去重：

- **页面内重复**：BOSS 推荐页会把同一个人渲染两次（实测 30 条 → 实际 15 人）
- **跨天重复**：`state/greeted.json` 记录已打过招呼的人，绝不重复打扰

---

## 日常用法

首次使用先准备配置（`config.json` 含业务信息，不进仓库）：

```bash
cp config.example.json config.json
# 然后编辑 config.json，填上你的岗位关键字
```

```bash
cd boss-hire

# 1) 扫描 + 筛选（只读，不消耗任何额度，可以反复跑）
node scripts/scan.mjs

# 2) 看名单（dry-run，不消耗）
node scripts/greet.mjs

# 3) 真发
node scripts/greet.mjs --send              # 受 config.greet.perRunLimit 限制
node scripts/greet.mjs --send --limit 10   # 临时改本次上限
```

筛选条件和上限都在 **`config.json`** 里改，不用动代码：

```jsonc
{
  "jobKeyword": "你的岗位关键字",     // 对应 BOSS 岗位下拉里的名称
  "filters": {
    "expectKeywords": [],            // 期望岗位要命中任一关键词；留空 = 不过滤
    "cityKeywords": [],              // 期望城市要命中任一；留空 = 不过滤
    "excludeContacted": true         // 排除聊天列表里已联系过的人
  },
  "greet": {
    "perRunLimit": 5,                // 单次最多打几个
    "delayMinMs": 25000,             // 相邻两人最小间隔
    "delayMaxMs": 70000,             // 相邻两人最大间隔
    "maxConsecutiveFailures": 3      // 连续失败这么多次就熔断
  }
}
```

产出目录：

```
state/
├── last-scan.json     # 最近一次扫描的完整结果（含被排除的人及原因）
├── greeted.json       # 打招呼状态库（按岗位分组，note: ok / failed）
└── runs/              # 每次运行的明细日志，含 boss-cli 的完整原始输出
```

---

## 保活

> 这是整套东西**最脆弱的一环**，踩过的坑务必记住。

### 关键认知

1. `boss login` **会立即返回**（CLI 原文："本命令已同步结束并立即返回"），它拉起的 Chrome 用固定 profile（`~/.boss-cli/.cache/browser-data`）和固定 CDP 端口 **53470**。
2. 实测：login 进程退出、或 Agent 会话结束后，Chrome 会被一并清理 ⇒ CDP 变 `000` ⇒ 所有命令失效。**靠"别关窗口"撑不住。**
3. **登录态只在 profile 里，Chrome 重开后通常还在**——实测多次重启后页面仍在推荐页，不用重新扫码。只有页面回到 `zhipin.com/web/user/` 才是真掉了登录态。
4. Chrome 冷启动对这个 profile 要几分钟，CLI 的等待超时更短 ⇒ 可能报「就绪前退出」或 `Waiting failed`。**等一下再用，别反复重试。**

### 自动保活（推荐，跨会话）

用 Windows 任务计划程序每 15 分钟检测一次 CDP，不通就自动拉起——**由 Windows 启动，不依赖任何 Agent 会话**：

```powershell
# 一次性安装（右键用 PowerShell 运行，或下面这条）
powershell -ExecutionPolicy Bypass -File scripts/install-keepalive-task.ps1
```

- 任务名 `BOSS-Hire-KeepAlive`，每 15 分钟跑 `scripts/daemon-check.mjs`
- 守护脚本做「检测 → 拉起 → 验收」：CDP 通 + 页面在 BOSS 已登录区才算成功
- 日志：`state/daemon.log`（自动裁剪到 500 行）
- 验证任务状态：`Get-ScheduledTaskInfo -TaskName BOSS-Hire-KeepAlive`

同一个安装脚本还会注册 **`BOSS-Hire-AutoReply`（每小时自动回复未读）**：

- 跑 `scripts/auto-reply-hourly.mjs` → 先查登录态 → 再跑 `auto-reply.mjs --send`
- 内置按消息去重、跳过词、限速、熔断——同一条消息不会重复回
- 日志：`state/auto-reply-hourly.log`（裁剪到 300 行）
- 手动触发：`Start-ScheduledTask -TaskName BOSS-Hire-AutoReply`

手动拉起（临时用）：

```bash
node scripts/keepalive.mjs   # 用 boss-cli 原生参数启动，断开 CDP 后独立常驻
```

### 排查三连（git-bash）

```bash
# 端口是否就绪（200 = 好了，000 = Chrome 没在跑）
curl -s --noproxy '*' -m 5 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:53470/json/version

# 当前停在哪个页面（login 页 = 掉登录态；recommend/chat 页 = 正常）
curl -s --noproxy '*' http://127.0.0.1:53470/json/list | grep -o '"url": *"[^"]*"'
```

```powershell
# 查进程
Get-CimInstance Win32_Process -Filter "name='chrome.exe'" | Where-Object { $_.CommandLine -like '*boss-cli*' }
```

**遇到会话锁**（报 `Boss session is busy ... Lock owner: unknown`）：说明有残留锁，
删掉 `C:\Users\PC\.boss-cli\.cache\session.lock` 再重试（确认没有正在跑的 boss-cli 进程后再删）。

---

## 命令映射

`boss-cli` 原生能力一览（本项目只是在其上做编排）：

| 流程步骤 | 命令 | 说明 |
| --- | --- | --- |
| 登录 | `boss login` | 打开登录页，人工扫码；**命令会保持浏览器常驻** |
| 读推荐牛人 | `boss recommend [岗位关键字]` | 进推荐页并读取列表，**不消耗打招呼次数** |
| 常规搜索 | `boss search [关键词]` | 搜索牛人 |
| 深度搜索 | `boss deep-search --core <要求> [--bonus <加分项>] [--match]` | 只有 `--match` 才点「立即匹配」，**会消耗当日匹配次数** |
| **打招呼** | `boss greet <姓名> [--job <岗位>]` | ⚠️ **只对"当前所在页面"生效，不自动跳转** —— 必须先 `recommend` / `deep-search` 进页面。**消耗额度** |
| 查看会话 | `boss list [--unread]` | 聊天列表 |
| 打开会话 | `boss chat <姓名> [--index <序号>] [--unread] [--strict]` | 同名候选人用 `--index` 定位 |
| 发消息 | `boss send --text "..."` | 向当前会话发送 |
| **交换微信** | `boss action wechat` | 走平台官方交换微信（需先打开该候选人会话） |
| 索要简历 | `boss action resume` / `request-attachment-resume` | 后者是工具栏「求简历」，**需双方各至少发过一条消息** |
| 不合适 / 备注 | `boss action not-fit` / `boss action remark --remark "..."` | |
| 简历预览 | `boss preview <姓名>` | **平台限制每日查看次数** |
| 职位 | `boss positions` / `boss jd <名称>` | `positions` 目前报错「进入职位页失败」，待排查 |

**打招呼成功的标志**：输出里出现 `已对 <姓名> 点击"打招呼"。`
**注意**：打招呼后，推荐页上那个人的状态**仍是「可打招呼」**（实测），所以**不能靠页面状态去重，必须靠自己的状态库**。

---

## 前置准备清单

人工完成，脚本替不了：

- [ ] 可登录的 **BOSS 直聘企业端（B 端）** 账号
- [ ] 设置 → 账号与安全 → **绑定本人实名微信**（否则交换微信功能不可用）
- [ ] 开启「**简历交换请求提醒**」
- [ ] APP 版本 **≥ 12.80**
- [ ] 聊天窗口能看到「换微信」入口

---

## 实测记录

**测试岗位：某教育类岗位**

- 推荐列表 30 条 → 去重后 **15 人**（每人重复 2 次）
- 候选人画像：应届本科为主，教育相关专业
- 聊天列表已有 42 人（自动排重）
- 打招呼链路验证通过（具体人选已脱敏）

**待办**

- [ ] 核实打招呼是否有每日额度上限、上限多少
- [ ] 跑通「交换微信」环节（`boss action wechat`），确认账号是否满足前置条件
- [ ] 核实筛选条件是否需要收紧（目前 `expectKeywords` / `cityKeywords` 为空，等于不筛）
- [ ] 解决保活问题：避免 Chrome 关闭导致每次都要重新扫码

---

## 常见问题 FAQ

**Q：这算不算爬虫？会不会被封号？**

它不伪造请求、不绕验证码，只是用 CDP 操作**你自己已登录的浏览器**，行为和你手动点是一样的。风险不在"技术手段"，在**频率和话术**——所以本项目默认限速、去重、只走官方交换微信。即便如此，平台规则会变，**不提供任何"绝对安全"的承诺**，请自行评估。

**Q：为什么每次都要重新扫码？**

登录态不跨 Chrome 重启（见「保活」）。那个常驻 Chrome 窗口别关就行。

**Q：报「浏览器进程在就绪前退出（代码 21）」是崩了吗？**

不是。冷启动要 ~7 分钟，比 CLI 的等待超时更长。等几分钟再敲命令。

**Q：需要什么账号？**

BOSS 直聘**企业端（B 端）**，且要绑定本人实名微信，否则「交换微信」用不了。

**Q：能不能帮我自动发微信号 / 手机号给候选人？**

不做，而且不建议。平台能识别图片、拼音、变体词，命中就是封号。这条链路只走官方「交换微信」。

**Q：Mac / Linux 能用吗？**

底层是 CDP 驱动本机 Chrome，原理上跨平台；但本项目的脚本与排查命令**只在 Windows 11 上实测过**，其他系统需要自己调路径。

**Q：能不能改成自动回复、自动约面？**

可以，`boss-cli` 有 `list` / `chat` / `send` 等原子命令，在上面加编排即可。但自动回复同样受"行为模式"风控约束，建议只做**人在环**的辅助（生成草稿、人工确认发送）。

---

## 免责声明

- 本项目为**个人招聘工作流的效率工具**，仅供学习与自用。
- 使用者需自行遵守 [BOSS 直聘用户协议](https://www.zhipin.com/) 及相关法律法规（含《个人信息保护法》对候选人简历信息的处理要求）。
- 因使用本工具导致的账号处置、数据合规等问题，由使用者自行承担。
- 依赖 `@joohw/boss-cli` 为 **GPL-3.0**：内部自用无碍；**对外分发或集成进闭源产品需评估 GPL 开源义务**。
