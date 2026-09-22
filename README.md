# dsh-step-compact

按**会话累计 token 跨过 N 级台阶**触发一次上下文压缩的 DSH host 插件。

- 判据是「整个会话日志里提供方上报用量的累计和」，**含命中缓存的 token**
  （`cacheReadTokens` + `cacheWriteTokens`），不是「当前请求占模型窗口的比例」。
- 默认每 50000 token 一级台阶：累计过 50K 压一次，过 100K 再压一次，依此类推。
- 一级台阶只压一次；累计量不会因压缩回落（被遮蔽的历史仍然计费），所以台阶是单向里程碑。
- 台阶基线是**插件第一次看到该会话时的累计量**：装入之前已经跨过的历史台阶不补压
  （早期版本从 0 起算，在累计 20M 的老会话里变成「每个 pre-step 压一次」，见
  [已知缺陷](#已修复的缺陷装入老会话时逐级补压)）。

## 与内置 compaction-basic 的关系

内置后端的判据是 `ctx.tokenMeter.measure(session).totalTokens` 对
`floor(contextWindow × thresholdRatio)`——**单次请求的规模**，每次请求归零重算
（见 `@deepseek-ai/dsh-compaction-basic` 的 `thresholdTokens` 解析）。本插件读的是另一个
数据源：`dsh-token-meter` 注册的 host 投影 `tokenUsage.totals`，即
「durable provider usage accumulated across the complete durable log」。

两者互不干扰：内置后端仍以默认 80% 窗口作为兜底；本插件只在自己那一级台阶被跨过时，
以 `compactIfNeeded(agent, 'context-overflow', ...)` 走一次「绕过常规阈值」的压缩。
不想要内置触发时，可以另在 profile 补丁里把 `compaction-basic` 的 `auto` 设为 `false`。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `stepTokens` | `50000` | 台阶宽度：累计用量每跨过该值的整数倍触发一次压缩 |
| `baseTokens` | `0` | 台阶起点；`50000` 表示从 50K 之后才开始记第一级。装在老会话上时，插件首次见到会话会把基线对齐到当时的累计量，`baseTokens` 只是叠加在它之前的偏置 |

> **台阶宽度的现实感**：累计量里 97% 是 `cacheReadTokens`（每步重读整个 prompt），
> 实测每步约 +24K～31K。`stepTokens: 50000` 因此等价于**每 2 步压一次**，
> 单次摘要约 35K token——把台阶调到百万级才接近「偶尔压一次」的直觉。
> 实测数据见 [已知缺陷](#已修复的缺陷装入老会话时逐级补压)。

## 安装

```powershell
dsh plugin --profile web add link:D:/dsh-all/dsh-mng/dsh-step-compact
```

这一步只做两件事：把 `link:` 写进 `profiles/web/package.json` 的 `dependencies`，并把
`dsh-step-compact` 追加进 `dsh.profile.bundles`。**挂载行由包内 `cordis.patch.yml` 的
`insert` 声明，且只在那里声明一次。**

调参写**任意一层**的 id 命中 config 覆盖即可，推荐 home 层
`$DSH_HOME/cordis.patch.yml`（`patchReload: live`，改完即时生效）：

```yaml
- id: step-compact
  config:
    baseTokens: 0
    stepTokens: 50000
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
dsh web --help                                  # 末行出现 [step-compact] armed: base=0, step=50000
dsh --profile web --dump-config | Select-String step-compact   # 恰好一行，无 not found 警告
```

bundle 清单变更（新增/移除包）需要重启 `dsh web`；之后调 `stepTokens` 走
`patchReload: live`，改文件即生效。

## 运行行为

在 `agent/pre-step`（每次请求派生前）检查一次：

1. 读 `ctx.sessionProjections.stateOf(session, 'tokenUsage').totals`，四桶求和得累计量。
2. `bracket = floor((累计量 - baseTokens) / stepTokens)`；只朝**下一级**推进
   （`target = 已触发级数 + 1`），一次 pre-step 最多压一次，不会一步连压多级。
3. 取压缩引擎：`ctx.get('agentPresets').serviceFor(agent, 'compaction')`，
   web 之外（如 headless 没有 agentPresets）回退 `ctx.get('compaction')`。
4. 调用 `compactIfNeeded(agent, 'context-overflow', signal)`：
   - 成功 → 记下该级台阶，日志一行 `cumulative=… boundary=… → condensed start-end`；
   - 返回 `null`（此时没有可缩减的段落）→ 记下该级继续推进；
   - 抛 `summary is not smaller than the shadowed content` → 视为「台阶早于可压缩内容」，
     记下该级，避免每个 pre-step 空转一次摘要调用；
   - 其它异常（网络、摘要模型不可用…）→ **不记账**，下个 pre-step 重试同一级。

日志前缀 `[step-compact]`，用 `dsh web` 的终端或 `$DSH_HOME/dsh-restart-auto.log` 观察。

### 已修复的缺陷：装入老会话时逐级补压

第一版把 `baseTokens` 默认 0 当成基线，而基线的大小由会话**建立以来**的累计量决定。
把它装到本工作区那个累计已经 18.8M token 的长会话上时：

- `reached = floor(18.8M / 50000) = 376`，`target` 从 1 起步、每个 pre-step 只加 1；
- 于是 `reached >= target` 在**每一个** pre-step 都成立 → 每步都压一次；
- 每次成功压缩都真的发起一次摘要 LLM 调用（约 35K token）并把摘要注入表面。

实测（2026-09-23 02:11:53–02:41:41，同一个 web 进程内的长会话）：

| 会话 | 摘要有记录次数 | 摘要累计花费 token | 相邻两次压缩之间隔了几个 agent step |
|---|---|---|---|
| `session-48fd4e69…`（本会话） | 46 | 1 590 518 | `{1: 46, 42: 1}` → 几乎每步一次 |
| `session-faa5b56e…` | 44 | 1 533 320 | `{1: 24, 2: 26}` |
| `session-53287068…` | 42 | 1 614 415 | `{0: 1, 1: 41}` |

同时排除了内置后端的嫌疑：内置阈值是 `floor(contextWindow × 0.8)` =
`floor(1 000 000 × 0.8)` = 800 000 token（`dsh-compaction-basic/lib/index.js:15`、`:111`），
而同一时刻 `contextPressure.pressureTokens` 只有 54 005。

修法：`maybeCompact` 在首次见到某会话时把 `firedBracket` 对齐到 `bracketOf(当前累计量)`
并直接返回——之后的台阶都从「现在」开始数。用假 ctx 驱动 pre-step 的回归脚本：

```
node .tmp-mock.mjs 18800000 8    # 修复前：8 个 pre-step → 8 次压缩调用
node .tmp-mock.mjs 18800000 5    # 修复后：5 个 pre-step → 2 次（每 50K 一级）
```

## 已知限制

- **台阶早于内容**：会话刚开始时，固定 envelope（系统提示 + 工具 schema + skill）就值好几 K
  token，而可压缩的对话表面还很小。此时压缩引擎会以
  `summary is not smaller than the shadowed content` 拒绝，本插件把该级台阶跳过、等下一级。
  实测：表面约 400–500 token 时必然如此；表面上千 token 后才压得动。
- **状态不跨进程重启**：已触发级数记在内存（按 `session.id`）。重启后插件重新对齐到
  「重启时的累计量」，不会重放历史台阶、也不会漏压未来的台阶。
- **累计量不回落**：压缩只减少未来的请求体积，已花掉的 token 不会退回，所以这里得到的是
  「每花掉 N token 压一次」的硬配额语义，而不是「上下文回到 N 以下」。
- 子代理有自己的会话与自己的累计量，各自独立计台阶。

## 验证

`dsh-step-compact-smoke.ps1` 在隔离 `$DSH_HOME` 里跑真实会话（不碰正式 profile）：

```powershell
powershell -File .\dsh-step-compact-smoke.ps1 -StepTokens 12000
```

隔离目录：`D:\dsh-all\dsh-mng\.tmp-step-compact-smoke`（`node_modules` 用 junction 借用正式
profile，`cordis.patch.yml` 只挂本插件）。

已跑通的证据：

| 场景 | `stepTokens` | 日志结果 |
|---|---|---|
| 读 1 个大文件 | 50000 | `cumulative=65913 boundary=50000 bracket=1 → condensed 8-33`，回合 exit 0 |
| 读 1 个大文件 | 12000 | `cumulative 28140 reached 24000 → condensed 8-26`，回合正常收尾 |
| 读 AGENTS.md（表面小） | 6000 | `bracket=1`/`bracket=2` 两次 `too early` → `bracket=3` `condensed 8-30`，每次跨级只尝试一次 |

第三行是「台阶早于内容」的实测：前两级时表面都在 400–500 token，压不动；累计到 26066、
表面长大之后，同一条路径立刻压缩成功。没有那层降级处理，这里会变成每个 pre-step 都发起一次
注定失败的摘要调用。

隔离环境用 `--profile headless`（无 `agentPresets`）验证，因此走的是 host 平面的
`ctx.compaction` 回退路径；web profile 走 preset 作用域路径，两条都在代码里。

## 卸载

```powershell
dsh plugin --profile web remove dsh-step-compact
```

若曾手写 patch 行，一并删除，避免行残留导致找不到包。