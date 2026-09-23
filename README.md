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
- 挂在 `agent/turn-stopping`（**回合结束**）而不是 `agent/pre-step`，为的是不把用户
  输入的「上屏」卡在一次摘要调用后面，见
  [为什么挂在回合结束](#为什么挂在回合结束而不是-agentpre-step)。

## 与内置 compaction-basic 的关系

内置后端的判据是 `ctx.tokenMeter.measure(session).totalTokens` 对
`floor(contextWindow × thresholdRatio)`（`thresholdRatio` 默认 0.8，见
`@deepseek-ai/dsh-compaction-basic` 的 `resolveCompactSpec`）。本插件读同一个量，但把
门槛换成**绝对值**：本机 `contextWindow` 是 1 000 000，内置要到 800 000 才动手，
本插件可以设在 100 000。

两者互不干扰：内置仍是兜底；本插件只在自己那次跨越时以
`compactIfNeeded(agent, 'context-overflow', ...)` 走一次「绕过常规阈值」的压缩。
不想要内置触发时，可以另在 profile 补丁里把 `compaction-basic` 的 `auto` 设为 `false`。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `compactAtTokens` | `100000` | 上下文长度达到该值触发一次压缩 |
| `minIntervalMs` | `60000` | 同一会话两次**尝试**之间的最小间隔，防「表面还压不动」时每个回合结束都空转 |

## 安装

```powershell
dsh plugin --profile web add link:D:/dsh-all/dsh-mng/dsh-step-compact
```

这一步只做两件事：把 `link:` 写进 `profiles/web/package.json` 的 `dependencies`，并把
`dsh-step-compact` 追加进 `dsh.profile.bundles`。**挂载行由包内 `cordis.patch.yml` 的
`insert` 声明，且只在那里声明一次。**

调参写**任意一层**的 id 命中 config 覆盖即可，推荐 home 层
`$DSH_HOME/cordis.patch.yml`（`patchReload: live`，改完即时生效，无需重启）：

```yaml
- id: step-compact
  config:
    compactAtTokens: 100000
    minIntervalMs: 60000
```

注意 patch 语义是**命中行替换整个 config，不深合并**——两个键都要重述。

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

```powershell
dsh web --help                                  # 末行出现 [step-compact] armed: compactAtTokens=…
dsh --profile web --dump-config | Select-String step-compact   # 恰好一行，无 not found 警告
```

bundle 清单变更（新增/移除包、改包内 `index.js`、改挂载点）需要重启 `dsh web`；之后调
`compactAtTokens` 走 `patchReload: live`，改文件即生效。

## 为什么挂在回合结束而不是 agent/pre-step

用户提交一条消息后，核心循环（`@deepseek-ai/dsh-agent-loop`）的顺序是：

1. `inbox.claim()` —— 消息被认领，Web 队列条消失；
2. `agent/pre-step` 瀑布 —— 插件的钩子在这里；
3. `step()` 里的 `session.append('user/message')` —— 消息**这时才**成为表面节点、才在
   对话里显示出来；
4. `buildRequest()` → `llm.stream()`。

钩子挂在第 2 步，就等于把「消息上屏」卡在整次摘要调用之后：队列条在第 1 步就消失了，
气泡要等第 3 步才出现，中间那几十秒界面看起来像没收到输入。

而第 3 步和第 4 步之间没有任何钩子（`agent/request` 瀑布在第 3 步**之前**就发了，请求体
也在第 4 步之前就冻结），所以插件无法把「上屏」提前——只能把压缩挪到上屏之后。

因此改挂 `agent/turn-stopping`（`step/end` 之后、`turn/end` 之前，回答已经上屏）：

- **显示路径完全回到上游行为**：空闲时提交立刻上屏，没有任何延迟；
- **「先压缩再处理输入」反而更强**：压缩在本回合就已完成，下一条输入到达时上下文已经是
  压缩后的，输入处理路径上不再有任何额外等待；
- 每个回合结束都会触发一次，重试能力不变，仍受 `minIntervalMs` 节流。

代价：**越过阈值的那一轮请求仍以压缩前的上下文发出**，压缩发生在该轮结束之后（阈值本来
就是「下一次请求的规模」的近似，实践中差一轮没有影响）。另外从回答结束到回合真正 `turn/end`
之间会有一次摘要调用的时间，这段时间 agent 仍是 running，此时提交的新消息按上游语义进队列
条（与「agent 正在跑」的表现一致）。

## 运行行为

在 `agent/turn-stopping`（每个回合结束、回答已经上屏之后）检查一次：

1. `tokens = ctx.tokenMeter.measure(session).totalTokens`（缺 tokenMeter 时退回
   `contextPressure.projectedTokens / pressureTokens / surfaceTokens`）。
2. `tokens < compactAtTokens` → 标记「已武装」并**清掉节流戳**（这样回落再涨上来算一次
   新的跨越），直接返回。
3. `tokens >= compactAtTokens`：
   - 未武装（上次压过还没回落）→ 返回，不动手；
   - 距上次尝试不足 `minIntervalMs` → 返回（只节流「压不动」的空转）；
   - 否则取引擎 `ctx.get('agentPresets').serviceFor(agent, 'compaction')`，
     web 之外（headless 没有 agentPresets）回退 `ctx.get('compaction')`，调
     `compactIfNeeded(agent, 'context-overflow', signal)`：
     - 成功 → **解除武装**，记下该会话已压，等回落；日志 `context=… reached … → condensed start-end`；
     - 返回 `null`（此刻没有可缩减的段落）→ 保持武装，受 `minIntervalMs` 节流后重试；
     - 抛 `summary is not smaller than the shadowed content` → 视为「表面还太小」，
       **解除武装**，等回落再重新武装，避免每个回合结束空转一次注定失败的摘要调用；
     - 其它异常（网络、摘要模型不可用…）→ 保持武装，节流后重试。

日志前缀 `[step-compact]`，用 `dsh web` 的终端观察。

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
  好几 K token，而可压缩的对话表面还很小，压缩引擎会以
  `summary is not smaller than the shadowed content` 拒绝。本插件此时解除武装、等上下文
  回落再重新武装；配合 `minIntervalMs` 不会退化成每个回合结束一次失败调用。
- **阈值比较的是瞬时长度**：上下文在阈值附近来回时，理论上可能连续跨越两次（压完没降下去
  就再压）。实际不会——压缩成功必然让长度掉一大截，正好触发「回落重新武装」分支。
- **状态不跨进程重启**：`armed`/节流戳记在内存（按 `session.id`）。重启后按当前的上下文
  长度重新判断，不需要任何基线对齐。
- **长上下文不回落就一直不压**：如果表面大到压不动（引擎返回 `null`），插件只按
  `minIntervalMs` 重试；真正的兜底仍由内置的 80% 窗口路径承担。
- 子代理有自己的会话与自己的上下文长度，各自独立判断。

## 验证

### 逻辑回归（假 ctx，不用起进程）

```
node .tmp-mock.mjs                          # 上下文 40K 起、每步 +10K、压缩后降到 30%
                                            # → 16 个回合结束里跨越两次，恰好 2 次压缩调用
node .tmp-mock.mjs --null-engine            # 引擎一直返回 null（压不动）
                                            # → 默认 minIntervalMs=60000 节流，整轮只尝试 1 次
```

### 真实会话冒烟（隔离 `$DSH_HOME`）

`dsh-step-compact-smoke.ps1` 在隔离 `$DSH_HOME` 里跑真实会话（不碰正式 profile）：

```powershell
powershell -File .\dsh-step-compact-smoke.ps1 -CompactAtTokens 30000
```

隔离目录：`D:\dsh-all\dsh-mng\.tmp-step-compact-smoke`（`node_modules` 用 junction 借用正式
profile，`cordis.patch.yml` 只挂本插件）。

隔离环境用 `--profile headless`（无 `agentPresets`）验证，因此走的是 host 平面的
`ctx.compaction` 回退路径；web profile 走 preset 作用域路径，两条都在代码里。

## 卸载

```powershell
dsh plugin --profile web remove dsh-step-compact
```

若曾手写 patch 行，一并删除，避免行残留导致找不到包。
