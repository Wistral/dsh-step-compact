# dsh-step-compact

一个 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 宿主插件：当**当前上下文长度**越过你设的阈值时压缩一次会话上下文。判据按**步**计算而不是每回合一次，并且压缩时把会话尾部原样保留下来。

[English](README.md) | 中文

## 为什么需要它

Harness 自带的 `compaction-basic` 在上下文达到模型窗口的一定比例（默认 80%）时压缩。作为兜底这是对的，但作为花费策略很糟：

- **长回合根本碰不到它。** 一个回合能连跑几百次工具调用；窗口 1M 时要到约 800K 它才动手，下面那一段全按原价发出去。
- **累计 token 配额会误伤。** 本插件早期版本按「会话累计用量每跨 N token 压一次」触发。累计量只增不减，那就是硬配额——把已经压成摘要的历史又压一遍，在真实会话上变成每步一次摘要调用。上下文长度不一样：压完会回落，天然自限。
- **引擎自选的区间几乎不留东西。** `compactIfNeeded` 用 `retainTokens=0` 压缩，只留最后一个表面节点。agent 随后忘了刚读过的文件、再去读一遍：实测有一次 212 KB 的文档被整读 240 次。

本插件把触发条件换成绝对上下文长度阈值，自己算压缩区间以保住可配置的尾部，并增加了一个触发点：请求发往**另一个供应商**之前先压一次，因为前缀缓存不跨供应商共享。

## 工作原理

- **判据**：`ctx.tokenMeter.measure(session).totalTokens`（provider 实测，含命中缓存的输入）；拿不到 tokenMeter 时退回 `contextPressure` 投影。
- **两个挂载点**：`agent/pre-step` 是主力（拦住**回合内**的增长）；`agent/turn-stopping` 是兜底（处理最后一步之后才越线的情况）。
- **按周期重新武装，而不是按「回落到底线以下」**：压缩后把观测到的长度记成基准，再涨满一个压缩周期（`compactAtTokens - retainTokens`，下限取阈值的 10%）才允许再压。压不到阈值以下的会话仍然每周期重试一次，不会死锁。
- **自选区间**：至少保留 `retainTokens` 的尾部原文，绝不切断 assistant 工具调用与它的结果，绝不动 system 节点。表面节点与计价节点列表对不上时退回引擎自己的选择。
- **切模型压缩**（`compactOnModelSwitch`）：请求派发前比对 `(provider, model)` 这一对，变了就用更短的尾巴先压一次。同供应商换模型也算——缓存键包含模型名。
- **全部可运行期配置**：11 个配置键，其中 9 个热更新；另外两个决定是否挂载钩子，改它们会重载该行（同样不用重启进程）。自带设置页画表单和收益报表。

## 快速开始

```bash
# 从 tarball 安装（推荐：profile 的 node_modules 能解析到 schemastery，设置页与配置校验都在）
npm pack
dsh plugin --profile web add file:./dsh-step-compact-0.7.0.tgz

# 从源码目录安装（没有 node_modules → schema 退化为 absent；行为一致，只是设置页没有字段）
dsh plugin --profile web add link:/path/to/dsh-step-compact
```

这条命令会把依赖写进 `profiles/web/package.json`，并把包追加到 `dsh.profile.bundles`。挂载行本身只在包内 `cordis.patch.yml` 声明一次——加第二处声明之前先看 [duplicate-id 陷阱](docs/development.zh-CN.md#千万别在第二层再-insert-同一个-id)。

调参写在任意一层按 id 命中的补丁里（home 层方便，且立即生效）：

```yaml
# $DSH_HOME/cordis.patch.yml
- id: step-compact
  config:
    compactAtTokens: 60000
    retainTokens: 20000
    logLevel: warn
```

补丁语义是**整块替换 config**，不做深合并。没写的键回落到 schema 默认值，但要注意 `retainTokens ≤ compactAtTokens / 2`：装载时会校验，违反就（很响地）拒绝激活该行。

只有 bundle 级别的改动（增删包、改插件代码）才需要重启 `dsh web`；只改 config 的补丁不用重启。

## 配置

11 个键都在 `index.js` 里由 `export const Config` 声明，loader 在激活前校验并填默认值；默认值只有一处，就是 `DEFAULT_CONFIG`。

| 键 | 默认 | 含义 | 热更新 |
|---|---|---|---|
| `compactAtTokens` | `100000` | 上下文长度达到该值触发一次压缩 | 是 |
| `retainTokens` | `40000` | 原样保留的尾部 token 数（从表面末尾往前累加） | 是 |
| `minIntervalMs` | `60000` | 同一会话两次**尝试**之间的最小间隔 | 是 |
| `trigger` | `'context-overflow'` | 退回 `compactIfNeeded` 时上报的触发原因（`'context-overflow'` \| `'pressure'`） | 是 |
| `skipInboundSteps` | `true` | 跳过带入站用户消息的那一步（见下） | 是 |
| `logLevel` | `'info'` | `'silent'` \| `'warn'` \| `'info'` | 是 |
| `tooEarlyPattern` | `'not smaller than the shadowed'` | 识别引擎「时机偏早」拒绝文案的大小写不敏感子串；空串关闭该特判 | 是 |
| `compactOnModelSwitch` | `true` | 派发到不同 `(provider, model)` 之前先压一次 | 是 |
| `switchRetainTokens` | `8000` | 切模型压缩时用的更短尾巴 | 是 |
| `hookPreStep` | `true` | 是否挂 `agent/pre-step` | 该行重载 |
| `hookTurnStopping` | `true` | 是否挂 `agent/turn-stopping` | 该行重载 |

前 9 个键标了 `.volatile()`：loader 就地把新值写进引用，不重跑 `apply`。两个钩子开关**故意不标** volatile——它们是在 `apply` 里注册钩子时读的，纯 volatile 变更只会变成「既不生效也不报错」的静默空操作；不标 volatile 则让 loader 重载该行。

`skipInboundSteps` 默认 `true`，因为 `agent/pre-step` 跑在用户消息被 append 到会话**之前**。在那里压缩，等于让消息气泡排在整次摘要调用后面：队列条已经消失，界面看起来卡住几十秒。工具调用之后的延续步没有待上屏气泡，而且正是上下文涨得最快的地方。想在接受这点延迟的前提下当步就压，把它设成 `false`。

## 设置页与收益报表

装好重启一次后，**设置 → 内置插件** 里会多出「上下文压缩」这个 tab（`order: 20`），两张卡：

- **参数**：9 个可热改的键，走与自动生成页完全相同的 `configForms` 入口（`mutate([{op:'set'|'unset', path, value}], revision)`，写 user 层，namespace 是 `step-compact`）。存完立即生效；清空输入框写 `unset`、回落到补丁层与默认值，而不是把「没改过」固化成一份覆盖。
- **收益**：聚合全 profile 已落盘的 `compaction` 事件——真正从上下文消失的量（`summary.shadowedTokenCount`）、受影响会话数、手动与自动（`turn === null` 即 `/compact`）、工具结果裁剪与整段压缩分开统计，以及摘要本身的开销（记为成本，绝不冒充收益）。

插件在 `apply` 里登记 `settings.configure({ auto: false }, ctx.fiber)`，关掉自动生成页，避免同一个插件在列表里出现两份。统计数据走 `connection.fetch` 上的 `GET /api/step-compact/stats`；`/api` 载体本身已做 Host/Origin 与浏览器认证，处理器不再自己写第二道信任栅栏。

枚举全部历史日志是本插件最贵的操作，所以结果缓存在 `$DSH_HOME/storages/step-compact-stats.json`，之后按每个会话的 `revision` 增量更新。首屏最多等 2.5 秒拿真实数字，等不到就先回进度（`scan.running` +「已读 N / 共 M」）；单轮有 45 秒预算，小日志先读；没读完的一轮进冷却期，而不是每次 2 秒轮询都重扫。单个坏日志计入 `scan.failed`，不拖垮整份报表。新鲜度 5 分钟，`?refresh=1` 强制重扫。

## 与 `compaction-basic` 的关系

两者读同一个量；本插件跟绝对数值比，内置跟 `floor(contextWindow × thresholdRatio)`（0.8）比。互不冲突：内置仍是兜底，1M 窗口下到 800K 才动手。本插件优先用自己的区间调 `engine.compactRegion(start, end, agent, signal)`，算不出来或被引擎拒绝时退回 `compactIfNeeded`。两者都挂 `agent/pre-step`、串联执行；内置阈值远高，实际只有本插件动手。想让内置完全不触发，在补丁层给 `compaction-basic` 设 `auto: false`。

## 已知限制

- 表面太小压不动：固定 envelope 加摘要自身的框架开销大于被遮蔽的内容。此时插件解除武装、记基准，等下个周期重试。
- 保留尾巴有下界：剪切点不落在工具结果上，所以可能有一个 assistant 调用/结果对让表面停在阈值之上。
- 假设两个内部形状保持对齐（`session.surface.nodes` 与 `ctx.tokenMeter.measure(session).nodes`）。不一致时返回 `undefined`、交给引擎选，只是丢掉尾部保证，不会崩。
- 每次压缩都会作废 prompt 前缀缓存，别为了少重读把 `retainTokens` 调得很小。
- `armed`、基准、节流戳都在内存里按会话存；进程重启后按当前长度重新判断。
- 「时机偏早」的判定匹配引擎的错误文案——那是裸 `Error`，没有错误码。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/design.zh-CN.md](docs/design.zh-CN.md) | 挂载点、区间选择、切模型压缩、重新武装的判据 |
| [docs/development.zh-CN.md](docs/development.zh-CN.md) | 测试套件、隔离 home 的冒烟测试、duplicate-id 陷阱、事故复盘 |
| [docs/design.md](docs/design.md) · [docs/development.md](docs/development.md) | English versions |
| [CHANGELOG.md](CHANGELOG.md) | 每个版本的变更与原因 |

## 许可证

[MIT](LICENSE)