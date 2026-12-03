# 开发与验证

> 英文版：[development.md](development.md)。所有步骤都不需要浏览器、网络或凭据；两个冒烟测试例外，它们会针对隔离的 `$DSH_HOME` 启动真实的 `dsh` 进程。

## 两处只在内网存在的路径

测试原先硬编码了 `/dsh-home` 与 `/usr/local/lib/node_modules/...`，换台机器就失败、看起来像插件坏了。现在统一走 `test/env.mjs` 解析，解析不到就**跳过**对应用例并打印找过的位置：

1. 显式覆盖：`DSH_HOME` / `DSH_SCHEMASTERY` / `DSH_BIN`；
2. `$DSH_HOME`（默认 `~/.dsh`）下 `web` / `headless` / `sdk` / `acp` 四个 profile 的依赖；
3. 全局 npm 前缀里 `@deepseek-ai/dsh/node_modules`。

```bash
node -e "import('./test/env.mjs').then(m => console.log(m.describeSearched()))"
```

## 测试套件

```bash
npm test                          # 四套一起跑
node test/mock.mjs                # 62 条：假 ctx + 假引擎下的插件逻辑
node test/stats.mjs               # 54 条：收益折叠、缓存与扫描状态机
node test/schema-resolution.mjs   # 9 条：schemastery 解析与降级
node test/client.mjs              # 114 条：浏览器半侧，无浏览器渲染
```

## 千万别在第二层再 insert 同一个 id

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

## 验证

### 逻辑回归（假 ctx + 假引擎，不起进程）

```
node test/mock.mjs
```

62 条断言，覆盖：system 头不进区间、保留尾巴按 token 累加、剪切点不切工具对、退无可退给
`null`、计价表不一致给 `undefined`、有入站消息的步不压、延续步越线即压、压完不连压、
`compactRegion` 被拒后退回 `compactIfNeeded`、`retainTokens` 超阈值一半时报错、两个钩子可单独
关闭、`skipInboundSteps: false` 当步就压、`trigger` 透传、自定义/清空 `tooEarlyPattern`、
`logLevel: silent` 不输出、`.volatile()` 引用对象被解引用且热改立即生效、热改成非法组合时钳制并
告警。测试用的假 ctx 带 `logger`，所以也顺带固定了「日志走 `ctx.logger` 而不是 `console`」。

### 统计折叠（0.6.0 的历史收益口径）

```
node test/stats.mjs
```

54 条断言，每个块各用一个 `mkdtemp` 出来的临时 `$DSH_HOME`，覆盖：`shadowedTokenCount` 求和口径、
`turn === null` 记手动、`prune` 与整段压缩分开计、按 revision 增量跳过未变日志、空读不清零已有
折叠、不连续日志整份重扫、坏日志计入失败且不拖垮整份统计、已删除会话从缓存移除、缺持久层服务时
接口仍返回、路由回 `{ok:true}` 且带 `no-store`、`?refresh=1` 被接受、请求 URL 非法也不炸。

### 浏览器半侧（0.6.0 的设置页）

```
node test/client.mjs
```

114 条断言，用手写的迷你 react 宿主（DSH 的安装树里没有 `react` / `react-dom`，`test/mini-react.mjs`
自带 `jsx` / `jsxs` / `useState` / `useSyncExternalStore` 的等价实现）在**无浏览器**下把整页渲染出来
并断言文本：tab 注册参数、`toEdits` 的 `set`/`unset` 折算（含分钟 × 60000）、五个格式化函数、
`wrapController` 的 `mutate → false` 转异常、越界时的钳制提示行、保存后清空草稿、统计接口 500 /
网络异常 / `scan.running` 轮询续拉 / 刷新按钮打 `?refresh=1`、没有 `configForms` 时降级为只读、
没有 `slots` 时不注册也不抛。

`test/mock.mjs` 同时钉住了 Host 侧的三件事：路由形状
`{path, methods:['GET'], requestBody:'buffered'}`、`settings.configure` 只以 `{auto:false}` 和
**父级** fiber 调用一次、dispose 时路由与 presentation 都被摘掉。

### schema 解析路径的回归（0.4.0 那个「没有参数入口」的故障）

`node test/schema-resolution.mjs`（9 条断言）在两个**独立**的临时沙箱里各放一份本插件的
`index.js`：一个不给 schemastery（断言 `Config === undefined` 且不抛错，即降级路径），一个软链
进真实的那一份（断言 `Config` 是函数、`~standard.vendor === 'schemastery'`、
`Symbol.for('schemastery')/type/meta` 三件套齐全、11 个默认值填得出来、volatile 字段仍是
`{ get, [symbol] }` 引用对象、非法值会抛）。两个沙箱必须分开：Node 按父模块缓存 ESM 解析结果，
「先失败、后补软链、再 import」拿到的还是第一次的结果。

端到端复现（要看见 Loader 那一侧的真实结果，就得走**和线上一样的 CLI 启动路径**，而不是直接
`import()`）：把一份 home 复制到沙箱，插件文件末尾临时追加一个只写 `diag.json` 的诊断块，然后

```bash
DSH_HOME=/tmp/sc2b/home timeout 70 dsh --profile web --port 3099 --no-open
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
SCHEMA=$(node -e "import('./test/env.mjs').then(m => console.log(m.findSchemastery() ?? ''))")
ln -s "$SCHEMA" "$T/node_modules/@deepseek-ai/schemastery"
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
`skipInboundSteps` / `logLevel` / `tooEarlyPattern` / `compactOnModelSwitch` / `switchRetainTokens` 为 `true`，
`hookPreStep` / `hookTurnStopping` 为 `false`。

### 真实会话冒烟（隔离 `$DSH_HOME`）

不要拿正式 profile 试。隔离一份 home，跑 `headless`。**用 tarball 安装**（profile 的
`node_modules` 里能解析到 schemastery → schema 生效）；要复现「无 schema」路径就把 tarball 换成
`link:` 软链：

```bash
H=/tmp/sc-home
rm -rf "$H"; mkdir -p "$H/profiles/headless/node_modules"
npm pack                                    # → dsh-step-compact-0.7.0.tgz
tar -xzf dsh-step-compact-0.7.0.tgz
mv package "$H/profiles/headless/node_modules/dsh-step-compact"
mkdir -p "$H/profiles/headless/node_modules/@deepseek-ai"
SCHEMA=$(node -e "import('./test/env.mjs').then(m => console.log(m.findSchemastery() ?? ''))")
[ -n "$SCHEMA" ] && ln -s "$SCHEMA" "$H/profiles/headless/node_modules/@deepseek-ai/schemastery"
cat > "$H/profiles/headless/package.json" <<'JSON'
{ "name": "dsh-profile-headless", "private": true,
  "dependencies": { "dsh-step-compact": "file:/path/to/dsh-step-compact-0.7.0.tgz" },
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
cp -a "$DSH_HOME/profiles/web" "$SB/profiles/web"      # 含 .npmrc / pnpm-workspace.yaml / pnpm-lock.yaml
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
