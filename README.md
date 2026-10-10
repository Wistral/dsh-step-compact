# dsh-step-compact

按**上下文长度达到阈值**触发一次上下文压缩的 DSH host 插件。

- 判据是「当前上下文长度」——下一次请求要发出去的 prompt 规模，取
  `ctx.tokenMeter.measure(session).totalTokens`（provider 实测，含命中缓存的输入）；
  拿不到 tokenMeter 时退回 `contextPressure` 投影的 `projectedTokens`。
- 达到 `compactAtTokens`（默认 100000）压一次；压完等上下文回落到阈值以下**重新武装**，
  下次再涨上来才再压。所以压完不会连着压，也不会把历史一次性全补掉。
- **不是累计用量判据**。累计量只增不减，会把「每花掉 N token 压一次」变成硬配额；
  上下文长度会随压缩回落，天然自限。早期版本用累计量，已在真实会话上出过事故，
  见 [已修复的缺陷](#已修复的缺陷累计用量版本在每个回合补压历史台阶)。
- **步级 + 回合级两个挂载点**：`agent/pre-step`（延续步）是主力，`agent/turn-stopping`
  （回合结束）兜底。只挂回合结束的话，长回合会话会在一整个回合里任由上下文涨到几倍阈值，
  见 [挂载点](#挂载点步级--回合级兜底)。
- **自己选压缩区间**，保留 `retainTokens` 的尾部原文、且不切断工具调用对。把选择权交给引擎
  意味着只留最后一个表面节点，agent 刚读过的东西全被换成摘要，实战表现是同一批文件被反复
  重读，见 [为什么不用引擎自己的区间](#为什么不用引擎自己的区间)。
- **关键参数都可配**（0.4.0 起）：9 个键由 `export const Config` 声明，loader 在激活前校验；
  调参键走 `.volatile()` 热更新、开关类键触发该行重载，两者都不用重启进程。见 [配置](#配置)。
- 声明 schema 用的 schemastery 走**动态解析**（0.5.0 起 ESM 优先、CJS 兜底）：解析失败时降级为
  「无 schema、无参数入口」并在日志里写明原因，而不是像 0.4.0 那样静默降级——
  见 [schema 缺失时的退化](#schema-缺失时的退化)。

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

三个数值键与 `trigger` / `skipInboundSteps` / `logLevel` / `tooEarlyPattern` 标了 `.volatile()`：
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

## 安装

```bash
# 正式部署：打进 tarball 安装（profile 的 node_modules 里能解析到 schemastery → schema 生效）
dsh plugin --profile web add file:/path/to/dsh-step-compact-0.5.0.tgz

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

## 运行行为

两处钩子都只是「到点了就调一次 `maybeCompact`」，判断逻辑完全相同：

1. `tokens = ctx.tokenMeter.measure(session).totalTokens`（缺 tokenMeter 时退回
   `contextPressure.projectedTokens / pressureTokens / surfaceTokens`）。
2. `tokens < compactAtTokens` → 标记「已武装」并**清掉节流戳**（这样回落再涨上来算一次
   新的跨越），直接返回。
3. `tokens >= compactAtTokens`：
   - 未武装（上次压过还没回落）→ 返回，不动手；
   - 距上次尝试不足 `minIntervalMs` → 返回（只节流「压不动」的空转）；
   - 否则自选区间（见上一节）调 `compactRegion`，失败则退 `compactIfNeeded`：
     - 成功 → **解除武装**，等回落；日志
       `[pre-step] context=… reached … → condensed start-end`；
     - 返回 `null`（区间为空：表面全在保留尾巴里）→ 保持武装，节流后重试；
     - 抛 `summary is not smaller than the shadowed content` → 视为「表面还太小」，
       **解除武装**，等回落再重新武装，避免每步空转一次注定失败的摘要调用；
     - 其它异常（网络、摘要模型不可用…）→ 保持武装，节流后重试。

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

结论：**改用上下文长度判据**（`compactAtTokens` + 回落重新武装），并且不再有任何
「历史台阶」需要补——阈值比较的是瞬时长度，不是只增不减的累计量。

## 已知限制

- **表面太小压不动**：会话刚开始时，固定 envelope（系统提示 + 工具 schema + skill）就值
  好几 K token，而可压缩的对话表面还很小；摘要本身还有约 600–700 token 的固定框架开销，
  所以引擎会以 `summary is not smaller than the shadowed content` 拒绝。本插件此时解除武装、
  等上下文回落再重新武装；配合 `minIntervalMs` 不会退化成每步一次失败调用（步级检查会让
  这个分支的命中次数变多，日志里能直接看到）。
- **保留尾巴有下界**：剪切点不能落在工具结果上，所以「assistant 工具调用 + 它的结果」这个对
  永远不会被拆开。若此刻可压内容只有这一个对，`selectCompactRange` 返回 `null`、本步不压。
- **依赖两个内部形状**：`session.surface.nodes` 与 `ctx.tokenMeter.measure(session).nodes`
  必须等长同序。两者不一致（上游改了表面折叠逻辑）时自选区间返回 `undefined`，插件自动退回
  引擎自己的选择，只是丢掉「保留尾巴」这个好处，不会崩。
- **压缩会作废 prompt 前缀缓存**：表面被 checkpoint 替换后，之前的 prefix cache 不再命中，
  每次压缩都要重建一次。所以 `retainTokens` 不要为了「少重读」调到很小——压得越勤，重建越多。
- **阈值比较的是瞬时长度**：上下文在阈值附近来回时，理论上可能连续跨越两次（压完没降下去
  就再压）。实际不会——压缩成功必然让长度掉一大截，正好触发「回落重新武装」分支。
- **状态不跨进程重启**：`armed`/节流戳记在内存（按 `session.id`）。重启后按当前的上下文
  长度重新判断，不需要任何基线对齐。
- **长上下文不回落就一直不压**：如果表面大到压不动（引擎返回 `null`），插件只按
  `minIntervalMs` 重试；真正的兜底仍由内置的 80% 窗口路径承担。
- **压完仍可能停在阈值之上**：`retainTokens ≤ compactAtTokens / 2` 保证的是「保留尾巴 + 摘要」
  落回阈值以下，没有覆盖 system envelope（本机约 21K）特别大的情况。真发生时的表现是会话解除
  武装后不再压缩（有日志：先 `→ condensed`，之后长时间不再出现 `compacting`），不会再报错——
  判断方法就是看启动行里的阈值是否比 envelope + `retainTokens` 大得不够。
- **`tooEarlyPattern` 绑引擎文案**：引擎抛的是裸 `Error`、没有错误码，只能按消息里的子串认。
  上游改措辞后这个特判失效，退化成「每次都当真实失败告警并保持武装」——不致命，改配置里的正则
  即可，无需改代码。
- 子代理有自己的会话与自己的上下文长度，各自独立判断。

## 验证

### 逻辑回归（假 ctx + 假引擎，不起进程）

```
node test/mock.mjs
```

33 条断言，覆盖：system 头不进区间、保留尾巴按 token 累加、剪切点不切工具对、退无可退给
`null`、计价表不一致给 `undefined`、有入站消息的步不压、延续步越线即压、压完不连压、
`compactRegion` 被拒后退回 `compactIfNeeded`、`retainTokens` 超阈值一半时报错、两个钩子可单独
关闭、`skipInboundSteps: false` 当步就压、`trigger` 透传、自定义/清空 `tooEarlyPattern`、
`logLevel: silent` 不输出、`.volatile()` 引用对象被解引用且热改立即生效、热改成非法组合时钳制并
告警。测试用的假 ctx 带 `logger`，所以也顺带固定了「日志走 `ctx.logger` 而不是 `console`」。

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
npm pack                                    # → dsh-step-compact-0.5.0.tgz
tar -xzf dsh-step-compact-0.5.0.tgz
mv package "$H/profiles/headless/node_modules/dsh-step-compact"
mkdir -p "$H/profiles/headless/node_modules/@deepseek-ai"
ln -s /dsh-home/profiles/web/node_modules/@deepseek-ai/schemastery \
      "$H/profiles/headless/node_modules/@deepseek-ai/schemastery"
cat > "$H/profiles/headless/package.json" <<'JSON'
{ "name": "dsh-profile-headless", "private": true,
  "dependencies": { "dsh-step-compact": "file:/path/to/dsh-step-compact-0.5.0.tgz" },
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

## 卸载

```bash
dsh plugin --profile web remove dsh-step-compact
```

若曾手写 patch 行，一并删除，避免行残留导致找不到包。
