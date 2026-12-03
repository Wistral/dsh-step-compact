# 变更记录

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。
每条都写「为什么改」，因为本插件的几次改动都是在真实会话上踩出来的。

## [0.7.1] - 2026-12-03

首次公开发布（GitHub）带上的文档与打包修正。**代码与 0.7.0 完全相同**，只动了文档、许可证与测试的
路径解析，所以单独发一个补丁版号，避免把已发布的 `v0.7.0` 标签挪位置。

### 文档

- README 改为英文默认（`README.md`）+ 中文对照（`README.zh-CN.md`），两份顶部互链；设计论证、
  事故复盘、测试与冒烟步骤移到 `docs/`（`design.md` / `development.md`，各带中文版），README
  只留结论与链接。
- 补 `LICENSE`（MIT）。
- `package.json` 补 `repository` / `homepage` / `bugs` / `engines`，`files` 加中文 README 与 `docs/`，
  描述改为中英双语。

### 修复

- 测试不再写死本机安装路径（`/dsh-home`、全局 npm 前缀下的 schemastery），统一由 `test/env.mjs`
  探测；探不到真实 schemastery 时打印探测路径并跳过该组断言，而不是报失败。本机专属覆盖走
  `test/env.local`（已 gitignore，模板 `test/env.local.example`）。

## [0.7.0] - 2026-12-03

### 新增

- **换供应商前先压一次历史再上传**（`compactOnModelSwitch`，默认开；`switchRetainTokens`
  默认 8000）。为什么：前缀缓存**不跨供应商共享**，切供应商后把历史原样重传，在新端点那边
  全部算 cache-miss。现场是 2026-11-27 的资费事故——会话从 baidu（缓存命中 95.6%）被切到
  dds（39.6%），429 条消息里 20,582,901 输入 token，约 19.1M 是被重复计费的全价重传。
  实现挂在 `agent/request`（`next()` 返回的是**真正**要发出去的路由，effort 物化与别的插件
  改写都在里面），比对的是 `(provider, model)` 这一对：

  - **不同供应商的同名模型算不同模型**（缓存按端点走，不按模型名）；
  - 只换 `reasoningEffort` 不算换模型（2026-10-27 的 `deepseek-flash#high → deepseek-flash`
    每 1–3 秒一次，照 effort 压会变成每步一次摘要）；
  - 阈值以下不压（摘要开销不小于直接重传，净亏）；
  - **同一段历史只压一次**：`offpeak-model` 在 TIMEOUT/QUOTA 下会自动换模型，端点抖动时
    路由会来回跳，照「每次变化都压」会变成每跳一次付一次摘要钱。切换压缩与常规压缩共用
    同一套 Epoch 判据（压完要再涨一个压缩周期才值得重压）；
  - 切换压缩用更短的尾巴（目标端点此刻没有缓存留底）；
  - 只压一次、`minIntervalMs` 节流、**失败只告警不挡请求**（压缩是省钱的优化，
    装不下仍由内置 compaction-basic 的窗口压力兜底）。

### 修复

- **压不动的长会话会彻底停止压缩（deadlock）**。旧判据要求 `tokens < compactAtTokens` 才重新武装，
  压缩成功后 `armed` 置 `false`；如果压缩无法把表面压回阈值以下，这个重新武装的条件永不成立，
  之后每一步都在武装检查处直接返回。现场：2026-11-27 一个长会话 369 次采样，上下文长度稳定在
  124k–325k，`compactAtTokens=80000` 永远够不着，该会话最后一次真正压缩停在 11-27 02:06:46。
  压缩引擎本身没问题，是「武装」的门槛设错了。
- 新增基准 + 周期判据：压完记下**压缩后第一次观测到的长度**作为 `baseline`，
  重新武装的线是 `max(compactAtTokens, baseline + cycle)`，
  其中 `cycle = max(compactAtTokens - retainTokens, ceil(compactAtTokens * 0.1), 1)`。
  压不动时按压缩周期重复尝试，不会退化成每步一次摘要调用，也不会卡死。
- 基准在「压缩后的下一次观测」才记录：`maybeCompact` 手里的 `tokens` 是压缩前的长度，
  拿它当基准会让下一次判据立刻满足，等于把重新武装作废。
- `too early`（引擎嫌摘要不比被遮蔽内容小）同样记基准 —— 否则表面稳定不涨时每次仍会重试一次。

### 改动

- 日志里 `reached` 后面的数值现在是动态门槛，有基准时会附带 `(baseline … + cycle …)`，
  排查时能直接看出门槛是不是在跟着实际长度走。
- `test/mock.mjs` 新增一组回归用例钉住这个死锁：越线压一次 → 长度不变不连压 → 再涨一个压缩周期重试 →
  周期内小涨不触发 → 门槛跟着基准走。
- README 的「运行行为」「重新武装的判据」「已知边界」三处同步，并说明旧判据为什么是死锁。

## [0.6.1] - 未发布

### 修复

- **统计扫描会把 Host CPU 钉死（实测 ~3 核）**。根因是 `stale()` 拿「上一轮 `complete`」当判据：
  `complete` 只在整份库存被消费完时才为 true，而本机 1855 个会话、68 份 >6 MB 的日志，
  单轮预算内根本扫不完，于是 `complete` 永远是 false → 每次前端 2 秒轮询都判定 stale →
  每轮都重新枚举 + 重读大日志 → 扫描排满所有核。
  - `scanOnce()` 重写成本轮工作量记账：`backlog` = 本轮开始时**去重后真正待读**的会话数，
    读一个减一；归零才算 `done`（`complete` 保留为同义字段给缓存/前端兼容）。
  - 新增 `finishRound()`：本轮收工记 `finishedAt` / `done` / `cooldownUntil`，
    预算用尽歇 `SCAN_COOLDOWN_MS`（10 分钟），正常收工但仍有积压至少歇
    `SCAN_COOLDOWN_MIN_MS`（2 分钟）。
  - `stale()` 改成按**时间**判：运行中或冷却期内一律不 stale；`generatedAt` 只在扫完的那轮刷新，
    否则按 `SCAN_FRESH_MS`（5 分钟）过期。
- **读大日志会把 2 秒轮询卡住**：解压是同步的，连续读几份几十 MB 的日志会让 `/api` 响应迟到。
  现在每读完一个会话 `setImmediate` 让出一次事件循环（`yieldLoop`），并且按大小分流：
  ≤8 MB 的并发 2 先扫，预算还有富余才动大日志、并发 1（`BIG_LOG_BYTES` / `BIG_LOG_CONCURRENCY`）。
- 单轮预算从 120 秒降到 45 秒（`SCAN_MAX_MS`）：预算越长，单次请求的最坏延迟越长；
  剩下的交给冷却后的续扫，总量照样能补齐。

### 改动

- 统计卡片的进度行多一个中间态：没收完但有积压时显示
  `已扫 N 个会话，还剩 M 个待读（后台续扫）`，不再把半份数据说成「已扫完」。
- `scan.fresh` 只在「整份库存都对上号且没过期」时为 true；冷却期内的 false 不再靠 `stale()` 反推。
- `test/stats.mjs` 增加到 54 条，新增一组「预算打断 → 冷却 → 冷却期内轮询不重扫 → 冷却到期续扫」
  的回归用例，钉住这次缺陷。
- README 同步（预算 45 秒、冷却语义、分流与让出事件循环）。

## [0.6.0] - 未发布

### 新增

- **自带设置页 tab**「上下文压缩」（设置 → 内置插件，`order: 20`）：一页两张卡，参数与历史收益
  放在一起。`apply` 里登记 `settings.configure({ auto: false }, ctx.fiber)` 关掉自动生成的 schema 页，
  否则同一个插件会在「内置插件」里出现两份。
  - 可改字段 = `Config` 里 7 个 `.volatile()` 键：`compactAtTokens` / `retainTokens` /
    `minIntervalMs`（按分钟输入，×60000 存回）/ `trigger` / `skipInboundSteps` / `logLevel` /
    `tooEarlyPattern`。写入走客户端 `configForms.get('step-compact').mutate(...)`，与自动页同一个
    入口、同一个 `user` 层；清空输入框发 `unset`，回落到补丁层与默认值，不把「没改」固化成覆盖。
  - `hookPreStep` / `hookTurnStopping` 按**只读**列出：它们必须在 `apply` 里执行，故意不标 volatile，
    宿主 `write` 会以 `Config field "hookPreStep" is not volatile` 拒绝。改它们要动 profile 补丁行。
  - `retainTokens` 越界时卡片给提示行（运行期会钳到阈值一半并告警一次），保存失败/revision 过期
    在卡片内显示，不弹窗。
- **历史收益统计**：`GET /api/step-compact/stats`（挂在可选依赖 `connection.fetch` 上，
  `ctx.effect` 带 disposer），聚合**全 profile 所有历史会话**的 `compaction` 事件。
  - 收益口径用 `summary.shadowedTokenCount`（真的从上下文里消失的量）求和，
    **不**把 `usage.totalTokens`（摘要调用花掉的成本）算作收益；
    `turn === null` 记手动（`/compact`），`compaction/prune` 单独统计。
  - 展示：已省下的 token / 受影响会话 / 手动·自动 / 工具结果裁剪 四个汇总数字，最近压缩与
    收益最高的会话两张表，外加扫描进度、失败原因、缓存文件与生成时间。
  - Host 侧缓存 `$DSH_HOME/storages/step-compact-stats.json`，按每个会话日志的 `revision`
    增量更新；首屏最多等 2.5s 拿真实数字，等不到先回 `scan.running` 进度、前端每 2s 续拉；
    单轮扫描 120s 预算、缓存 5 分钟过期、`?refresh=1` 强制重扫；单个坏日志只计入
    `scan.failed` 与 `scan.lastError`，不拖垮整份统计。
- **客户端 bundle** `client.js`（`dsh.client.platform = 'web'`，`exports["./client"]`）：手写
  hyperscript、无 JSX 编译步骤、不引入 react 依赖，主题色全部走 `--dsw-alias-*` token；
  拿不到 `slots` 时不注册也不抛，拿不到 `configForms` 时参数卡降级为只读，拿不到统计接口时
  只影响统计卡。
- 测试：`test/stats.mjs`（48 条）、`test/client.mjs`（110 条，配 `test/mini-react.mjs` 手写
  迷你 react 宿主），`test/mock.mjs` 增到 41 条并钉住路由形状 / `settings.configure` 调用形态。

### 改动

- `package.json`：`files` 增加 `client.js` 与 `CHANGELOG.md`，`exports` 增加 `./client`，
  新增 `dsh.client` 段；`scripts.test` 串起四个测试文件。
- README 增补「设置页」「历史收益统计」「编码与统计口径」「设置页与统计接口的端到端冒烟」四节。

### 说明

- 装/升级后需要**重启一次 `dsh web`**（`dsh.client` 让 boot 清单多一个客户端模块，属 bundle
  清单变更）；之后调参与看统计都只靠刷新页面，不重启进程。

## [0.5.0] - 2026-10-10

### 修复

- **0.4.0 在线上「GUI 里没有任何参数配置入口」**：0.4.0 只走 CJS `createRequire` 解析 schemastery，
  而它的 CJS 入口 `lib/index.cjs` 会 `require()` ESM-only 的 `@deepseek-ai/cosmokit`，启动期并发
  加载时抛 `ERR_REQUIRE_ESM_RACE_CONDITION`；解析失败 → `Config === undefined` → Loader 记
  `schema=absent` → 设置页不显示该插件（插件本体照跑，所以症状很隐蔽）。
  改为 **ESM 动态 `import()` 优先、CJS 兜底**，并新增 `test/schema-resolution.mjs`（7 条断言）
  在两个独立沙箱里分别钉住「降级不抛」与「schema 生效」。

## [0.4.0] - 2026-10-09

### 新增

- `export const Config`（schemastery）声明 9 个键，loader 在**激活前**校验并填默认值，非法值报
  字段路径（如 `$.compactAtTokens expected number but got abc`）。
- 7 个键标 `.volatile()`：热改只写引用、不重跑 `apply`，立即生效；
  `hookPreStep` / `hookTurnStopping` **故意不标**——它们决定挂不挂钩子，标了会变成既不生效也不
  报错的静默空操作，不标则触发整行重载。

### 改动

- `retainTokens ≤ compactAtTokens / 2` 由插件自己校验（schema 表达不了跨字段关系）：装载时报错，
  热改成非法组合时运行期钳到一半并告警一次。

## [0.3.0] - 2026-10-05

### 改动

- 压缩改为**步级触发**：`agent/pre-step`（主力）+ `agent/turn-stopping`（兜底）。只挂回合结束的话，
  长回合会话会在一整个回合里任由上下文涨到几倍阈值。
- 插件**自己选压缩区间**（`compactRegion`），保留 `retainTokens` 的尾部原文且不切断工具调用对。
  把选择权交给引擎意味着只留最后一个表面节点，agent 刚读过的东西全被换成摘要，实战表现是同一批
  文件被反复重读；引擎以「区间不合法 / 摘要压不小」拒绝时退回 `compactIfNeeded`。

## [0.2.0] - 2026-09-24

### 修复

- 挂载点从 `agent/pre-step` 改到 `agent/turn-stopping`：pre-step 发生在用户消息**上屏之前**，
  在那里压缩会把「消息上屏」卡在一次摘要调用后面。（0.3.0 起重新挂回 pre-step，但加了
  `skipInboundSteps` 跳过带入站消息的那一步。）

## [0.1.0] - 2026-09-22

### 新增

- 首版：按会话**累计** token 台阶触发压缩。

### 修复

- 判据改为**上下文长度阈值**（`compactAtTokens` + 回落重新武装）。累计量只增不减，会把
  「每花掉 N token 压一次」变成硬配额：在本工作区那个累计 18.8M token 的长会话上，
  `reached >= target` 在每一步都成立 → 每步都压一次，实测三个会话在半小时内各压了 42–46 次、
  花掉 150 万 token 的摘要成本。见 README「已修复的缺陷」一节。
- 台阶基线对齐到装载时的累计量（已被上一条取代）。
- 挂载行只在包内 `cordis.patch.yml` 声明一次：两层都 `insert` 同一个 id 会让整个 profile
  起不来（`duplicate loader entry id: step-compact`）。

[0.7.1]: https://github.com/Wistral/dsh-step-compact/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Wistral/dsh-step-compact/compare/v0.5.0...v0.7.0
[0.6.1]: https://github.com/Wistral/dsh-step-compact/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Wistral/dsh-step-compact/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Wistral/dsh-step-compact/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Wistral/dsh-step-compact/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Wistral/dsh-step-compact/compare/v0.2.0...v0.3.0
