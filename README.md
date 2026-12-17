# BOSS 直聘招聘自动化 · BOSS Zhipin Recruiting Automation

把「筛选候选人 → 主动打招呼 → 引导加微信」这条 HR 日常链路做成一条命令。

底座是 [`@joohw/boss-cli`](https://www.npmjs.com/package/@joohw/boss-cli)（GPL-3.0）—— 用 CDP 驱动**本机 Chrome**、复用你自己的登录态，数据只落本地 `~/.boss-cli/`，不经任何第三方服务器。

![Node](https://img.shields.io/badge/node-%3E%3D22-339933) ![Status](https://img.shields.io/badge/status-自用%20%2F%20personal%20use-orange)

**关键词**：BOSS直聘自动化 · BOSS直聘打招呼脚本 · 招聘自动化 · 候选人筛选 · HR 工具 · 招聘提效 · BOSS Zhipin automation · recruiting automation · talent acquisition · browser automation

---

## 目录

- [为什么值得一看](#为什么值得一看)
- [三条铁律](#三条铁律)
- [日常用法](#日常用法)
- [保活](#保活)
- [命令映射](#命令映射)
- [前置准备清单](#前置准备清单)
- [换电脑 / 迁移到新机器](#换电脑--迁移到新机器)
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
  "jobKeyword": "你的岗位关键字",     // 兼容旧配置；jobs.mode=dropdown 时仅作为发现失败后的兜底
  "jobs": {
    "mode": "dropdown",              // dropdown = 自动读取职位管理全部开放岗位，逐个打招呼
    "list": [],                      // mode=list 时手填岗位名（可只写城市关键字，如「河源」）
    "exclude": []                    // 按关键字排除岗位
  },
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
├── greeted.json       # 打招呼状态库（按岗位分组，note: ok / failed / paywall-stop）
├── open-jobs.json     # 最近一次发现的开放岗位列表
├── quota-state.json   # 当日招呼额度状态：exhausted=true 时当天只处理未读消息
├── learned-replies.json # AI 沉淀话术库（关键词→回复），优先于默认话术复用
├── ai-pending.json    # 话术用不上、待 AI 生成的未读消息
├── ai-replies.json    # AI 已生成、待补发的回复（agent 写入，ai-reply.mjs 消费）
├── daily-pipeline.log # 流水线总日志（裁剪到 300 行）
├── live-daemon.pid    # 常驻进程 PID 锁（历史遗留，常驻已停用）
├── live-daemon.log    # 常驻进程运行日志（历史遗留，常驻已停用）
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

### 定时任务（WorkBuddy）

#### 每小时流水线 `scripts/daily-pipeline.mjs`

一条龙跑完招聘闭环：

1. **保活**：检测 CDP 53470，不通就 `keepalive.mjs` 拉起 Chrome；停在登录页则告警跳过。
2. **多岗位打满招呼**：`positions.mjs` 每轮自动读推荐页岗位下拉（即「职位管理」开放岗位，
   岗位数随账号变动，2026-12-11 实测 9 个），逐个岗位切过去跑 `greet-live.mjs --send --no-reply --job <岗位>`；
   某岗位没人可打就切下一个。每岗位最多 3 轮、全局最多 20 轮；切岗后会校验实际岗位，
   校验不过就跳过，避免打错岗位。
   > `boss positions` 走侧边栏进 `/web/chat/job/list`，该账号实测会跳回推荐页、抓不到列表，
   > 所以改用岗位下拉发现；`scripts/positions.mjs` 就是干这个的。
3. **当日额度记忆**：任一岗位命中「付费弹层／主动沟通数已达上限」→ 写
   `state/quota-state.json`（`exhausted: true` + 当天日期）。**当天后续所有轮次都跳过打招呼，
   只处理未读消息**；跨天自动重置。打招呼一旦遇到弹层立即停，不再对剩下的人反复点击。
4. **自动回复 + AI 兜底**：跑 `auto-reply.mjs --send`（多轮覆盖后续新消息），按消息匹配话术、走官方交换微信。
   - 话术优先级：跳过词 → `config.json` 固定规则 → **AI 沉淀话术库**（`state/learned-replies.json`）→ 兜底。
   - **话术用不上/难回答**：脚本不硬套默认话术，把该人写入 `state/ai-pending.json` 并跳过本轮。定时任务里的 AI 读这些消息生成贴合回复，写入 `state/ai-replies.json`（含 `dataId/name/reply/keywords/intent`），再跑 `node scripts/ai-reply.mjs --send` 补发 + 交换微信；发送成功的话术自动沉淀进话术库，**下次同类消息直接命中，不再问 AI**。
   - **行业关卡（交换微信前筛选）**：候选人来源五花八门，很多人投的是家教岗、真实期望却是行政/销售/后勤。打开会话后读 `boss chat` 里的 **`期望:` 字段**（候选人真实求职期望）**和候选人自己发的消息正文**（含打招呼第一句），任一命中 `config.autoReply.industryFilter.educationKeywords` 教育词才回复+换微信；**未命中或读不到 → 按 `onMiss` 处理**：
     - `onMiss=reply`（当前配置，默认）：发一条固定婉拒话术 `rejectReply`（广东角度、不写城市/联系方式、不作承诺），**不换微信、不落表、不沉淀**，记 `note=rejected`；
     - `onMiss=skip`：完全跳过（旧行为，记 `note=skipped_industry`）；
     - `onMiss=log-only`：只记不动作。
     
     此关卡在 `auto-reply.mjs` 和 `ai-reply.mjs` 两条路径都生效，避免 AI 兜底绕过。开关：`industryFilter.enabled`（默认 true，设 false 即关闭）。
     > 数据源**不用** `沟通职位:`（那是我方挂的岗位，人人都显示「家教老师」，筛不出东西），也**不读** `[you]` 我方话术行（避免把自己话里的教育词误判成候选人提及）。`boss preview` 完整简历平台每日限量、且对已在聊天会话里的人用不了，故不作为数据源。
     > **注意：改 `onMiss` 等策略不会回溯已被标记终态（`ok`/`rejected`/`skipped_industry`）的历史会话**，只影响之后的新消息——所以历史被 `skipped_industry` 锁住的人不会因为改成 `reply` 就补发婉拒。
   - 目标只有一个：引导对方走官方「交换微信」，有问题到微信上聊；回复里绝不写微信号/手机号/变体词。
   - **已交换微信的人**继续发消息，用 `autoReply.exchangedFollowUpReplies` 轮换引导（不重复点「换微信」）。内置去重、跳过词、限速、熔断。
5. **落表**：把当天应聘者姓名、微信号、个人信息写进 `state/应聘者微信号.xlsx`，
   **按交换微信的日期归档，每个日期一个 sheet（sheet 名 = 日期）**。
   表头列：`序号 | 姓名 | 微信号 | 地区 | 应聘岗位 | 岗位 | 个人信息 | 说话人ID | 打招呼时间 | 最近回复时间 | 备注`。
   - 另有一张固定 sheet **「非教育类候选人」**：记录所有被行业筛选挡下的人（来自 `replied.json` 的 `skipped_industry`/`rejected`），列：`序号 | 姓名 | 期望岗位（干嘛的） | 候选人消息（已剔除开头的姓名+岗位前缀） | 处理结果 | 跳过原因 | 已发婉拒话术 | 说话人ID | 处理时间`。按处理时间倒序，便于查看"这些人是谁、干嘛的、为什么没被联系"。
   - **地区**：**只看应聘岗位、不看期望城市**（比如候选人期望城市写潮州、但应聘的是湛江岗，就记湛江）。来源优先级：岗位名自带城市 → `state/greeted.json` 按姓名反查当时打招呼的岗位 → `config.jobs.defaultApplyJob` 兜底。可直接点表头筛选下拉按湛江/江门等城市过滤。
   - **应聘岗位**：明确的岗位全称；老数据只记了「教师」的按打招呼记录或默认岗位补全为「教师 _ 湛江 5-6K」。
   - 每个 sheet 都启用了 Excel 自动筛选（`!autofilter`），点表头箭头即可筛选。

日志：`state/daily-pipeline.log`（裁剪到 300 行）。

#### 当前架构：纯 WorkBuddy 每小时定时任务（常驻进程已停用）

> **2026-12-16 变更**：已停用常驻进程 `live-daemon.mjs`（pid 锁、看门狗一并废弃）。用户决定只用 WorkBuddy 每小时定时任务，由它自己跑完整 `daily-pipeline.mjs`（保活 → 逐岗位打招呼 → 约20分钟监听自动回复 → Excel 落表）+ AI 兜底。
> 代价：响应延迟从"10 分钟一轮"变成"1 小时一轮"，这是明确接受的取舍。
> **不要再启动常驻进程**——会和定时任务抢 CDP 会话锁（`Boss session is busy`），双方都失败。

WorkBuddy 调度器最小粒度是 1 小时（HOURLY 的 BYMINUTE、scheduledAt 分钟都会被忽略）。每小时任务一次跑完整闭环，单次约 20-40 分钟（多岗位打招呼 + 20 分钟回复监听），下一轮触发时上一轮已结束，不会重叠。

配套的 WorkBuddy 每小时任务名：`BOSS直聘-每小时完整流水线+AI兜底`（见下方 prompt）。它跑流水线后，再处理 `ai-pending.json` 里话术用不上、需要 AI 亲自回的消息。

> 只读自检：`node scripts/daily-pipeline.mjs --check`（看今日额度状态 + 岗位列表，不发消息）。

<details>
<summary>历史方案（已停用，勿恢复）：常驻监听 <code>scripts/live-daemon.mjs</code></summary>

曾尝试用常驻进程把空档压到 10 分钟：进程常驻，每 10 分钟单轮 `auto-reply.mjs --send`，每 6 轮（约 1 小时）跑一次 `daily-pipeline.mjs --greet-only`，每轮导出 Excel。发消息时 `BOSS_BRING_TO_FRONT=1` 切前台避免后台页合成输入卡死。PID 锁 `state/live-daemon.pid` 防重复实例。

**停用原因**：进程会在宿主会话结束时被回收（日志停在半轮、无异常堆栈），且看门狗每小时才查一次，挂了最长空窗 1 小时；维护成本高于收益。命令留档备查：

```bash
node scripts/live-daemon.mjs            # 前台常驻（调试用）
node scripts/live-daemon.mjs --start    # 后台脱离启动
node scripts/live-daemon.mjs --status   # RUNNING pid=... / STOPPED
node scripts/live-daemon.mjs --stop     # 停止
```

</details>

手动跑（临时用）：

```bash
node scripts/keepalive.mjs          # 只拉起 Chrome，用 boss-cli 原生参数
node scripts/positions.mjs          # 只读：列出职位管理全部开放岗位 → state/open-jobs.json
node scripts/daily-pipeline.mjs     # 完整流程：保活→多岗位打满招呼→回复→落表（旧式，含20分钟监听）
node scripts/daily-pipeline.mjs --greet-only  # 只打招呼+导表，跳过回复监听（历史常驻进程用；现一般直接跑完整流水线）
node scripts/daily-pipeline.mjs --check  # 只读自检：今日额度状态 + 岗位列表
node scripts/ai-reply.mjs            # dry-run：预览 AI 待补发的回复
node scripts/ai-reply.mjs --send     # 真发 AI 回复 + 交换微信 + 沉淀话术
node scripts/contacts.mjs           # 单独重新导出 state/应聘者微信号.xlsx
node scripts/backfill-contacts.mjs  # 扫描全部会话回填姓名/微信/个人信息（按交换日归档），只读
node scripts/daemon-check.mjs       # 只做保活检测+验收（日志 state/daemon.log）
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

## 换电脑 / 迁移到新机器

代码都在仓库里，但**下面几样不在 git 里**，新电脑上要手动补齐：

| 东西 | 在哪 | 怎么带过去 |
| --- | --- | --- |
| 业务配置 `config.json` | 被 `.gitignore` 忽略 | 从旧电脑单独拷（含业务信息，别提交） |
| 登录态 | `~/.boss-cli/.cache/browser-data` | 不拷，新电脑上 `npx boss login` 重新扫码 |
| 运行数据 `state/` | 被忽略，含候选人个人信息 | 可选：想延续去重记录 / 话术库 / Excel 就从旧电脑私下拷；不拷也行，脚本会自动重建 |
| WorkBuddy 定时任务定义 | 存在 WorkBuddy 客户端里，**不在仓库** | 在新电脑 WorkBuddy 里新建每小时任务，prompt 见下 |
| `node_modules` 补丁 | 两个 patch 脚本改的是 node_modules 里的 boss-cli 源码 | `npm install` 后重跑两个 patch 脚本 |

### 新电脑步骤

```bash
# 1) 环境：Node.js ≥ 22（脚本用了全局 WebSocket / fetch）、Chrome、git
git clone git@github.com:ga-ven/boss-hire-automation.git boss-hire
cd boss-hire
npm install

# 2) 重打 boss-cli 补丁（每次 npm install 后都要重跑）
node scripts/patch-no-front.mjs          # 不抢浏览器前台焦点
node scripts/patch-protocol-timeout.mjs  # CDP 调用 30s 快速失败，避免后台挂起干等 180s

# 3) 配置：把旧电脑的 config.json 拷过来（或从模板复制后编辑）
cp config.example.json config.json

# 4) 登录 BOSS（弹出 Chrome 扫码）
npx boss login

# 5) 只读自检，不会发任何消息
node scripts/daily-pipeline.mjs --check
```

### 新建 WorkBuddy 定时任务

- **名称**：`BOSS直聘-每小时完整流水线+AI兜底`
- **周期**：每小时（`FREQ=HOURLY;INTERVAL=1`；WorkBuddy 调度最小粒度就是 1 小时）
- **前提**：无常驻进程；本任务自己跑完整 `daily-pipeline.mjs`，再处理 AI 兜底。**不要启动 live-daemon.mjs**（会抢 CDP 会话锁）。
- **工作目录**：项目根目录
- **Prompt**：原样复制下面内容，**把 `D:/coding/dailywork/boss-hire` 换成新电脑上的项目路径**：

<details>
<summary>点击展开完整 prompt</summary>

```text
BOSS 直聘招聘项目 — 每小时「完整流水线 + AI 兜底」任务。

项目路径：D:/coding/dailywork/boss-hire（Windows，git-bash）。

## 架构背景（务必先看）
常驻进程 live-daemon.mjs 已停用，不要再启动它（否则双实例抢 CDP 会话锁）。本 WorkBuddy 每小时定时任务独立负责整条招聘闭环：自己跑完整 daily-pipeline.mjs（保活 → 逐岗位打招呼 → 约20分钟监听自动回复 → Excel 落表），再处理 AI 兜底消息。响应延迟因此从"10分钟一轮"变成"1小时一轮"，这是用户明确接受的取舍。

注意：单次流水线会跑约 20-40 分钟（打招呼多轮 + 20分钟回复监听），本任务每小时才触发一次，正常不会重叠；不要手动再起第二个流水线或常驻进程。

## 第一步：跑完整流水线
cd "D:/coding/dailywork/boss-hire" && node scripts/daily-pipeline.mjs
- 脚本自带 CDP 保活（不通则 keepalive.mjs 拉起 Chrome）、登录态保护、当日额度记忆、切岗轮转、20分钟多轮自动回复、Excel 落表。
- 行业筛选（用户 2026-12-16 新增）：auto-reply.mjs / ai-reply.mjs 在交换微信前会读候选人「期望」岗位或候选人自己发的消息，命中教育类关键词（教师/家教/培训/各学科等）才回复+换微信；未命中（如行政/外贸销售/后勤）或读不到 → 按 config.json 的 autoReply.industryFilter.onMiss 处理：当前 onMiss=reply，即对非教育类候选人也发一条固定婉拒话术 rejectReply（不换微信、不落表、不沉淀，记 note=rejected）；onMiss=skip 才是完全跳过（旧行为）。这是预期行为，不要改、不要绕过。enabled=false 可临时关闭整个筛选。
- 遇到付费弹层/额度打满：脚本自动写 quota-state.json 并跳过当天打招呼，属正常，不要重试。
- 遇到登录页/登录态失效：脚本会非零退出，需人工扫码，不要反复重试。
- 遇到会话锁冲突（Boss session is busy）、切岗校验未通过、CDP 超时：不要反复重试，记入汇报等下一轮。

## 第二步：AI 兜底回复（话术用不上的消息，需要 AI 亲自参与）
流水线的自动回复遇到话术匹配不上/难回答的消息，会把人写进 state/ai-pending.json 并跳过。你要接管这批消息：
1. 读 state/ai-pending.json（status=pending 的条目，含 name/dataId/message）。若为空或不存在，跳过本步。注意：status=stuck 的是历史卡单，不再处理。
2. 对每条消息，你（AI）亲自生成一条贴合的中文回复，严格遵守：
   - 唯一目标：让对方愿意走平台官方「交换微信」，有问题到微信上聊。
   - 话术里绝不出现具体城市/地区（湛江、梅州、河源、清远、汕头等都不写），统一从广东的角度说，例如「我们这边广东的家教老师岗位」「具体科目、区域和待遇微信上跟您说清楚」。账号在多个城市都有岗位，写死一个城市会让投别的城市的候选人困惑。
   - 先友好接住对方的问题/表达，再自然引导「方便的话交换下微信/加个微信细聊，岗位细节、科目、区域、待遇我在微信上跟你说清楚」。
   - 绝不写微信号、手机号、二维码、拼音/谐音变体，也不作收入/效果保证性承诺。只引导用平台官方交换微信功能。
   - 简短自然（1-3 句），像真人聊天，不要机器人腔。
3. 为每条回复提炼 1-5 个「关键词」（对方消息里的核心意图词，如「小学」「初中」「兼职」「薪资」「家庭老师」），供后续同类消息直接命中复用。
4. 把生成结果写入 state/ai-replies.json，格式为数组，每项：
   {"dataId":"<原样>","name":"<原样>","message":"<原样>","reply":"<你生成的回复>","keywords":["关键词1","关键词2"],"intent":"<简短意图>"}
   只写本次 pending 里的 dataId，历史失效条目不要保留（避免 ai-reply.mjs 因找不到会话行反复熔断）。
5. 补发：cd "D:/coding/dailywork/boss-hire" && node scripts/ai-reply.mjs --send
   脚本会打开会话发你生成的回复、走官方交换微信（同样带行业筛选），并把成功的话术+关键词沉淀进 state/learned-replies.json。
6. 卡单处理：若某条 pending 连续两轮以上报「未找到 data-id 的会话行」（会话已滑出未读列表），把该条目 status 改成 stuck，不再重试，在汇报里点名说明。

## 汇报
读 state/daily-pipeline.log 末尾、state/quota-state.json、state/ai-pending.json、state/contacts.json、state/learned-replies.json，用中文简要汇报：
- 流水线：CDP/登录态是否正常、额度是否打满、打了哪些岗位、自动回复了哪些人、交换微信情况、行业筛选跳过几人；
- AI 兜底：话术用不上几人、你生成了什么回复、补发是否成功、新增沉淀几条话术、卡单几人；
- 落表：Excel 写在哪个日期 sheet、本次新增哪些人及微信号；另有一张「非教育类候选人」sheet 记录被行业筛选跳过的人（姓名/期望岗位干嘛的/消息/跳过原因），供用户查看；
- 异常：登录态失效 / 付费弹层 / 切岗校验失败 / 会话锁冲突等，明确指出不要重试。

这是会向真人发消息、消耗打招呼额度的动作。不要绕过脚本手动群发，脚本失败时不要反复重试。
```

</details>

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
