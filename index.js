/**
 * step-compact — 上下文长度达到阈值时触发一次压缩。
 *
 * 判据：**当前上下文长度**（下一次请求要发出去的 prompt 规模，tokenMeter 实测
 * `totalTokens`，含命中缓存的输入）达到 `compactAtTokens` 就压一次。
 *
 * 不是累计用量：累计量只增不减，会把「每花掉 N token 压一次」变成硬配额；上下文
 * 长度会随压缩回落，所以压完自动重新武装——回落以后再次涨到阈值才再压。
 *
 * 与内置 compaction-basic 的区别：内置按窗口比例判据（默认 `窗口 × 0.8`，本机
 * 1M 窗口即 800K 才动手），本插件给一个绝对值阈值，可以远早于它触发；内置仍是
 * 兜底。内置挂在 `agent/pre-step`；本插件挂在 `agent/pre-step`（步级）与
 * `agent/turn-stopping`（回合级兜底）两处，互不干扰。
 *
 * 配置：见 `Config` schema，默认值集中在 `DEFAULT_CONFIG`。数值型与「每次读一次」的调参项
 * 标了 `.volatile()`，运行期是 cosmokit 的引用对象，代码每次都 `.get()` 读当前值，所以只改
 * `config` 的补丁**立即生效**（patchReload: live）；`hookPreStep` / `hookTurnStopping` 决定
 * 挂不挂钩子、必须在 apply 里执行，故意**不**标 volatile，改它们会让 Loader 重载这一行
 * （同样不用重启进程，但会重新 apply）。
 *
 * `Config` 用的 schemastery 是**运行期解析**的（ESM 动态 import 优先、CJS 兜底，见
 * `resolveSchemastery`）：拿不到就降级成「无 schema、无设置页入口」，原因写进日志，
 * 插件本体照跑——这条降级路径存在的意义是「设置页缺失」不能升级成「插件加载失败」。
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createStatsCollector } from './lib/stats.js'

export const name = 'step-compact'

// cordis 的 ctx 代理只暴露已声明 inject 的服务：读投影必须声明 sessionProjections，
// 否则访问会抛 "cannot get property ... without inject"。
export const inject = ['sessionProjections']

/**
 * 默认值的**唯一来源**：`Config` schema 与取值器都从这里取。以前是「index.js 一份
 * 默认值 + cordis.patch.yml 一份默认值」，改一处忘另一处就静默不一致。
 */
const DEFAULT_CONFIG = Object.freeze({
	compactAtTokens: 100000,
	retainTokens: 40000,
	minIntervalMs: 60000,
	trigger: 'context-overflow',
	hookPreStep: true,
	hookTurnStopping: true,
	skipInboundSteps: true,
	logLevel: 'info',
	tooEarlyPattern: 'not smaller than the shadowed',
	compactOnModelSwitch: true,
	switchRetainTokens: 8000,
})

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG)
const LOG_LEVEL = Object.freeze({ silent: 0, warn: 1, info: 2 })
const TRIGGERS = Object.freeze(['context-overflow', 'pressure'])

/**
 * 历史收益统计的 GET 端点。挂在 `connection.fetch` 上——`/api/*` 这个前缀载体自带
 * Host/Origin 校验和浏览器认证，非 owner 的 peer 直接 403，所以这里不用再自己写
 * 信任栅栏。段名必须符合 `ENDPOINT_SEGMENT_PATTERN`（字母数字 `_$.-`）。
 */
const STATS_ROUTE = '/api/step-compact/stats'

/** cosmokit 的 volatile 引用协议（`Symbol.for`，跨 ESM/CJS 副本稳定）。 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const isVolatileRef = (value) => typeof value === 'object' && value !== null && VOLATILE_WRITE in value && typeof value.get === 'function'

/**
 * CJS 兜底路径的锚点：本模块（正规安装 → profile 的 node_modules）→ dsh 入口
 * `process.argv[1]`。
 */
function requireAnchors() {
	const anchors = []
	try {
		anchors.push(import.meta.url)
	} catch {}
	const entry = process.argv?.[1]
	if (typeof entry === 'string' && entry !== '') {
		try {
			anchors.push(pathToFileURL(entry).href)
		} catch {}
	}
	return anchors
}

/** 解析失败的原因，供 `apply` 里的启动日志打印（此前是静默降级，排查不到）。 */
const SCHEMA_LOAD_ERRORS = []
const describeError = (error) => `${error?.code ?? error?.name ?? 'Error'}: ${String(error?.message ?? error).split('\n')[0].slice(0, 240)}`

/**
 * 动态解析 schemastery，用于 `Config`。
 *
 * **顺序：ESM 动态 `import()` 优先，CJS `createRequire` 兜底。** 这条顺序是实测换来的：
 * schemastery 的 CJS 入口 `lib/index.cjs` 会 `require()` ESM-only 的 `@deepseek-ai/cosmokit`，
 * 启动期并发加载时 Node 直接抛
 * `ERR_REQUIRE_ESM_RACE_CONDITION: Cannot require() ES Module .../cosmokit/lib/index.js
 * because it is not yet fully loaded`；CJS 这条路一失败，`Config` 就退化成 undefined，
 * Loader 记到的状态是 `absent`，**GUI 里看不到任何参数配置入口**（本插件 0.4.0 的实际
 * 故障）。ESM 路径没有这个竞态，profile 里 `@shawnkung/dsh-balance-monitor` 用静态
 * import 一直是好的。
 *
 * 为什么不用静态 `import z from '@deepseek-ai/schemastery'`：`link:` 安装时插件源码目录
 * 里没有 node_modules，ESM 静态 import 一旦失败会让**整个插件加载失败**（同一个 profile
 * 的 dsh-session-sync 踩过）；而且必须拿到 **profile 作用域那一份**——Loader 判定 volatile
 * 靠 `schema['~standard'].vendor === 'schemastery'` 加 cosmokit 的全局符号，换成另一份
 * 副本标记就失效。动态 import 与 createRequire 都从本模块 URL 出发，拿到的就是这一份。
 *
 * 都拿不到就让 `Config` 保持 undefined —— cordis 侧 `if (!runtime.Config) return config`
 * （`@deepseek-ai/cordis/lib/index.js:957`）会原样放行，于是退化成「没有 schema 校验、
 * 没有设置页」，插件本体照跑；失败原因记进 SCHEMA_LOAD_ERRORS 由 apply 打日志。
 *
 * 顶层 `await` 安全：Loader 用 `await import(...)` 导入插件模块
 * （`@deepseek-ai/cordis-plugin-loader/lib/index.js:214-227`），`import()` 会等模块（含
 * TLA）求值完才返回，所以 Loader 读到 `Config` 时它已经初始化。
 */
async function resolveSchemastery() {
	try {
		const loaded = await import('@deepseek-ai/schemastery')
		const z = loaded?.default ?? loaded
		if (typeof z?.object === 'function') return z
		SCHEMA_LOAD_ERRORS.push('esm import: 模块没有 object() 导出')
	} catch (error) {
		SCHEMA_LOAD_ERRORS.push(`esm import: ${describeError(error)}`)
	}
	for (const anchor of requireAnchors()) {
		try {
			const loaded = createRequire(anchor)('@deepseek-ai/schemastery')
			const z = loaded?.default ?? loaded
			if (typeof z?.object === 'function') return z
			SCHEMA_LOAD_ERRORS.push(`require(${anchor}): 模块没有 object() 导出`)
		} catch (error) {
			SCHEMA_LOAD_ERRORS.push(`require(${anchor}): ${describeError(error)}`)
		}
	}
	return null
}

const z = await resolveSchemastery()

/**
 * 行 `config` 的 schema：loader 在**激活前**用它校验并填默认值（失败即本行不激活，
 * 报错来自 loader 而不是 apply 里抛的裸 Error）。
 * 每个字段 `.volatile()` —— 改 config 的补丁走热重载，不必重启。
 */
export const Config =
	z === null
		? undefined
		: z
				.object({
					compactAtTokens: z.number().step(1).min(1).default(DEFAULT_CONFIG.compactAtTokens).volatile(),
					retainTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.retainTokens).volatile(),
					minIntervalMs: z.number().min(0).default(DEFAULT_CONFIG.minIntervalMs).volatile(),
					trigger: z.union(TRIGGERS).default(DEFAULT_CONFIG.trigger).volatile(),
					// 这两个**故意不标 volatile**：它们决定 apply 里挂不挂钩子，只写引用值不会
					// 重新执行 apply（Loader `_commitVolatile`，cordis-plugin-loader
					// lib/index.js:380-382 —— 纯 volatile 变更只更新引用、不重载），于是热改
					// hookPreStep 会既不生效也不报错。不标 volatile 时该字段一变，Loader 就
					// 判定为普通变更、重载这一行（重新 apply，配置生效，armed 状态清零）。
					hookPreStep: z.boolean().default(DEFAULT_CONFIG.hookPreStep),
					hookTurnStopping: z.boolean().default(DEFAULT_CONFIG.hookTurnStopping),
					skipInboundSteps: z.boolean().default(DEFAULT_CONFIG.skipInboundSteps).volatile(),
					logLevel: z.union(['silent', 'warn', 'info']).default(DEFAULT_CONFIG.logLevel).volatile(),
					tooEarlyPattern: z.string().default(DEFAULT_CONFIG.tooEarlyPattern).volatile(),
					compactOnModelSwitch: z.boolean().default(DEFAULT_CONFIG.compactOnModelSwitch).volatile(),
					switchRetainTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.switchRetainTokens).volatile(),
				})
				.description('上下文压缩：触发阈值、保留尾巴、挂载点与日志')

/**
 * 装载时校验 schema 表达不了的约束（跨字段关系）。
 * 有 schema 时类型/范围早在 loader 就拦下了，这里只剩「保留尾巴不能超过阈值一半」。
 * 热改 config 绕过 apply，所以 `maybeCompact` 里另有一道运行期钳制。
 */
function validateConfig(config) {
	if (!Number.isFinite(config.compactAtTokens) || config.compactAtTokens <= 0) throw new Error('step-compact: compactAtTokens must be a positive number')
	if (!Number.isFinite(config.retainTokens) || config.retainTokens < 0) throw new Error('step-compact: retainTokens must be a non-negative number')
	// 压缩后表面 ≈ system envelope + 摘要 + 保留尾巴，必须落回阈值以下才能重新武装，
	// 否则一次「压完仍在阈值上」会让这个会话卡在 armed=false 不再压缩。
	if (config.retainTokens * 2 > config.compactAtTokens) throw new Error(`step-compact: retainTokens (${config.retainTokens}) must not exceed half of compactAtTokens (${config.compactAtTokens})`)
	if (!Number.isFinite(config.minIntervalMs) || config.minIntervalMs < 0) throw new Error('step-compact: minIntervalMs must be a non-negative number')
	if (!TRIGGERS.includes(config.trigger)) throw new Error(`step-compact: trigger must be one of ${TRIGGERS.join('/')} (got ${String(config.trigger)})`)
	if (LOG_LEVEL[config.logLevel] === undefined) throw new Error(`step-compact: logLevel must be one of ${Object.keys(LOG_LEVEL).join('/')} (got ${String(config.logLevel)})`)
	if (typeof config.tooEarlyPattern !== 'string') throw new Error(`step-compact: tooEarlyPattern must be a string (got ${typeof config.tooEarlyPattern})`)
	if (typeof config.compactOnModelSwitch !== 'boolean') throw new Error(`step-compact: compactOnModelSwitch must be a boolean (got ${typeof config.compactOnModelSwitch})`)
	if (!Number.isFinite(config.switchRetainTokens) || config.switchRetainTokens < 0) throw new Error('step-compact: switchRetainTokens must be a non-negative number')
	if (config.tooEarlyPattern.trim() !== '') {
		try {
			new RegExp(config.tooEarlyPattern)
		} catch (error) {
			throw new Error(`step-compact: tooEarlyPattern is not a valid regular expression: ${error?.message ?? String(error)}`)
		}
	}
}

/**
 * 选压缩区间：从表面尾部保留至少 `retainTokens`，且剪切点不落在工具结果上。
 *
 * 为什么不用引擎自己的选择：`compactIfNeeded(agent, 'context-overflow', signal)`
 * 内部按 `selectCompactableRange(session, measurement, 0)` 选区间，`retainTokens=0`
 * 意味着**只留最后一个表面节点**——压缩后表面只剩 system + 摘要 + 一个节点。
 * 在回合结束压缩时那是既有行为；挪到步级以后，等于 agent 每涨 100K 就忘掉自己刚读过的
 * 文件和刚跑出来的结果，实战表现就是同一批文件被反复重读（实测 top 会话里
 * `script_runtime.cpp` 被读了 253 次）。所以这里自己算区间，走引擎的 `compactRegion`。
 *
 * 返回：`{start, end}`；`null` 表示没有可压的段落（全在保留尾巴里）；`undefined`
 * 表示算不出来（没有计价表 / 表面与计价表不一致），调用方应退回引擎自己的选择。
 *
 * @param surfaceNodes - `session.surface.nodes`，当前表面的 seq 列表（按序）。
 * @param pricedNodes - `ctx.tokenMeter.measure(session).nodes`，与之等长同序的计价表。
 * @param typeOf - `(seq) => event.type`，用来找 system 头与工具结果节点。
 * @param retainTokens - 尾部原样保留的最小 token 数。
 */
export function selectCompactRange({ surfaceNodes, pricedNodes, typeOf, retainTokens }) {
	if (!Array.isArray(surfaceNodes) || !Array.isArray(pricedNodes)) return void 0
	if (surfaceNodes.length === 0 || surfaceNodes.length !== pricedNodes.length) return void 0
	if (surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)) return void 0
	// system/message 占表面节点 0 时永不进入压缩区间（与引擎同一约定）。
	const first = typeOf(surfaceNodes[0]) === 'system/message' ? 1 : 0
	if (pricedNodes.length - first < 2) return null
	let accumulated = 0
	let keep = pricedNodes.length
	for (let index = pricedNodes.length - 1; index >= first; index -= 1) {
		const tokens = pricedNodes[index].tokens
		accumulated += Number.isFinite(tokens) ? tokens : 0
		keep = index
		if (accumulated >= retainTokens) break
	}
	// 不切断 assistant 的工具调用与它的结果：剪切点落回结果节点之前。
	while (keep > first && typeOf(surfaceNodes[keep]) === 'tool/result') keep -= 1
	if (keep <= first) return null
	return { start: surfaceNodes[first], end: surfaceNodes[keep - 1] }
}

export function apply(ctx, rawConfig) {
	const raw = rawConfig ?? {}

	/**
	 * 取配置项。`.volatile()` 字段在运行期是 cosmokit 的引用对象
	 * （`{ get, [write] }`，`updateVolatile` 往里写），**每次 get() 读到的都是当前
	 * 值**——热改 config 就是靠这个立即生效的，所以这里不缓存快照。字段缺失
	 * （拿不到 schemastery 的 link: 安装没有 schema 填默认值）才回落到 DEFAULT_CONFIG。
	 */
	const setting = (key) => {
		const value = raw[key]
		if (isVolatileRef(value)) return value.get()
		return value ?? DEFAULT_CONFIG[key]
	}

	// 装载时校验一次初始值；schema 已经拦下类型/范围，这里只补跨字段约束。
	validateConfig(Object.fromEntries(CONFIG_KEYS.map((key) => [key, setting(key)])))

	/**
	 * 有效保留尾巴。装载时的非法组合已经被 validateConfig 拒了；热改 config 绕过
	 * apply，所以这里再钳一次——否则一次写反的 retainTokens 会让每个会话都卡在
	 * 「压完仍超阈值 → 不再压缩」，而且没有任何提示。
	 */
	let clampedFor = ''
	const effectiveRetainTokens = (warn) => {
		const compactAt = setting('compactAtTokens')
		const retain = setting('retainTokens')
		const limit = Math.floor(compactAt / 2)
		if (retain <= limit) {
			clampedFor = ''
			return retain
		}
		const signature = `${retain}/${compactAt}`
		if (clampedFor !== signature) {
			clampedFor = signature
			warn(`retainTokens (${retain}) exceeds half of compactAtTokens (${compactAt}); clamping to ${limit} until that is fixed`)
		}
		return limit
	}

	/** 引擎以「摘要不比被遮蔽内容小」拒绝时说明时机偏早，不是错误。 */
	const isTooEarly = (message) => {
		const pattern = setting('tooEarlyPattern')
		if (typeof pattern !== 'string' || pattern.trim() === '') return false
		try {
			return new RegExp(pattern, 'i').test(message)
		} catch {
			return false
		}
	}

	// 日志走 ctx.logger（harness 的日志设施，负责级别过滤与会话归属），拿不到才退回
	// console。logLevel 每次读，所以热改立刻改变输出量。
	const log = (...args) => {
		if (LOG_LEVEL[setting('logLevel')] < LOG_LEVEL.info) return
		if (typeof ctx.logger?.info === 'function') ctx.logger.info(...args)
		else console.log(...args)
	}
	const warn = (...args) => {
		if (LOG_LEVEL[setting('logLevel')] < LOG_LEVEL.warn) return
		if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(...args)
		else console.warn(...args)
	}

	/** session.id → 是否处于「已回落到阈值以下」的待触发状态；false = 已压过，等回落。 */
	const armed = new Map()
	/** session.id → 上次压成功后的上下文长度基准（见 maybeCompact 里的重新武装规则）。 */
	const baseline = new Map()
	/** session.id → 刚压成功、还没观测过压缩后的长度（下一次观测就是基准）。 */
	const needsBaseline = new Set()
	/** session.id → 上次尝试压缩的时间戳，用于节流空转。 */
	const lastAttempt = new Map()
	/** session.id → 压缩进行中，避免重入（步级钩子理论上串行，防御性保留）。 */
	const inFlight = new Set()

	/** 当前上下文长度：优先用 tokenMeter 实测（与内置同一口径），退回 contextPressure 投影。 */
	const contextLength = (session) => {
		const meter = ctx.get('tokenMeter')
		if (meter !== undefined && typeof meter.measure === 'function') {
			const measurement = meter.measure(session)
			if (measurement !== undefined && Number.isFinite(measurement.totalTokens)) {
				return { tokens: measurement.totalTokens, source: 'tokenMeter.measure' }
			}
		}
		const pressure = ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure
		const tokens = pressure?.projectedTokens ?? pressure?.pressureTokens ?? pressure?.surfaceTokens
		return { tokens: Number.isFinite(tokens) ? tokens : undefined, source: 'contextPressure' }
	}

	/** 算本次要压的表面区间；语义见 `selectCompactRange`。 */
	/**
	 * @param retainOverride - 本次使用的保留尾巴（token）。切换模型时传更小的值：
	 * 目标供应商的缓存此刻是空的，留太多等于把大头原样重传。缺省走常规口径。
	 */
	const rangeFor = (session, retainOverride) => {
		const meter = ctx.get('tokenMeter')
		const measurement = meter !== undefined && typeof meter.measure === 'function' ? meter.measure(session) : undefined
		return selectCompactRange({
			surfaceNodes: session.surface?.nodes,
			pricedNodes: measurement?.nodes,
			typeOf: (seq) => {
				try {
					return session.eventAt(seq)?.type
				} catch {
					return void 0
				}
			},
			retainTokens: retainOverride === undefined ? effectiveRetainTokens(warn) : retainOverride,
		})
	}

	/**
	 * 压一次。先按保留尾巴自选区间走 `compactRegion`；算不出区间、或引擎以
	 * 「区间不合法 / 摘要压不小」拒绝时，退回引擎自己的 `compactIfNeeded`。
	 * 压缩引擎按 preset 作用域挂在 agent 身上；web 之外（如 headless）没有
	 * agentPresets 服务，此时退回 host 平面上的 ctx.compaction。
	 * 用 ctx.get 而不是 ctx.<service>：前者不触发 inject 栅栏，缺服务给 undefined。
	 */
	const compact = async (agent, signal, retainOverride) => {
		const presets = ctx.get('agentPresets')
		const engine = presets?.serviceFor(agent, 'compaction') ?? ctx.get('compaction')
		if (engine === undefined || typeof engine.compactIfNeeded !== 'function') {
			warn(`session ${agent.session.id}: no compaction service mounted; skipping`)
			return null
		}
		const range = rangeFor(agent.session, retainOverride)
		// null = 没有可压的段落（表面全在保留尾巴里）；undefined = 算不出来，交给引擎。
		if (range === null) return null
		if (range !== undefined && typeof engine.compactRegion === 'function') {
			try {
				return await engine.compactRegion(range.start, range.end, agent, signal)
			} catch (error) {
				if (signal !== undefined && signal.aborted) throw error
				const message = error?.message ?? String(error)
				warn(`session ${agent.session.id}: bounded range ${range.start}-${range.end} rejected (${message}); falling back to the engine's own selection`)
			}
		}
		return engine.compactIfNeeded(agent, setting('trigger'), signal)
	}

	/** @param where - 触发本次检查的钩子名，只进日志，方便分辨步级/回合级。 */
	const maybeCompact = async (agent, signal, where) => {
		if (agent?.session === undefined) return
		if (signal !== undefined && signal.aborted) return
		const session = agent.session
		if (inFlight.has(session.id)) return

		const compactAt = setting('compactAtTokens')
		const minInterval = setting('minIntervalMs')
		const { tokens, source } = contextLength(session)
		if (tokens === undefined) return
		// 刚压完的第一次观测：以此刻长度为基准（压缩后表面 ≈ system + 摘要 + 保留尾巴）。
		if (needsBaseline.delete(session.id)) baseline.set(session.id, tokens)

		// 重新武装的判据不是「回落到 compactAt 以下」，而是「相比上次压完又涨了一个压缩周期」。
		//
		// 旧实现要求 tokens < compactAt 才重新武装，这在压缩不可能把表面压到阈值以下时是死锁：
		// 2026-11-27 实测一个长会话 369 次采样，上下文长度稳定在 124k–325k，
		// compactAtTokens=80000 永远够不着，armed 停在 false，之后每一步都在 :379 直接返回，
		// 该会话最后一次真正压缩停在 11-27 02:06。压缩本身没坏，是「武装」的门槛设错了。
		//
		// 新判据：压完记下当时的长度 B，等长度涨到 max(compactAt, B + 一个压缩周期) 再压一次。
		// 一个压缩周期 = compactAt 与 retainTokens 的差（即「压完之后距离阈值还能涨多少」），
		// 用它当步长，压不动的情况下压缩频次与「压得动」时同量级，不会退化成每步一次。
		const base = baseline.get(session.id)
		const cycle = Math.max(compactAt - setting('retainTokens'), Math.ceil(compactAt * 0.1), 1)
		const rearmAt = base === undefined ? compactAt : Math.max(compactAt, base + cycle)
		if (tokens < rearmAt) {
			armed.set(session.id, true)
			// 重新武装时清掉节流戳：上一次压缩过后又涨上来了，是一次新的跨越，
			// 不该被「距离上次尝试不足 minIntervalMs」压掉。
			lastAttempt.delete(session.id)
			return
		}
		if (armed.get(session.id) === false) return
		const now = Date.now()
		if (now - (lastAttempt.get(session.id) ?? 0) < minInterval) return
		lastAttempt.set(session.id, now)

		inFlight.add(session.id)
		try {
			log(`session ${session.id}: [${where}] context=${tokens} (${source}) >= ${rearmAt}${base === undefined ? '' : ` (baseline ${base} + cycle ${cycle})`}; compacting`)
			const result = await compact(agent, signal)
			if (result === null || result === undefined) {
				// 此刻没有可缩减的段落（表面太小、或全在保留尾巴里）。保持武装，
				// 但由 minIntervalMs 节流，等表面长大后重试。
				log(`session ${session.id}: [${where}] context ${tokens} reached ${rearmAt}, nothing condensable yet (retry after ${minInterval}ms)`)
			} else {
				armed.set(session.id, false)
				// 基准在「压缩后的第一次观测」时才记录：这里的 tokens 是压缩前的长度，
				// 用它当基准会让下一次判据立刻满足，等于把重新武装作废。
				needsBaseline.add(session.id)
				const range = result.shadowedRange
				log(`session ${session.id}: [${where}] context ${tokens} reached ${rearmAt} → condensed ${range === undefined ? '?' : `${range.start}-${range.end}`}`)
			}
		} catch (error) {
			const message = error?.message ?? String(error)
			if (signal !== undefined && signal.aborted) {
				log(`session ${session.id}: [${where}] compaction at context ${tokens} cancelled`)
			} else if (isTooEarly(message)) {
				// 引擎嫌摘要不比被遮蔽内容小（表面太小）。这不是错误，只是时机偏早：
				// 标记为已压，等长度再涨一个压缩周期后重新武装，避免每步空转一次摘要调用。
				armed.set(session.id, false)
				needsBaseline.add(session.id)
				log(`session ${session.id}: [${where}] context ${tokens} too early for the current surface (${message})`)
			} else {
				// 真实失败（网络、摘要模型不可用等）：保持武装，节流后重试。
				warn(`session ${session.id}: [${where}] compaction at context ${tokens} failed: ${message}`)
			}
		} finally {
			inFlight.delete(session.id)
		}
	}

	// 钩子 1：步级（`agent/pre-step`）—— 每步都检查一次。
	//
	// 原来只挂 `agent/turn-stopping`（回合结束）。那在「一个回合几十步」的会话里够用，
	// 但长回合会话不是这样：实测 ygo 的 top 会话 6108 步 / 241 回合，单回合可以连跑
	// 388 次工具调用，上下文在**一个回合内**就能从 20K 涨到 600K+。回合结束才检查，
	// 等于整轮请求都按压缩前的规模发出去——那些会话平均每步上下文 301K、p50 320K、
	// 峰值 678K。
	//
	// 有入站消息的这一步跳过（`skipInboundSteps: true`）：pre-step 发生在
	// `session.append('user/message')` **之前**，在这里压缩会把「消息上屏」卡在一次
	// 摘要调用后面（v0.2.0 正是为此改挂回合结束的）。延续步（模型刚交了工具调用、
	// 正在回传结果）没有这个顾虑，而它恰恰是上下文增长最快的地方——每一步都可能是
	// 几十 KB 的工具结果。代价：用户提交那一刻若刚好越线，那一轮请求仍按压缩前的
	// 规模发出，压缩发生在下一步。设 false 可在越线当步就压，代价是上屏延迟。
	if (setting('hookPreStep') !== false) {
		ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
			try {
				const inbound = Array.isArray(messages) && messages.length > 0
				if (!(setting('skipInboundSteps') && inbound)) await maybeCompact(agent, signal, 'pre-step')
			} catch (error) {
				warn('pre-step check failed:', error?.message ?? String(error))
			}
			return next()
		})
	}

	/**
	 * 「切模型先压一次」：派发请求前比对**新旧路由**，只要 `provider` 或 `model` 变了，
	 * 就在上传前把历史压一遍（`compactOnModelSwitch`）。
	 *
	 * 为什么必须做（用户 2026-12-01 口径）：换模型等于换一套前缀缓存。同一批历史在原
	 * 模型那里是 cache-hit、按折扣计费，到了新模型那里全部算 cache-miss、按全价重传。
	 * 2026-11-27 的事故里，会话从 baidu（缓存命中 95.6%）切到 dds（39.6%）以后，
	 * 20.6M 输入 token 里约 19.1M 是被重复计费的全价重传。压缩一次把「重传的历史」
	 * 换成「一次摘要调用的成本 + 压小后的历史」。
	 *
	 * 判据口径（用户明确要求）：
	 * - **不同供应商的同名模型算不同模型**（`ali/deepseek-v4.1-flash` ≠
	 *   `baidu/deepseek-v4.1-flash`）：缓存按端点走，不按模型名。所以比对的是
	 *   `(provider, model)` 这一对，不是只看 provider，也不是只看 model。
	 * - **只换 `reasoningEffort` 不算换模型**：路由三要素里只有 provider/model 参与比对。
	 *   2026-10-27 的事故日志里 `deepseek-flash#high → deepseek-flash` 每 1–3 秒一次，
	 *   若照 effort 压，会把会话压成每步一次摘要。
	 *
	 * 为什么还要一道「本 Epoch 已经压过」的门（不能无条件压）：offpeak 在 TIMEOUT / QUOTA
	 * 时会**自动**换模型，付款失败或端点抖动的那几分钟里路由可能来回跳。若照「每次变化
	 * 都压」执行，就会变成「切换 → 付一次摘要 → 再切换 → 再付一次」，把省下来的钱加倍
	 * 赔进摘要调用。所以切换压缩与常规压缩共用同一套 Epoch 判据：压完之后要等上下文
	 * 再涨一个压缩周期（`compactAtTokens - retainTokens`，至少 10%）才值得再压一次。
	 *
	 * 阈值以下不压：历史本身就不大时，压一次的摘要开销（要整读一遍旧历史）不小于直接
	 * 重传，此时压缩是净亏。所以切换压缩的触发线就是常规的 {@link rearmAt}——
	 * 只在「本来也值得压」的规模上生效。
	 *
	 * 只压一次：`compact()` 成功即返回，不重试循环。压缩失败不能挡住请求
	 * （内置 compaction-basic 在同类路径上会抛 `MODEL_SWITCH_COMPACTION_FAILED`，
	 * 本插件不接管这个决策：这里失败的语义是「照旧上传」，由内置的窗口压力兜底）。
	 *
	 * 与内置 compaction-basic 的 `agent/request`（`lib/index.js:856`）分工：
	 * 内置那份只在**新目标自己的窗口阈值**之上才压（`compactPressure(..., true)`），
	 * 而且它先跑（`prepend: true`）。我们排在它后面，量到的是它压完的长度：两件事不冲突，
	 * 也不会为同一段历史付两次摘要钱。
	 */
	const compactBeforeSwitch = async (agent, previous, target, signal, where) => {
		if (setting('compactOnModelSwitch') === false) return
		if (agent?.session === undefined) return
		if (signal !== undefined && signal.aborted) return
		if (previous === undefined) return
		if (typeof target?.provider !== 'string' || target.provider === '') return
		if (typeof target?.model !== 'string' || target.model === '') return
		const from = previous.config
		// 只换 reasoningEffort 不算换模型：路由三要素里只有 provider/model 参与比对。
		if (from?.provider === target.provider && from?.model === target.model) return
		const sessionId = agent.session.id
		if (inFlight.has(sessionId)) return
		const { tokens } = contextLength(agent.session)
		if (tokens === undefined) return

		// Epoch 门：压完还没量过新的基准（表面刚被换过）→ 此刻量到的就是新基准，
		// 已经压过了，不必再压。
		if (needsBaseline.delete(sessionId)) {
			baseline.set(sessionId, tokens)
			armed.set(sessionId, false)
			log(`session ${sessionId}: [${where}] ${from.provider}/${from.model} → ${target.provider}/${target.model}; history was just condensed (baseline ${tokens}), nothing to re-condense`)
			return
		}
		const compactAt = setting('compactAtTokens')
		const base = baseline.get(sessionId)
		const cycle = Math.max(compactAt - setting('retainTokens'), Math.ceil(compactAt * 0.1), 1)
		const rearmAt = base === undefined ? compactAt : Math.max(compactAt, base + cycle)
		if (tokens < rearmAt) {
			// 未越线时把武装状态复位：这是常规压缩该接手的地方。
			armed.set(sessionId, true)
			return
		}
		// 本 Epoch 已经压过一次（armed=false）且还没涨回来 → 不重复付摘要钱。
		// 这道门正是 offpeak 在 TIMEOUT/QUOTA 下连续换模型时不出事的保证。
		if (armed.get(sessionId) === false) {
			log(`session ${sessionId}: [${where}] ${from.provider}/${from.model} → ${target.provider}/${target.model}; already condensed at this epoch (${tokens} < ${rearmAt}), skipping`)
			return
		}
		// 节流：`enforce` 与用户手切可能在极短时间窗口里各写一次选择，只压一次。
		const now = Date.now()
		const last = lastAttempt.get(sessionId) ?? 0
		if (now - last < setting('minIntervalMs')) {
			log(`session ${sessionId}: [${where}] ${from.provider}/${from.model} → ${target.provider}/${target.model}; switch compaction throttled (${now - last}ms since last attempt)`)
			return
		}
		lastAttempt.set(sessionId, now)
		inFlight.add(sessionId)
		try {
			log(`session ${sessionId}: [${where}] model switch ${from.provider}/${from.model} → ${target.provider}/${target.model}; compacting ${tokens} tokens (>= ${rearmAt}) before upload`)
			// 切换路径保留更短的尾巴：目标供应商的缓存此刻是空的，留太多等于把大头原样重传。
			const result = await compact(agent, signal, setting('switchRetainTokens'))
			if (result === null || result === undefined) {
				log(`session ${sessionId}: [${where}] nothing condensable before the switch; uploading as is`)
			} else {
				// 与常规路径一致：压完要重新记基准，否则下一轮 pre-step 会按压前的长度判据立刻再压一次。
				armed.set(sessionId, false)
				needsBaseline.add(sessionId)
				const range = result.shadowedRange
				log(`session ${sessionId}: [${where}] switch compaction condensed ${range === undefined ? '?' : `${range.start}-${range.end}`}`)
			}
		} catch (error) {
			const message = error?.message ?? String(error)
			if (signal !== undefined && signal.aborted) {
				log(`session ${sessionId}: [${where}] switch compaction cancelled`)
			} else if (isTooEarly(message)) {
				armed.set(sessionId, false)
				needsBaseline.add(sessionId)
				log(`session ${sessionId}: [${where}] switch compaction skipped (surface too small: ${message})`)
			} else {
				// 真实失败：只告警，绝不阻断请求。压缩是省钱的优化，不是正确性前提。
				warn(`session ${sessionId}: [${where}] switch compaction failed, uploading the history as is: ${message}`)
			}
		} finally {
			inFlight.delete(sessionId)
		}
	}

	/**
	 * `agent/request` 上的挂载：拿到「本次真实要用的路由」与「上一次请求头的路由」。
	 *
	 * 为什么挂这里而不是 `agent/pre-step`：pre-step 只知道插件/用户**打算**切到哪，
	 * 而 `agent/request` 的 `next()` 返回的才是**真的**要发出去的 `{provider, model}`，
	 * 连带 Effort 物化、默认模型播种、别的插件改写的结果都包含在内。用意图判断会漏掉
	 * 「插件以为没切、实际切了」的情况（2026-11-27 正是这样：模型下拉里 dds 没启用，
	 * 路由却在别的层被改了）。
	 *
	 * 不 `prepend`：内置 compaction-basic 的 `agent/request` 是 `prepend: true`，它已经
	 * 按新目标的窗口压力压过一次；我们排在它后面，量到的是压完的长度，避免重复付摘要钱。
	 *
	 * 钩子**无条件挂载**，`compactOnModelSwitch` 在每次调用里现读（它是 `.volatile()` 键）。
	 * 若按该键决定挂不挂，热改就变成静默空操作了：volatile 变更只改引用值、不重跑 `apply`
	 * （cordis-plugin-loader lib/index.js:380-382），钩子永远保持装载时的样子。
	 */
	ctx.on('agent/request', async ({ agent, signal }, next) => {
		const config = await next()
		try {
			await compactBeforeSwitch(agent, agent?.session?.requestHeader?.(), config, signal, 'model-switch')
		} catch (error) {
			warn('model-switch compaction failed:', error?.message ?? String(error))
		}
		return config
	})

	// 钩子 2：回合级（`agent/turn-stopping`）—— 兜住「本回合最后一步之后才越线」的情况：
	// 那一步之后再没有 pre-step，只有回合结束这一次机会。
	if (setting('hookTurnStopping') !== false) {
		ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
			try {
				await maybeCompact(agent, signal, 'turn-stopping')
			} catch (error) {
				warn('turn-stopping check failed:', error?.message ?? String(error))
			}
		})
	}

	ctx.effect(() => {
		// 统计收集器**不在装载时**扫历史：全量扫描是上千个 zstd 日志 / 数 GB 解压，
		// 让它跟启动抢 CPU 只会把每个会话的首个请求拖慢。第一次有人真的打开设置页
		// （命中统计路由）时才起一轮，之后靠 `revision` 增量 + 缓存文件，几乎零成本。
		const stats = createStatsCollector({
			persistence: () => ctx.get('sessionPersistence'),
			log,
			warn,
		})
		const scope = ctx.inject(['connection'], (cctx) =>
			cctx.effect(
				() =>
					cctx.connection.fetch.register({
						path: STATS_ROUTE,
						methods: ['GET'],
						requestBody: 'buffered',
						fetch: (request) => stats.handle(request),
					}),
				'step-compact: 历史收益统计路由',
			),
		)
		return () => {
			// route 的 disposer 是 async 的，兜住 rejection：关插件不该因为清理失败而报错。
			Promise.resolve(scope.dispose()).catch(() => {})
			stats.dispose().catch(() => {})
		}
	})

	// 设置页入口：本插件自带一个 tab（参数 + 历史收益），所以关掉自动生成的 schema 页，
	// 否则同一个插件会在「内置插件」里出现两次。`auto: false` 只有在插件自己注册了页面时
	// 才合适——没有自带页面的插件关掉 auto 就等于从设置页消失。
	// owner 传父级 `ctx.fiber`：presentation 记在插件实例上，用子作用域的 fiber 会随子
	// 作用域卸载而失效（官方几个插件都是这么传的）。
	ctx.inject(['settings'], (sctx) => sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber)))

	ctx.effect(() => () => {
		armed.clear()
		baseline.clear()
		needsBaseline.clear()
		lastAttempt.clear()
		inFlight.clear()
	})

	// schema 拿不到时不再静默：把这行的参数入口为什么没出现（GUI 设置页看不到本插件）
	// 的原因写进日志，否则只能靠 inspect 看到 Loader 状态 absent，无从下手。
	if (Config === undefined) warn(`Config schema 不可用，本次运行没有参数校验与设置页入口；schemastery 解析失败原因: ${SCHEMA_LOAD_ERRORS.join(' | ') || '(未知)'}`)

	const hooks = [setting('hookPreStep') !== false ? 'agent/pre-step (per-step)' : null, setting('hookTurnStopping') !== false ? 'agent/turn-stopping (fallback)' : null].filter(Boolean)
	log(
		`armed at ${hooks.length === 0 ? '(no hook enabled!)' : hooks.join(' + ')}: compactAtTokens=${setting('compactAtTokens')}, retainTokens=${setting('retainTokens')}, minIntervalMs=${setting('minIntervalMs')}, trigger=${setting('trigger')}, skipInboundSteps=${setting('skipInboundSteps')}, logLevel=${setting('logLevel')}, schema=${Config === undefined ? 'absent' : 'present'} (current context length, cache reads included)`,
	)
}
