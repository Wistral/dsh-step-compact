# 设计说明

> 英文版：[design.md](design.md)。本文说明插件为什么这样实现；文中数字来自 1M 上下文窗口上的真实会话，是证据，不是要求。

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

## 事故复盘：累计用量版本在每个回合补压历史台阶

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
