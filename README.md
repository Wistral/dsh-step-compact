# dsh-step-compact

按**上下文长度达到阈值**触发一次上下文压缩的 DSH host 插件。

- 判据是「当前上下文长度」——下一次请求要发出去的 prompt 规模，取
  `ctx.tokenMeter.measure(session).totalTokens`（provider 实测，含命中缓存的输入）；
  拿不到 tokenMeter 时退回 `contextPressure` 投影的 `projectedTokens`。
- 达到 `compactAtTokens`（默认 100000）压一次；压完记下当时的长度当基准，等再涨**一个压缩
  周期**（`compactAtTokens - retainTokens`）才**重新武装**，下次再涨上来才再压。
  所以压完不会连着压，也不会把历史一次性全补掉；压不到阈值以下时也不会卡死，
  见 [重新武装的判据](#重新武装的判据v070-改)。
- **不是累计用量判据**。累计量只增不减，会把「每花掉 N token 压一次」变成硬配额；
  上下文长度会随压缩回落，天然自限。早期版本用累计量，已在真实会话上出过事故，
  见 [已修复的缺陷](#已修复的缺陷累计用量版本在每个回合补压历史台阶)。
- **步级 + 回合级两个挂载点**：`agent/pre-step`（延续步）是主力，`agent/turn-stopping`
  （回合结束）兜底。只挂回合结束的话，长回合会话会在一整个回合里任由上下文涨到几倍阈值，
  见 [挂载点](#挂载点步级--回合级兜底)。
- **自己选压缩区间**，保留 `retainTokens` 的尾部原文、且不切断工具调用对。把选择权交给引擎
  意味着只留最后一个表面节点，agent 刚读过的东西全被换成摘要，实战表现是同一批文件被反复
  重读，见 [为什么不用引擎自己的区间](#为什么不用引擎自己的区间)。
- **换供应商时先压一次再上传**（`compactOnModelSwitch`）：前缀缓存不跨供应商共享，不压就等于
  把整段历史按全价重传一遍，见 [切模型先压一次](#切模型先压一次compactonmodelswitch)。
- **关键参数都可配**（0.4.0 起）：9 个键由 `export const Config` 声明，loader 在激活前校验；
  调参键走 `.volatile()` 热更新、开关类键触发该行重载，两者都不用重启进程。见 [配置](#配置)。
- 声明 schema 用的 schemastery 走**动态解析**（0.5.0 起 ESM 优先、CJS 兜底）：解析失败时降级为
  「无 schema、无参数入口」并在日志里写明原因，而不是像 0.4.0 那样静默降级——
  见 [schema 缺失时的退化](#schema-缺失时的退化)。
- **自带设置页 tab（0.6.0 起）**：设置 → 内置插件 → 「上下文压缩」，一页搞定调参与看收益，
  不用改 YAML、不重启进程。见 [设置页](#设置页参数--历史收益)。
- **历史收益统计（0.6.0 起）**：聚合全 profile 历史会话里的 `compaction` 事件，算出真正省下多少
  token，Host 侧缓存、增量更新。见 [历史收益统计](#历史收益统计)。

## 与内置 compaction-basic 的关系

内置后端的判据是 `ctx.tokenMeter.measure(session).totalTokens` 对
`floor(contextWindow × thresholdRatio)`（`thresholdRatio` 默认 0.8，见
`@deepseek-ai/dsh-compaction-basic` 的 `resolveCompactSpec`）。本插件读同一个量，但把
门槛换成**绝对值**：本机 `contextWindow` 是 1 000 000，内置要到 800 000 才动手，
本插件可以设在 100 000。

两者互不干扰：内置仍是兜底（本机要到 800K 才动手）。本插件在自己那次跨越时**自选区间**调
`engine.compactRegion(start, end, agent, signal)`；算不出区间、或引擎以「区间不合法 / 摘要压
不小」拒绝时，退回 `compactIfNeeded(agent, trigger, ...)`（`trigger` 可配，默认
`'context-overflow'`）—— 那正是引擎自己的 `retainTokens=0` 选择（只留最后一个表面节点）。

内置的 `auto` 挂在 `agent/pre-step`，本插件也挂那里，两者串联执行；内置的阈值远高于本插件，
所以通常只有本插件动手。不想要内置触发时，可以另在 profile 补丁里把 `compaction-basic` 的
`auto` 设为 `false`。

## 配置

插件在 `index.js` 里 `export const Config`，loader 用它在**激活前**校验并填默认值；默认值只在
`index.js` 的 `DEFAULT_CONFIG` 里写一份，其它地方不再重复。全部 9 个键：

| 键 | 默认 | 含义 |
|---|---|---|
| `compactAtTokens` | `100000` | 上下文长度达到该值触发一次压缩 |
| `retainTokens` | `40000` | 压缩后**原样保留**的尾部 token 数（从表面末尾往前累加） |
| `minIntervalMs` | `60000` | 同一会话两次**尝试**之间的最小间隔，防「表面还压不动」时空转 |
| `trigger` | `'context-overflow'` | 退回 `compactIfNeeded` 时上报的触发原因，`'context-overflow'` \| `'pressure'` |
| `hookPreStep` | `true` | 是否挂 `agent/pre-step`（步级主力） |
| `hookTurnStopping` | `true` | 是否挂 `agent/turn-stopping`（回合结束兜底） |
| `skipInboundSteps` | `true` | 有入站消息的那一步是否跳过检查（见下） |
| `logLevel` | `'info'` | `'silent'`（不输出）\| `'warn'`（只告警）\| `'info'`（全量） |
| `tooEarlyPattern` | `'not smaller than the shadowed'` | 引擎拒绝文案里识别「时机偏早」的正则（大小写不敏感）；**留空字符串 = 关闭该特判** |
| `compactOnModelSwitch` | `true` | 派发请求前发现**路由换了供应商**就先压一次历史（见 [切模型先压一次](#切模型先压一次compactonmodelswitch)） |
| `switchRetainTokens` | `8000` | 切换压缩时保留的尾部 token（比 `retainTokens` 更短：目标供应商的缓存此刻是空的） |

三个数值键与 `trigger` / `skipInboundSteps` / `logLevel` / `tooEarlyPattern` /
`compactOnModelSwitch` / `switchRetainTokens` 标了 `.volatile()`：
Loader 判定「纯 volatile 变更」后**只把新值写进引用、不重跑 `apply`**
（`cordis-plugin-loader/lib/index.js:380-382`），而插件每次用都 `.get()` 读当前值，所以改这些键
`patchReload: live`、立即生效、无需重启。`hookPreStep` / `hookTurnStopping` 决定挂不挂钩子、
必须在 `apply` 里执行，**故意不标 volatile**——否则热改它们只会写引用值、`apply` 不重跑，变成
既不生效也不报错的静默空操作。不标 volatile 时该字段一变，Loader 判定为普通变更并**重载这一行**
（重新 `apply`、配置生效、内存里的 armed 状态清零），同样不用重启进程。
`logLevel: 'silent'` 连启动行也不打印。

非法值由 loader 在激活时拦下并给出字段路径，例如：
`$.compactAtTokens expected number but got abc`、`$.logLevel expected "silent" | "warn" | "info" but got "nope"`。
schema 表达不了跨字段关系，所以 **`retainTokens` 不得超过 `compactAtTokens` 的一半**由插件自己校验：
装载时直接报错；热改成非法组合后没法再抛，于是运行期**钳到一半并告警一次**，不会静默卡住。
压完的表面 ≈ system envelope + 摘要 + 保留尾巴，本机 envelope 约 21K，所以 `100000 / 40000`
压完大约落在 65K。

取值权衡：`compactAtTokens - retainTokens` 决定一个压缩周期能涨多少，从而决定压缩频次。
默认值在本机约每 55K 增长压一次；`retainTokens` 调大 → 保留的原文更多、重读更少，但压得更勤。

`skipInboundSteps`：`agent/pre-step` 发生在用户消息**上屏之前**，在这里压缩会把「消息上屏」
卡在一次摘要调用后面（0.2.0 正是为此改挂回合结束）。默认 `true` = 跳过带入站消息的那一步，
代价是用户提交那一刻若刚好越线，那一轮请求仍按压缩前的规模发出。设 `false` 可在越线当步就压。

### schema 缺失时的退化

`Config` 的 schemastery 是**动态解析**的，顺序是 **ESM 动态 `import()` 优先 → CJS `createRequire`
兜底**，解析不到就让 `Config` 保持 `undefined`：`link:` 安装时插件源码目录没有 `node_modules`，
静态 `import` 失败会让整个插件加载失败。没有 schema 时 loader 不做校验、不填默认值，插件按
`DEFAULT_CONFIG` 取值（行为一致），设置页里也不会出现这些字段。启动日志最后一字段会写明当前是
`schema=present` 还是 `schema=absent`，`schema=absent` 时**另有一条 warning 写明每一路的失败原因**。

**为什么必须是 ESM 优先（0.5.0 修的线上故障）**：0.4.0 只走 CJS，而 schemastery 的 CJS 入口
`lib/index.cjs` 会 `require()` ESM-only 的 `@deepseek-ai/cosmokit`，启动期并发加载时 Node 抛

```
Error [ERR_REQUIRE_ESM_RACE_CONDITION]: Cannot require() ES Module .../@deepseek-ai/cosmokit/lib/index.js
because it is not yet fully loaded.
 (From .../@deepseek-ai/schemastery/lib/index.cjs in non-loader-hook thread)
```

CJS 一路失败 → `Config` 是 `undefined` → Loader 状态 `absent` → **GUI 里没有任何参数配置入口**
（插件本体照跑，所以症状只表现为「设置页看不到这个插件」）。ESM 路径没有这个竞态，同 profile 里
用静态 import 的 `@shawnkung/dsh-balance-monitor` 一直是 `schema`。判定 schema 是否被 Loader 认下
还要求 `Schema[Symbol.for('schemastery')] === true`、`type` 是字符串、`meta` 是对象 —— schemastery
3.18.4 的 `z.object({...})` 都满足（`test/schema-resolution.mjs` 把这三点都钉住了）。

## 设置页：参数 + 历史收益

装好重启一次后，**设置 → 内置插件** 里会多出一个 tab「上下文压缩」（`order: 20`，排在
`dsh-market` 前面）。一页两张卡：

| 卡片 | 内容 | 数据来源 |
|---|---|---|
| 参数 | 7 个可改字段 + 2 个只读挂载点开关 | 宿主 `settings.configure` 的 volatile 表单（`configForms` 客户端服务） |
| 历史收益 | 4 个汇总数字 + 2 张表 | 宿主 `GET /api/step-compact/stats` |

**为什么自带 tab 而不是让自动页画**：自动生成的 schema 页只能画 `Config` 里的字段，画不出统计；
同一个插件若既留着自动页、又加自带页，「内置插件」里就会出现两份同一个插件。所以 `apply` 里登记
`settings.configure({ auto: false }, ctx.fiber)`（`index.js:486`）关掉自动页，页面数量恰好为一。
owner 传的是**父级** `ctx.fiber`：presentation 记在插件实例上，传子作用域（`ctx.inject(['settings'], …)`
里那个 `sctx.fiber`）会在子作用域卸载时一起失效，官方几个自带页的插件都是这么传的。

可改字段就是上表里标了 `.volatile()` 的 7 个键。**保存走与自动页完全相同的入口**：客户端
`configForms.get('step-compact')` → `mutate([{op:'set'|'unset', path:[键], value}], revision)`，
写入的是 `user` 层，namespace 就是 `step-compact`。所以：

- 存完 **立即生效，不重载插件行**（volatile 引用被就地改写，插件每次用都 `.get()` 读当前值）；
- 清空输入框 = 写 `unset`，回落到补丁层与 `DEFAULT_CONFIG`，**不会**把你的「没改」固化成一份覆盖；
- revision 过期（例如同一秒里别处也改了）时 `mutate` 返回 `false` 而不是抛异常，卡片会显示
  「宿主拒绝了这次写入」，刷新页面重存即可；
- `retainTokens` 超过阈值一半：装载期会直接报错不给存，但热改路径没法再抛，运行期**钳到一半并
  告警一次**，卡片在越界时预先给出提示行（`保留尾巴 … 超过阈值 … 的一半`）。

**两个挂载点开关是只读的**（`hookPreStep` / `hookTurnStopping`）：它们决定挂不挂钩子、必须在
`apply` 里执行，所以故意不标 volatile；宿主 `write` 会以
`Config field "hookPreStep" is not volatile` 拒绝写入，自动页里也不会出现这两个字段。改它们请动
profile 的 `cordis.patch.yml` 里 `step-compact` 那一行（触发该行重载，同样不用重启进程）。卡片上
按只读样式列出当前值与改法。

`ctx.inject(['settings'], …)` 是**可选**依赖：拿不到 `settings` 服务的 profile（headless / sdk）
里这半段根本不执行，插件行为不变、也不会因此起不来。

## 历史收益统计

「这个插件到底省了多少」不看日志猜：聚合**全 profile 所有历史会话**里已落盘的 `compaction` 事件。

口径（`lib/stats.js:368-397` 的 `foldCompactionEvents`）：

| 展示项 | 取值 | 说明 |
|---|---|---|
| 已省下的 token | `compaction/summary.shadowedTokenCount` 求和 | 被换成摘要、**真的从上下文里消失**的量 |
| 受影响会话 | 有成功压缩的会话数 | 同一会话压多次只算一个 |
| 手动 / 自动 | `summary.turn === null` 记手动，否则自动 | 手动即 `/compact` |
| 工具结果裁剪 | `compaction/prune` 的裁剪量求和 | 与整段压缩分开统计（次数记「工具结果裁剪」） |
| 压缩次数 / 失败数 | `summary` 计数 / `end.error` 计数 | 失败也计入 `attempts`，看的是成功率 |

`usage.totalTokens`（摘要那次调用花掉的 token）只作为成本记录，**不算收益**，不展示成「省下」。
只折叠事件元数据，不碰 `summary` / `rawOutput` 正文——历史日志里那些字段可能有几十 MB。

**代价与缓存**：枚举 + 解压全部历史日志是本插件最贵的操作（本机约 1600 份日志 / 2.2 GB 解压量）。
所以第一次扫描的结果落在 `$DSH_HOME/storages/step-compact-stats.json`
（`lib/stats.js:48-50`，跟随 `DSH_HOME`），之后按每个会话日志的 `revision` **增量更新**，没变过的
会话直接跳过。实测第二次请求 0.04s（缓存命中）vs 首轮 0.2s（6 份日志）：

- **首屏最多等 2.5 秒**（`DEFAULT_WAIT_MS`）拿真实数字；等不到就先回当前进度
  （`scan.running: true` + `已读 N / 共 M`），前端每 2 秒续拉一次直到这一轮收工；
- 单轮扫描有 45 秒预算（`SCAN_MAX_MS`），超预算就带 `done: false` + `backlog: N` 收工；
  先扫 8 MB 以下的小日志（并发 2），预算还有富余才动大日志（并发 1），
  每读完一个会话 `setImmediate` 让出一次事件循环，别把 2 秒的轮询请求卡住；
- **续扫有冷却**：这一轮没扫完就记 `cooldownUntil`（预算用尽歇 10 分钟
  `SCAN_COOLDOWN_MS`，否则至少歇 2 分钟 `SCAN_COOLDOWN_MIN_MS`），冷却期内 `stale()` 一律 false。
  这是 0.6.1 修的缺陷——旧实现拿「上一轮 complete」当判据，而 1855 个会话的机器上一轮永远扫不完，
  于是每次轮询都触发重扫，实测把 Host CPU 钉在 ~3 核；
- `generatedAt` 只在整份库存都扫完的那一轮刷新；没扫完时界面显示「已扫 N 个会话，还剩 M 个待读」，
  不把半份数据当新鲜数据；
- 缓存 5 分钟过期（`SCAN_FRESH_MS`），过期或有 `?refresh=1` 时重扫；
- **单个坏日志不拖垮整份统计**：读失败的会话计入 `scan.failed` 并在 `scan.lastError` 写明原因，
  其余照常折叠（`test/stats.mjs` 用一条 zstd 损坏的日志钉住了这个行为）；
- 已删除的会话会从缓存里摘掉，总量只减不残留。

数据通道是 `connection.fetch` 上的一条 `GET /api/step-compact/stats` 路由
（`index.js:453-479`，`ctx.inject(['connection'], …)` + `ctx.effect` 带 disposer，重复注册会抛）。
`/api` 载体本身已经做了 Host/Origin 与浏览器认证（非 owner peer 直接 403），所以处理器不再自己写
信任栅栏。浏览器侧 `fetch` 自动带 cookie，客户端不用自己拼凭据。拿不到 `connection` 服务时页面显示
「统计接口不可用」，参数卡片照常可用。

## 安装

```bash
# 正式部署：打进 tarball 安装（profile 的 node_modules 里能解析到 schemastery → schema 生效）
dsh plugin --profile web add file:/path/to/dsh-step-compact-0.6.0.tgz

# 开发机：软链源码（没有 node_modules → schema 退化为 absent，行为不变）
dsh plugin --profile web add link:/path/to/dsh-step-compact
```

这一步只做两件事：把 `link:` 写进 `profiles/web/package.json` 的 `dependencies`，并把
`dsh-step-compact` 追加进 `dsh.profile.bundles`。**挂载行由包内 `cordis.patch.yml` 的
`insert` 声明，且只在那里声明一次。**

调参写**任意一层**的 id 命中 config 覆盖即可，推荐 home 层
`$DSH_HOME/cordis.patch.yml`（`patchReload: live`，改完即时生效，无需重启）：

```yaml
- id: step-compact
  config:
    compactAtTokens: 60000
    retainTokens: 20000
    logLevel: warn
```

注意 patch 语义是**命中行替换整个 config，不深合并**。schema 生效时没写的键由 loader 填默认值，
所以不必重述全部 9 个键；但 `retainTokens` 与 `compactAtTokens` 这对关系要一起看——只把
`compactAtTokens` 改小（比如 50000）而 `retainTokens` 落到默认 40000，就违反了「不超过一半」，
装载时会报错、该行不激活（故意做成响的，不静默改你的数）。

### 千万别在第二层再 insert 同一个 id

这是本插件第一版踩过的坑，代价是整个 profile 起不来：

```
Error: dsh: plugin tree failed to load: failed to apply loader entry include
(cordis:include): duplicate loader entry id: step-compact
TypeError: duplicate loader entry id: step-compact
    at EntryGroup.update (cordis-plugin-loader/lib/index.js:91)
```

loader 按 id 建索引，两层各贡献一行 `step-compact` 就撞车。**而且
`dsh --profile web --dump-config` 抓不到**：它只打印组合结果、退出码 0（甚至能看到
两行同名 entry），真正的查重在 `EntryTree.update` 的 boot 阶段。

| 层位声明 | 结果 |
|---|---|
| 包内 `insert` + 另一层 `insert` 同一 id | boot 失败：`duplicate loader entry id` |
| 包内 `insert` + 另一层 id 命中 config 覆盖 | ✅ 单行，覆盖生效 |
| 包内 `[]` + 另一层 `insert` | ✅ 单行，但包内那层会变成「什么都没声明」 |
| 包内 `[]` + 另一层 id 命中 config 覆盖 | ❌ `patch: entry "step-compact" not found`（没有行可命中） |

所以：**行只在包内声明一次，其它层只做 config 覆盖。**

装完当前部署是「包内 insert + home 层 config 覆盖」，实测：

```bash
dsh --profile web --dump-config | grep -A4 step-compact   # 恰好一行，无 not found 警告
# 启动日志（ctx.logger.info，logLevel: info 时）：
#   armed at agent/pre-step (per-step) + agent/turn-stopping (fallback): compactAtTokens=100000,
#   retainTokens=40000, minIntervalMs=60000, trigger=context-overflow, skipInboundSteps=true,
#   logLevel=info, schema=present (current context length, cache reads included)
```

bundle 清单变更（新增/移除包、改包内 `index.js`、改挂载点）需要重启 `dsh web`；只改 `config`
的补丁不必重启：调参键走 volatile 引用热更新，两个钩子开关触发该行重载。

## 挂载点：步级 + 回合级兜底

0.3.0 起挂两处：

| 挂载点 | 触发时机 | 作用 |
|---|---|---|
| `agent/pre-step` | 每一步开始前（**这一步没有新的入站消息**时） | 主力：回合内的上下文增长全靠它拦住 |
| `agent/turn-stopping` | 回合结束、回答已上屏后 | 兜底：本回合最后一步之后才越线的情况 |

**为什么必须有步级。** 0.2.0 只挂回合结束，前提是「一个回合没几步」——短回合会话成立，长回合
会话不成立。实测某工作区的 lead 会话：6,108 步 / 241 回合，单个回合能连跑 388 次工具调用，
上下文在**一个回合内**就从 20K 涨到 600K+；回合结束才检查，等于整轮请求都按压缩前的规模发
出去。那批会话平均每步上下文 301K、p50 320K、峰值 678K，而 6,108 步里只压了 14 次。

**为什么有入站消息的步要跳过。** 用户提交一条消息后，核心循环
（`@deepseek-ai/dsh-agent-loop`）的顺序是：

1. `inbox.claim()` —— 消息被认领，Web 队列条消失；
2. `agent/pre-step` 瀑布 —— 插件在这里；
3. `step()` 里的 `session.append('user/message')` —— 消息**这时才**成为表面节点、才在
   对话里显示出来；
4. `buildRequest()` → `llm.stream()`。

在第 2 步压缩，就等于把「消息上屏」卡在整次摘要调用之后：队列条已经消失，气泡要等摘要跑完
才出现，中间那几十秒界面看起来像没收到输入。第 3 步和第 4 步之间没有任何钩子（`agent/request`
瀑布在第 3 步**之前**就发了），插件无法把上屏提前。

而「延续步」（模型刚交了工具调用、正在回传结果）没有这个顾虑：没有待上屏的气泡，而且它恰恰
是上下文增长最快的地方——每一步都可能是几十 KB 的工具结果。所以规则是
`messages.length === 0` 才检查。

代价：用户提交那一刻若刚好越线，那一轮请求仍按压缩前的规模发出，压缩发生在下一步。阈值本来
就是「下一次请求的规模」的近似，差一步没有影响；从回答结束到 `turn/end` 之间 agent 仍是
running，此时提交的新消息按上游语义进队列条（与「agent 正在跑」的表现一致）。

## 为什么不用引擎自己的区间

`compactIfNeeded(agent, 'context-overflow', signal)` 内部按
`selectCompactableRange(session, measurement, 0)` 选区间。`retainTokens=0` 的含义是
**只保留最后一个表面节点**，压缩后表面只剩 system + 摘要 + 一个节点（本机约 24K）。

回合结束压缩时那是既有行为、也还说得过去；挪到步级以后就不行了——agent 每涨 100K 就忘掉自己
刚读过的文件和刚跑出来的结果，表现为同一批文件被反复重读（实测 12 个 lead 会话里
`script_runtime.cpp` 被读 253 次，212 KB 的《游戏王OCG完全规则书2020》被整读 240 次）。
所以本插件自己算区间：

1. `ctx.tokenMeter.measure(session).nodes` 与 `session.surface.nodes` 必须等长同序，不等就退回引擎；
2. system 头（表面节点 0）永不进区间，与引擎同一约定；
3. 从尾部往前累加，保留够 `retainTokens` 为止；
4. 剪切点若落在 `tool/result` 上就往前退，保证不切断 assistant 工具调用与它的结果；
5. 交给 `engine.compactRegion(start, end, agent, signal)`——引擎仍会自己做配对与表面稳定性
   校验，拒绝时退回第 1 段那条路径。

## 切模型先压一次（`compactOnModelSwitch`）

**不同供应商之间的前缀缓存各管各的。** 换供应商时若把历史原样重传，新供应商那边全部算
cache-miss，整段历史按全价计费一遍。2026-11-27 的事故就是这条路径：会话从 baidu
（缓存命中 95.6%）被切到 dds（39.6%），429 条消息里 20,582,901 输入 token，其中约
19.1M 是被重复计费的全价重传（同批量缓存命中金额的对照见该次分析的逐消息统计）。

所以本插件挂在 `agent/request` 上，在请求真正派发**之前**比对路由：

- `previous = agent.session.requestHeader()`，`target = await next()`；
- 比对的是 **`(provider, model)` 这一对**：任一项变了就是换模型。
  **不同供应商的同名模型算不同模型**（`ali/deepseek-v4.1-flash` ≠
  `baidu/deepseek-v4.1-flash`）——缓存按端点走，不按模型名；
- **只换 `reasoningEffort` 不算换模型**（2026-10-27 的事故日志里 `deepseek-flash#high →
  deepseek-flash` 每 1–3 秒一次，照 effort 压会把会话压成每步一次摘要）；
- 压的时候用 `switchRetainTokens`（默认 8000，比常规 `retainTokens` 短得多）：目标端点
  的缓存此刻是空的，留太多等于把大头原样重传；
- **阈值以下不压**：历史不够大时，摘要要整读一遍旧历史，开销不小于直接重传，压缩是净亏。
  触发线与常规压缩同为 `rearmAt`（见 [重新武装的判据](#重新武装的判据v070-改)）；
- **同一段历史只压一次**（Epoch 门）：`offpeak-model` 在 TIMEOUT / QUOTA 时会**自动**换模型，
  端点抖动那几分钟里路由可能来回跳。若照「每次变化都压」执行，就会变成「切换 → 付一次摘要
  → 再切换 → 再付一次」，把省下来的钱加倍赔进摘要调用。所以切换压缩与常规压缩共用同一套
  Epoch 判据：压完要等上下文再涨一个压缩周期才值得再压；
- 只压一次，不重试循环；**失败只告警、请求照发**。压缩是省钱的优化，不是正确性前提：
  内置 `compaction-basic` 在同类路径上会抛 `MODEL_SWITCH_COMPACTION_FAILED` 挡住请求，
  本插件不接管这个决策，装不下仍由内置的窗口压力兜底；
- `minIntervalMs` 节流：插件调度与用户手切可能在极短窗口里各写一次选择，只压一次。

为什么挂 `agent/request` 而不是 `agent/pre-step`：pre-step 只知道**打算**切到哪一个，
`agent/request` 的 `next()` 返回的才是**真的**要发出去的 `{provider, model}`，effort 物化、
默认模型播种、别的插件改写的结果都在里面。用意图判断会漏掉「以为没切、实际切了」的情况。

不 `prepend`：内置 `compaction-basic` 的 `agent/request` 是 `prepend: true`，它已经按新目标
的窗口压力压过一次；本插件排在它后面，量到的是压完的长度，避免重复付摘要钱。

**代价要说清**：压缩要付一次摘要调用（读一遍旧历史），并且会丢掉新模型本可以容纳的细节。
它只在「新端点的前缀缓存亲和性弱/没有」时才赚——dds 那种转售端点正是如此。同供应商换模型
时缓存设施理论上仍共享（`(provider, model)` 里 provider 没变，但 model 变了，缓存键因此也变），
按你 2026-12-01 的口径仍然要压；Epoch 门与阈值门保证不会为同一段历史反复付费。

## 运行行为

两处钩子都只是「到点了就调一次 `maybeCompact`」，判断逻辑完全相同：

1. `tokens = ctx.tokenMeter.measure(session).totalTokens`（缺 tokenMeter 时退回
   `contextPressure.projectedTokens / pressureTokens / surfaceTokens`）。
2. `tokens < rearmAt` → 标记「已武装」并**清掉节流戳**（这样涨上来算一次新的跨越），
   直接返回。`rearmAt` 见下面「重新武装的判据」。
3. `tokens >= rearmAt`：
   - 未武装（上次压过还没涨够一个周期）→ 返回，不动手；
   - 距上次尝试不足 `minIntervalMs` → 返回（只节流「压不动」的空转）；
   - 否则自选区间（见上一节）调 `compactRegion`，失败则退 `compactIfNeeded`：
     - 成功 → **解除武装**，记下压缩后的长度作为新基准；日志
       `[pre-step] context=… reached … → condensed start-end`；
     - 返回 `null`（区间为空：表面全在保留尾巴里）→ 保持武装，节流后重试；
     - 抛 `summary is not smaller than the shadowed content` → 视为「表面还太小」，
       **解除武装**并记下基准，等长度再涨一个压缩周期后重新武装，
       避免每步空转一次注定失败的摘要调用；
     - 其它异常（网络、摘要模型不可用…）→ 保持武装，节流后重试。

### 重新武装的判据（v0.7.0 改）

判据不是「回落到 `compactAtTokens` 以下」，而是「相比上次压完又涨了一个压缩周期」：

```
cycle   = max(compactAtTokens - retainTokens, ceil(compactAtTokens * 0.1), 1)
rearmAt = max(compactAtTokens, baseline + cycle)      # baseline = 上次压完观测到的长度
```

旧判据在「压缩压不到阈值以下」时是死锁。2026-11-27 实测一个长会话 369 次采样，
上下文长度稳定在 124k–325k，`compactAtTokens=80000` 永远够不着：压缩成功一次之后
`armed` 置 false，重新武装只等 `tokens < 80000` 这个永不成立的条件，于是之后每一步都在
武装检查处直接返回，该会话最后一次真正压缩停在 11-27 02:06:46。压缩引擎本身没问题，
是门槛设错了。新判据把「压完之后的实际长度」当基准，保证压不动时也按压缩周期重复尝试。

日志前缀 `[step-compact]`，方括号里是触发它的钩子（`pre-step` / `turn-stopping`），用
`dsh web` 的终端观察——调参时先看这两者的比例，判断是不是真的在回合内拦住了。

## 已修复的缺陷：累计用量版本在每个回合补压历史台阶

第一版（commit `c8f10ac`）的判据是**累计用量**每跨过 `stepTokens`(=50000) 的整数倍触发，
且 `baseTokens` 默认 0。把它装到本工作区那个累计已经 18.8M token 的长会话上时：

- `reached = floor(18.8M / 50000) = 376`，而 `target` 从 1 起步、每个回合只加 1；
- 于是 `reached >= target` 在**每一个** pre-step 都成立 → 每步都压一次；
- 每次成功压缩都真的发起一次摘要 LLM 调用（约 35K token）并把摘要注入表面。

实测（2026-09-23 02:11:53–02:41:41，同一个 web 进程内的长会话）：

| 会话 | 摘要有记录次数 | 摘要累计花费 token | 相邻两次压缩之间隔了几个 agent step |
|---|---|---|---|
| `session-48fd4e69…` | 46 | 1 590 518 | `{1: 46, 42: 1}` → 几乎每步一次 |
| `session-faa5b56e…` | 44 | 1 533 320 | `{1: 24, 2: 26}` |
| `session-53287068…` | 42 | 1 614 415 | `{0: 1, 1: 41}` |

同时排除了内置后端的嫌疑：内置阈值是 `floor(1 000 000 × 0.8)` = 800 000 token
（`dsh-compaction-basic/lib/index.js:15`、`:111`），而同一时刻
`contextPressure.pressureTokens` 只有 54 005。

结论：**改用上下文长度判据**（`compactAtTokens` + 按周期重新武装），并且不再有任何
「历史台阶」需要补——阈值比较的是瞬时长度，不是只增不减的累计量。

## 已知限制

- **表面太小压不动**：会话刚开始时，固定 envelope（系统提示 + 工具 schema + skill）就值
  好几 K token，而可压缩的对话表面还很小；摘要本身还有约 600–700 token 的固定框架开销，
  所以引擎会以 `summary is not smaller than the shadowed content` 拒绝。本插件此时解除武装、
  等长度再涨一个周期后重新武装；配合 `minIntervalMs` 不会退化成每步一次失败调用（步级检查会让
  这个分支的命中次数变多，日志里能直接看到）。
- **保留尾巴有下界**：剪切点不能落在工具结果上，所以「assistant 工具调用 + 它的结果」这个对
  永远不会被拆开。若此刻可压内容只有这一个对，`selectCompactRange` 返回 `null`、本步不压。
- **依赖两个内部形状**：`session.surface.nodes` 与 `ctx.tokenMeter.measure(session).nodes`
  必须等长同序。两者不一致（上游改了表面折叠逻辑）时自选区间返回 `undefined`，插件自动退回
  引擎自己的选择，只是丢掉「保留尾巴」这个好处，不会崩。
- **压缩会作废 prompt 前缀缓存**：表面被 checkpoint 替换后，之前的 prefix cache 不再命中，
  每次压缩都要重建一次。所以 `retainTokens` 不要为了「少重读」调到很小——压得越勤，重建越多。
- **阈值比较的是瞬时长度**：上下文在阈值附近来回时，理论上可能连续跨越两次（压完没降下去
  就再压）。实际不会——压缩成功会让长度掉一截，基准随之下降，重新武装的门槛也一起下移。
- **状态不跨进程重启**：`armed`/基准/节流戳都记在内存（按 `session.id`）。重启后按当前的
  上下文长度重新判断，基准为空时退回「只用 `compactAtTokens`」，不需要任何基线对齐。
- **压不动时空转有节流**：如果表面大到压不动（引擎返回 `null` 或 `too early`），插件按
  `minIntervalMs` 节流重试，每个压缩周期（基准 + cycle）才试一次，不会每步都调摘要模型；
  真正的兜底仍由内置的 80% 窗口路径承担。
- **压完仍可能停在阈值之上**：`retainTokens ≤ compactAtTokens / 2` 保证的是「保留尾巴 + 摘要」
  落回阈值以下，没有覆盖 system envelope（本机约 21K）特别大的情况。这种会话会按基准 +
  周期继续压（v0.7.0 起的判据不再要求回落到阈值以下），日志里 `reached` 后面的括号会显示
  `(baseline … + cycle …)`，可以据此确认门槛是不是在跟着实际长度走。
- **`tooEarlyPattern` 绑引擎文案**：引擎抛的是裸 `Error`、没有错误码，只能按消息里的子串认。
  上游改措辞后这个特判失效，退化成「每次都当真实失败告警并保持武装」——不致命，改配置里的正则
  即可，无需改代码。
- 子代理有自己的会话与自己的上下文长度，各自独立判断。

## 验证

### 逻辑回归（假 ctx + 假引擎，不起进程）

```
node test/mock.mjs
```

41 条断言，覆盖：system 头不进区间、保留尾巴按 token 累加、剪切点不切工具对、退无可退给
`null`、计价表不一致给 `undefined`、有入站消息的步不压、延续步越线即压、压完不连压、
`compactRegion` 被拒后退回 `compactIfNeeded`、`retainTokens` 超阈值一半时报错、两个钩子可单独
关闭、`skipInboundSteps: false` 当步就压、`trigger` 透传、自定义/清空 `tooEarlyPattern`、
`logLevel: silent` 不输出、`.volatile()` 引用对象被解引用且热改立即生效、热改成非法组合时钳制并
告警。测试用的假 ctx 带 `logger`，所以也顺带固定了「日志走 `ctx.logger` 而不是 `console`」。

### 统计折叠（0.6.0 的历史收益口径）

```
node test/stats.mjs
```

48 条断言，每个块各用一个 `mkdtemp` 出来的临时 `$DSH_HOME`，覆盖：`shadowedTokenCount` 求和口径、
`turn === null` 记手动、`prune` 与整段压缩分开计、按 revision 增量跳过未变日志、空读不清零已有
折叠、不连续日志整份重扫、坏日志计入失败且不拖垮整份统计、已删除会话从缓存移除、缺持久层服务时
接口仍返回、路由回 `{ok:true}` 且带 `no-store`、`?refresh=1` 被接受、请求 URL 非法也不炸。

### 浏览器半侧（0.6.0 的设置页）

```
node test/client.mjs
```

110 条断言，用手写的迷你 react 宿主（本容器没装 `react` / `react-dom`，`test/mini-react.mjs`
自带 `jsx` / `jsxs` / `useState` / `useSyncExternalStore` 的等价实现）在**无浏览器**下把整页渲染出来
并断言文本：tab 注册参数、`toEdits` 的 `set`/`unset` 折算（含分钟 × 60000）、五个格式化函数、
`wrapController` 的 `mutate → false` 转异常、越界时的钳制提示行、保存后清空草稿、统计接口 500 /
网络异常 / `scan.running` 轮询续拉 / 刷新按钮打 `?refresh=1`、没有 `configForms` 时降级为只读、
没有 `slots` 时不注册也不抛。

`test/mock.mjs` 同时钉住了 Host 侧的三件事：路由形状
`{path, methods:['GET'], requestBody:'buffered'}`、`settings.configure` 只以 `{auto:false}` 和
**父级** fiber 调用一次、dispose 时路由与 presentation 都被摘掉。

### schema 解析路径的回归（0.4.0 那个「没有参数入口」的故障）

`node test/schema-resolution.mjs`（7 条断言）在两个**独立**的临时沙箱里各放一份本插件的
`index.js`：一个不给 schemastery（断言 `Config === undefined` 且不抛错，即降级路径），一个软链
进真实的那一份（断言 `Config` 是函数、`~standard.vendor === 'schemastery'`、
`Symbol.for('schemastery')/type/meta` 三件套齐全、9 个默认值填得出来、volatile 字段仍是
`{ get, [symbol] }` 引用对象、非法值会抛）。两个沙箱必须分开：Node 按父模块缓存 ESM 解析结果，
「先失败、后补软链、再 import」拿到的还是第一次的结果。

端到端复现（要看见 Loader 那一侧的真实结果，就得走**和线上一样的 CLI 启动路径**，而不是直接
`import()`）：把一份 home 复制到沙箱，插件文件末尾临时追加一个只写 `diag.json` 的诊断块，然后

```bash
DSH_HOME=/tmp/sc2b/home timeout 70 node /usr/local/bin/dsh --profile web --port 3099 --no-open
```

同一个沙箱里对 0.4.0 与 0.5.0 各跑一次，实测：

```json
// 0.4.0（只有 CJS 一路）
{"configExport":"undefined"}                      // → Loader 记 absent → GUI 无参数入口
// 0.5.0（ESM 优先）
{"configExport":"function","vendor":"schemastery","filled":{"compactAtTokens":100000,"logLevel":"info"}}
```

0.4.0 的失败原因在同一环境里由诊断块抓到了原文（`tries[0].code`）：
`ERR_REQUIRE_ESM_RACE_CONDITION ... cosmokit/lib/index.js because it is not yet fully loaded`
—— ESM 那一路同时记为 `ok: true, object: "function"`。沙箱里跑的是完整 profile，记得先给补丁
层的 `session-sync` 加 `disabled: true`，别让沙箱去读写 NAS 上的会话。

### schema 生效性（真实安装布局，不起完整会话）

`.volatile()` 字段在运行期是 cosmokit 的引用对象（`{ get, [write] }`），必须 `.get()` 读——这也是
热改 config 的机制。在一个有 `node_modules` 的布局里验证 schema 本身：

```bash
T=/tmp/sc-schema-probe
mkdir -p "$T/node_modules/@deepseek-ai" "$T/node_modules/dsh-step-compact"
ln -s /dsh-home/profiles/web/node_modules/@deepseek-ai/schemastery "$T/node_modules/@deepseek-ai/schemastery"
cp index.js "$T/node_modules/dsh-step-compact/"
node --input-type=module -e "
const { Config } = await import('$T/node_modules/dsh-step-compact/index.js')
console.log(typeof Config, Config['~standard'].vendor)
for (const c of [{compactAtTokens:'x'}, {logLevel:'nope'}, {trigger:'nope'}, {minIntervalMs:-1}])
  console.log(JSON.stringify(c), '->', Config['~standard'].validate(c).issues?.[0]?.message)
// 逐字段确认 volatile 标记：只有「每次用都读一次」的键该是 true；
// 决定挂不挂钩子的两个开关必须是 false，否则热改它们会被 Loader 当纯 volatile 变更，
// 只写引用值、不重跑 apply —— 既不生效也不报错的静默空操作。
for (const k of Object.keys(Config.dict)) console.log(k, Config.dict[k].meta?.volatile === true)
"

实测输出（`vendor: schemastery`）：`compactAtTokens` / `retainTokens` / `minIntervalMs` / `trigger` /
`skipInboundSteps` / `logLevel` / `tooEarlyPattern` 为 `true`，`hookPreStep` / `hookTurnStopping`
为 `false`。

### 真实会话冒烟（隔离 `$DSH_HOME`）

不要拿正式 profile 试。隔离一份 home，跑 `headless`。**用 tarball 安装**（profile 的
`node_modules` 里能解析到 schemastery → schema 生效）；要复现「无 schema」路径就把 tarball 换成
`link:` 软链：

```bash
H=/tmp/sc-home
rm -rf "$H"; mkdir -p "$H/profiles/headless/node_modules"
npm pack                                    # → dsh-step-compact-0.6.0.tgz
tar -xzf dsh-step-compact-0.6.0.tgz
mv package "$H/profiles/headless/node_modules/dsh-step-compact"
mkdir -p "$H/profiles/headless/node_modules/@deepseek-ai"
ln -s /dsh-home/profiles/web/node_modules/@deepseek-ai/schemastery \
      "$H/profiles/headless/node_modules/@deepseek-ai/schemastery"
cat > "$H/profiles/headless/package.json" <<'JSON'
{ "name": "dsh-profile-headless", "private": true,
  "dependencies": { "dsh-step-compact": "file:/path/to/dsh-step-compact-0.6.0.tgz" },
  "dsh": { "profile": { "bundles": [ "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-step-compact" ] } } }
JSON
# 只做 config 覆盖，挂载行由包内 cordis.patch.yml 的 insert 声明（两层都 insert 会 boot 失败）
cat > "$H/profiles/headless/cordis.patch.yml" <<'YML'
- id: step-compact
  config: { compactAtTokens: 5000, retainTokens: 200, minIntervalMs: 0, logLevel: info }
- id: permission
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    presets:
      danger-full-access: { sandbox: danger-full-access, approval: never }
    defaultPreset: danger-full-access
YML
DSH_HOME="$H" dsh --profile headless --dump-config | grep -A4 step-compact  # 恰好一行，无 not found
DSH_HOME="$H" dsh --profile headless "跑几条 bash 命令并贴回输出"
```

**先证明 schema 真的挂在 loader 上**（这一步不需要凭据、不需要跑回合）：把 config 改成一个非法值
再启动，loader 会在激活前拦下这一行，并且**只有**在被拦下时才报字段路径——`Config` 解析不到时
loader 根本不校验，所以这条输出同时证明「tarball 安装 → schema 生效」：

```bash
# cordis.patch.yml 的 step-compact 行改成 config: { compactAtTokens: 'abc' }
DSH_HOME="$H" dsh --profile headless "say hi"
# dsh: warning: 1 entry did not activate
# step-compact (dsh-step-compact): ValidationError: invalid config:
#   - $.compactAtTokens expected number but got abc (at compactAtTokens)
```

阈值压到 5K 是为了在几十步内触发，看日志里的行为而不是看压缩效果：

- `armed at agent/pre-step (per-step) + agent/turn-stopping (fallback): … schema=present` ——
  装载成功、配置生效、schema 在；
- `[pre-step] context=… >= …; compacting` —— 步级钩子在**回合内**真的在跑；
- `bounded range a-b rejected (…); falling back` —— 自选区间进了引擎、被拒时有回退；
- `[pre-step] context … → condensed a-b` —— 用**自己选的**区间压成功（`a` 是区间起点，
  与引擎 `retainTokens=0` 时的选择不同）。

`headless` 没有 `agentPresets`，走的是 host 平面 `ctx.compaction` 回退路径；web profile 走
preset 作用域路径，两条都在代码里。

注意 `headless` 在凭据缺失时会停在 `dsh: MISSING_CREDENTIAL: …` 并且**不打印任何插件 info 日志**
（那一步还没到 agent 循环），此时只能靠 `--dump-config` 与上面的 ValidationError 判定装载是否正常。

### 设置页与统计接口的端到端冒烟（隔离 `$DSH_HOME`）

上面那套 `headless` 装法验证不了浏览器半侧（headless profile 里没有 `slots` / `connection`）。
0.6.0 的做法是把插件**原样复制**进一份 web profile 沙箱，起 `dsh web`：

```bash
SB=/tmp/sc-web-home
cp -a /dsh-home/profiles/web "$SB/profiles/web"      # 含 .npmrc / pnpm-workspace.yaml / pnpm-lock.yaml
# 把仓库里的 index.js client.js package.json cordis.patch.yml lib/ 覆盖进
#   "$SB/profiles/web/node_modules/dsh-step-compact/"
DSH_HOME="$SB" dsh web --port 3099 --no-open
```

三处读数（本容器无浏览器自动化，所以只验「宿主装配」与「接口内容」）：

```bash
# 1) 客户端 bundle 被 boot 清单收下，且排在那两个 inject 包之后
curl -s -b jar "http://127.0.0.1:3099/" | grep -o '"id":"dsh-step-compact"[^}]*}'
#   {"id":"dsh-step-compact","url":"plugins/??dsh-step-compact/client.js&rev=…",
#    "inject":["@deepseek-ai/dsh-client-ui-settings-plugins","@deepseek-ai/dsh-client-ui-settings"]}

# 2) 统计接口真的挂在 connection.fetch 上（浏览器 cookie 由 /api 载体自己认）
curl -s -b jar "http://127.0.0.1:3099/api/step-compact/stats" | jq .totals

# 3) 设置页的 tab（宿主侧 inspect，不需要浏览器）
#    cordis_inspect_query platform=client provider=Slots method=listSubTree root=settings.plugins.tab
```

实测（沙箱里放 6 份真实历史日志、其中 5 份有压缩记录）：

```json
{"compactions":6,"attempts":6,"failures":0,"manual":0,"automatic":6,
 "tokensSaved":244612,"tokensPruned":0,"prunes":0,"summaryTokens":489552,
 "sessionsAffected":5,"sessionsScanned":6,"lastAt":1795012493309,"averageTokensSaved":40769}
```

首轮 `?refresh=1` 读 6 份日志 0.21s，第二次 0.04s（revision 命中、全部跳过）。
serve 出去的 bundle 与源文件逐字节相同，只多一行 `sourceMappingURL` 注释——这也是判断
「客户端代码真的被服务了」而不是「读了旧文件的缓存」的最短证据。

## 卸载

```bash
dsh plugin --profile web remove dsh-step-compact
```

若曾手写 patch 行，一并删除，避免行残留导致找不到包。
