// 逻辑回归：假 ctx + 假引擎，不起 DSH 进程。
//   node test/mock.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 统计收集器会把折叠缓存写进 `$DSH_HOME/storages/`，而它是在 `apply` 里按当时的
// 环境变量定位的。测试里把它指到临时目录，免得跑一次单元测试就往真实 home 里拉一份
// 可能已经过期的缓存（下次线上首屏就会拿着一份假数据）。
const sandboxHome = mkdtempSync(join(tmpdir(), 'step-compact-mock-'))
process.env.DSH_HOME = sandboxHome

const { apply, selectCompactRange } = await import('../index.js')

let failures = 0
const check = (name, ok, detail = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
	if (!ok) failures += 1
}

// ── 1. selectCompactRange 纯函数 ────────────────────────────────────────────
{
	const nodes = (spec) => spec.map(([seq, type, tokens]) => ({ seq, type, tokens }))
	const call = (spec, retainTokens) => {
		const priced = nodes(spec)
		return selectCompactRange({
			surfaceNodes: spec.map(([seq]) => seq),
			pricedNodes: priced,
			typeOf: (seq) => spec.find(([s]) => s === seq)?.[1],
			retainTokens,
		})
	}
	const plain = [
		[1, 'system/message', 20000],
		[2, 'user/message', 1000],
		[3, 'assistant/message', 1000],
		[4, 'tool/result', 5000],
		[5, 'assistant/message', 1000],
		[6, 'tool/result', 5000],
	]

	check('system 头不进压缩区间', call(plain, 3000).start === 2)
	// 尾部从 seq6(5000) 累起即 >=3000，cut 落在 seq6 之前会切断 seq5↔seq6 的工具对，
	// 所以往回退一格 → 保留 seq5+seq6，遮蔽 [seq2, seq4]
	const r = call(plain, 3000)
	check('保留尾巴按 token 累加且不切工具对', r.end === 4, JSON.stringify(r))
	// retainTokens=0 时引擎自己也会退到同一个位置（toolPairingBalancedBefore）
	check('retainTokens=0 仍不切工具对', call(plain, 0).end === 4, JSON.stringify(call(plain, 0)))
	// 尾巴落在唯一的工具结果上、退无可退 → 没有安全区间
	const tailTool = [[1, 'system/message', 10], [2, 'assistant/message', 10], [3, 'tool/result', 100]]
	check('退无可退 → null', call(tailTool, 0) === null)
	// 全在尾巴里
	check('全在尾巴里 → null', call([[1, 'user/message', 10], [2, 'user/message', 10]], 1000) === null)
	// 不可用输入 → undefined
	check('计价表长度不一致 → undefined', selectCompactRange({ surfaceNodes: [1, 2], pricedNodes: [{ seq: 1, tokens: 1 }], typeOf: () => 'user/message', retainTokens: 0 }) === undefined)
	check('缺少 surface → undefined', selectCompactRange({ pricedNodes: [], typeOf: () => 'x', retainTokens: 0 }) === undefined)
}

// ── 2. 钩子行为：假 ctx + 假引擎 ────────────────────────────────────────────

/** 模拟 loader 传进来的 `.volatile()` 字段：cosmokit 的 { get, [write] } 引用对象。 */
const WRITE = Symbol.for('cosmokit.volatile.write')
const volatileRef = (value) => {
	let current = value
	return { get: () => current, [WRITE]: (next) => { current = next } }
}

/**
 * 收集日志的假 ctx（有 logger 时插件应走 ctx.logger，而不是 console）。
 *
 * `inject` / `effect` 是对 cordis 的最小拟真：依赖齐了才调回调（真 ctx 里缺依赖的子
 * 作用域**根本不会启动**），`effect` 的清理函数按注册逆序跑。这样「装路由 + 关插件时
 * 注销路由」这条路径才有东西可断言。
 */
function makeCtx({ handlers, calls, logs, warns, meter, engine, projections, services = {} }) {
	const store = {
		tokenMeter: meter,
		agentPresets: { serviceFor: () => engine },
		...services,
	}
	const disposers = []
	const children = []
	const inject = (names, callback) => {
		const missing = names.filter((name) => store[name] === undefined)
		if (missing.length > 0) return { dispose: () => Promise.resolve(), missing }
		const scope = { effect: (execute) => {
			const result = execute()
			if (typeof result === 'function') disposers.push(result)
		} }
		for (const name of names) scope[name] = store[name]
		const fiber = {
			dispose: async () => {
				while (disposers.length > 0) await disposers.pop()()
			},
			missing,
		}
		callback(scope)
		children.push(fiber)
		return fiber
	}
	return {
		get: (name) => store[name],
		on: (event, handler) => handlers.set(event, handler),
		effect: (execute) => {
			const result = execute()
			if (typeof result === 'function') disposers.push(result)
		},
		/** 模拟插件被卸载：逆序跑所有清理函数。 */
		dispose: async () => {
			while (disposers.length > 0) await disposers.pop()()
		},
		children,
		logger: {
			info: (...args) => logs.push(args.join(' ')),
			// 仓库工作区是 `link:` 形态、没有 node_modules，schemastery 必然解析不到，这条降级
			// 说明是所有用例的共同噪声（它本身由 test/schema-resolution.mjs 专项覆盖），过滤掉
			// 才能继续用「warns 为空」表达「这条路径不该告警」。
			warn: (...args) => {
				const line = args.join(' ')
				if (!line.startsWith('Config schema 不可用')) warns.push(line)
			},
		},
		sessionProjections: projections ?? { snapshot: () => ({ values: {} }) },
		inject,
	}
}

function makeWorld({ compactAtTokens = 100000, retainTokens = 40000, minIntervalMs = 0, engineReturns = () => ({ shadowedRange: { start: 2, end: 9 } }), services = {}, ...config } = {}) {
	const handlers = new Map()
	const calls = []
	const logs = []
	const warns = []
	const surface = { nodes: [], seq: 0 }
	const types = new Map()
	const tokensOf = new Map()
	surface.replaceGeneration = 0
	const session = {
		id: 's1',
		surface,
		eventAt: (seq) => ({ seq, type: types.get(seq) }),
	}
	const push = (type, tokens) => {
		const seq = surface.nodes.length + 1
		surface.nodes.push(seq)
		types.set(seq, type)
		tokensOf.set(seq, tokens)
		return seq
	}
	const meter = {
		measure: () => {
			const nodes = surface.nodes.map((seq) => ({ seq, tokens: tokensOf.get(seq) ?? 0 }))
			return { totalTokens: nodes.reduce((a, n) => a + n.tokens, 0), nodes }
		},
	}
	let shrinkTo = 0
	const engine = {
		compactRegion: async (start, end) => {
			calls.push({ kind: 'bounded', start, end })
			shrinkTo = Math.min(meter.measure().totalTokens, 25000 + retainTokens)
			// 模拟：遮蔽区间被换成一份摘要节点
			surface.nodes = [surface.nodes[0], surface.nodes[surface.nodes.length - 1]]
			return engineReturns()
		},
		compactIfNeeded: async (agent, trigger) => {
			calls.push({ kind: 'fallback', trigger })
			return engineReturns()
		},
	}
	const ctx = makeCtx({ handlers, calls, logs, warns, meter, engine, services })
	apply(ctx, { compactAtTokens, retainTokens, minIntervalMs, ...config })
	const agent = { session }
	// 上下文只由“新节点”增长，压缩后 surface 被裁剪
	const grow = (n) => push('tool/result', n)
	return { handlers, calls, logs, warns, push, grow, agent, session, meter, ctx, shrinkTo: () => shrinkTo }
}

{
	const w = makeWorld({ minIntervalMs: 0 })
	w.push('system/message', 20000)
	// 一步：有入站消息 → 不压
	for (let i = 0; i < 4; i += 1) w.push('user/message', 25000)
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [{ role: 'user' }], signal: undefined }, () => Promise.resolve())
	check('有入站消息的步不压', w.calls.length === 0, JSON.stringify(w.calls))

	// 下一步：无入站消息、上下文 120K → 压
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [], signal: undefined }, () => Promise.resolve())
	check('延续步越线即压（步级）', w.calls.length === 1 && w.calls[0].kind === 'bounded', JSON.stringify(w.calls))
	check('走的是自选区间的 compactRegion', w.calls[0].kind === 'bounded')

	// 压完 armed=false，即使还在阈值上也只压一次
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [], signal: undefined }, () => Promise.resolve())
	check('压完不连压', w.calls.length === 1, JSON.stringify(w.calls))

	// 回合结束兜底路径也在
	check('回合级钩子已注册', typeof w.handlers.get('agent/turn-stopping') === 'function')
}

// ── 3. 引擎拒绝自选区间 → 退回 compactIfNeeded ─────────────────────────────
{
	const handlers = new Map()
	const calls = []
	const logs = []
	const warns = []
	const surface = { nodes: [1, 2, 3, 4], replaceGeneration: 0 }
	const types = new Map([[1, 'system/message'], [2, 'user/message'], [3, 'user/message'], [4, 'user/message']])
	const tok = new Map([[1, 20000], [2, 30000], [3, 30000], [4, 30000]])
	const session = { id: 's2', surface, eventAt: (seq) => ({ type: types.get(seq) }) }
	const meter = { measure: () => ({ totalTokens: 110000, nodes: surface.nodes.map((seq) => ({ seq, tokens: tok.get(seq) })) }) }
	const engine = {
		compactRegion: async () => {
			calls.push('bounded')
			throw new Error('summary is not smaller than the shadowed content')
		},
		compactIfNeeded: async () => {
			calls.push('fallback')
			return { shadowedRange: { start: 2, end: 2 } }
		},
	}
	apply(makeCtx({ handlers, calls, logs, warns, meter, engine }), { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0 })
	await handlers.get('agent/pre-step')({ agent: { session }, messages: [], signal: undefined }, () => Promise.resolve())
	check('自选区间被拒 → 退回引擎选择', calls.join(',') === 'bounded,fallback', calls.join(','))
	check('回退时告警带上被拒区间', warns.some((l) => l.includes('rejected')), JSON.stringify(warns))

	// 引擎两条路都说「摘要压不小」= 时机偏早，不是错误：只记 info、不告警，并等上下文回落重新武装。
	// 只在回退调用也抛时才会走到这个分支，所以这里用没有 compactRegion 的引擎。
	const handlers2 = new Map()
	const warns2 = []
	const logs2 = []
	const engine2 = { compactIfNeeded: async () => { throw new Error('summary is not smaller than the shadowed content') } }
	apply(makeCtx({ handlers: handlers2, calls: [], logs: logs2, warns: warns2, meter, engine: engine2 }), { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0 })
	await handlers2.get('agent/pre-step')({ agent: { session: { ...session, id: 's2b' } }, messages: [], signal: undefined }, () => Promise.resolve())
	check('「摘要压不小」按时机偏早处理（不告警）', warns2.length === 0 && logs2.some((l) => l.includes('too early')), JSON.stringify({ warns: warns2, logs: logs2 }))
}

// ── 4. 配置校验 ────────────────────────────────────────────────────────────
{
	const bare = () => ({ get: () => undefined, on: () => {}, effect: () => {}, inject: () => ({ dispose: () => Promise.resolve() }), sessionProjections: { snapshot: () => ({ values: {} }) } })
	const bad = (cfg) => {
		try {
			apply(bare(), cfg)
			return false
		} catch {
			return true
		}
	}
	check('retainTokens > compactAtTokens/2 被拒', bad({ compactAtTokens: 100000, retainTokens: 60000 }))
	check('retainTokens=0 允许', !bad({ compactAtTokens: 100000, retainTokens: 0 }))
	check('非法 trigger 被拒', bad({ trigger: 'whenever' }))
	check('非法 logLevel 被拒', bad({ logLevel: 'debug' }))
	check('非法 tooEarlyPattern 被拒', bad({ tooEarlyPattern: '(' }))
	check('tooEarlyPattern 留空 = 关闭特判，允许', !bad({ tooEarlyPattern: '' }))
}

// ── 5. 新参数与热改 ────────────────────────────────────────────────────────
{
	// 钩子可以单独关闭
	const handlers = new Map()
	const off = makeCtx({ handlers, calls: [], logs: [], warns: [] })
	apply(off, { hookPreStep: false, hookTurnStopping: false })
	// 「切模型先压一次」是**独立**的钩子（挂在 agent/request 上，不归这两个步级/回合级开关管）：
	// 关掉步级与回合级压缩以后它仍然要工作，否则「换供应商时把历史重传一遍」就没人拦了。
	check('两个步级/回合级钩子都能关（只留切模型那条）', [...handlers.keys()].join(',') === 'agent/request', [...handlers.keys()].join(','))

	const onlyTurn = new Map()
	apply(makeCtx({ handlers: onlyTurn, calls: [], logs: [], warns: [] }), { hookPreStep: false })
	check('只留回合级兜底 + 切模型压缩', [...onlyTurn.keys()].join(',') === 'agent/request,agent/turn-stopping', [...onlyTurn.keys()].join(','))

	// 切模型那条钩子**无条件挂载**：compactOnModelSwitch 是 volatile 键，热改只写引用、
	// 不重跑 apply，所以按它决定挂不挂会让热改变成静默空操作。开关在每次调用里现读。
	const noSwitch = new Map()
	apply(makeCtx({ handlers: noSwitch, calls: [], logs: [], warns: [] }), { hookPreStep: false, hookTurnStopping: false, compactOnModelSwitch: false })
	check('关掉开关后钩子仍在挂（开关在调用时现读，热改才有效）', [...noSwitch.keys()].join(',') === 'agent/request', [...noSwitch.keys()].join(','))
}

{
	// skipInboundSteps=false：越线当步就压（代价是消息上屏要等摘要）
	const w = makeWorld({ skipInboundSteps: false })
	w.push('system/message', 20000)
	for (let i = 0; i < 4; i += 1) w.push('user/message', 25000)
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [{ role: 'user' }], signal: undefined }, () => Promise.resolve())
	check('skipInboundSteps=false 时有入站消息也压', w.calls.length === 1, JSON.stringify(w.calls))
}

{
	// trigger 可配：自选区间被拒后回退用的 trigger 跟着变
	const handlers = new Map()
	const calls = []
	const logs = []
	const warns = []
	const surface = { nodes: [1, 2, 3, 4], replaceGeneration: 0 }
	const types = new Map([[1, 'system/message'], [2, 'user/message'], [3, 'user/message'], [4, 'user/message']])
	const tok = new Map([[1, 20000], [2, 30000], [3, 30000], [4, 30000]])
	const session = { id: 's3', surface, eventAt: (seq) => ({ type: types.get(seq) }) }
	const meter = { measure: () => ({ totalTokens: 110000, nodes: surface.nodes.map((seq) => ({ seq, tokens: tok.get(seq) })) }) }
	const seen = []
	const engine = {
		compactRegion: async () => {
			throw new Error('range rejected')
		},
		compactIfNeeded: async (agent, trigger) => {
			seen.push(trigger)
			return { shadowedRange: { start: 2, end: 2 } }
		},
	}
	apply(makeCtx({ handlers, calls, logs, warns, meter, engine }), { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0, trigger: 'pressure' })
	await handlers.get('agent/pre-step')({ agent: { session }, messages: [], signal: undefined }, () => Promise.resolve())
	check('trigger 可配（回退时用 pressure）', seen.join(',') === 'pressure', JSON.stringify(seen))
}

{
	// 自定义「时机偏早」文案：引擎换措辞时不必改代码
	const handlers = new Map()
	const logs = []
	const warns = []
	const surface = { nodes: [1, 2, 3, 4], replaceGeneration: 0 }
	const types = new Map([[1, 'system/message'], [2, 'user/message'], [3, 'user/message'], [4, 'user/message']])
	const tok = new Map([[1, 20000], [2, 30000], [3, 30000], [4, 30000]])
	const session = { id: 's4', surface, eventAt: (seq) => ({ type: types.get(seq) }) }
	const meter = { measure: () => ({ totalTokens: 110000, nodes: surface.nodes.map((seq) => ({ seq, tokens: tok.get(seq) })) }) }
	const engine = { compactIfNeeded: async () => { throw new Error('summary too big for this surface') } }
	apply(makeCtx({ handlers, calls: [], logs, warns, meter, engine }), { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0, tooEarlyPattern: 'too big for this surface' })
	await handlers.get('agent/pre-step')({ agent: { session }, messages: [], signal: undefined }, () => Promise.resolve())
	check('tooEarlyPattern 可配（认自定义文案）', warns.length === 0 && logs.some((l) => l.includes('too early')), JSON.stringify({ warns, logs }))

	// 留空 = 关闭特判 → 同样的文案被当成真实失败：保持武装 + 告警
	const handlers2 = new Map()
	const warns2 = []
	apply(makeCtx({ handlers: handlers2, calls: [], logs: [], warns: warns2, meter, engine }), { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0, tooEarlyPattern: '' })
	await handlers2.get('agent/pre-step')({ agent: { session: { ...session, id: 's4b' } }, messages: [], signal: undefined }, () => Promise.resolve())
	check('tooEarlyPattern 留空 = 关闭特判（走真实失败）', warns2.some((l) => l.includes('failed')), JSON.stringify(warns2))
}

{
	// logLevel 可配 + 热改立即生效（每次都 get() 读当前值）
	const w = makeWorld({ logLevel: 'silent' })
	w.push('system/message', 20000)
	for (let i = 0; i < 4; i += 1) w.push('user/message', 25000)
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [], signal: undefined }, () => Promise.resolve())
	check('logLevel=silent 时不输出', w.logs.length === 0 && w.warns.length === 0, JSON.stringify(w.logs))
	check('logLevel=silent 不影响压缩本身', w.calls.length === 1)
}

{
	// loader 传进来的是 { get } 引用对象：必须解引用，否则 Number.isFinite(ref) 不成立会直接抛
	const compactRef = volatileRef(100000)
	const retainRef = volatileRef(40000)
	const w = makeWorld({ compactAtTokens: compactRef, retainTokens: retainRef })
	w.push('system/message', 20000)
	for (let i = 0; i < 4; i += 1) w.push('user/message', 25000)
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [], signal: undefined }, () => Promise.resolve())
	check('volatile 引用字段被解引用（不误判为非法数值）', w.calls.length === 1, JSON.stringify(w.calls))

	// 热改：阈值抬到 200K 后 120K 视为未越线 → 重新武装，不压
	compactRef[WRITE](200000)
	w.session.id = 's1-hot'
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [], signal: undefined }, () => Promise.resolve())
	check('热改阈值立即生效（未越线则不压）', w.calls.length === 1, JSON.stringify(w.calls))

	// 热改出一个非法组合（retain 2× > compactAt）→ 运行期钳制并告警，而不是卡死会话
	retainRef[WRITE](160000)
	w.grow(200000)
	w.session.id = 's1-hot2'
	await w.handlers.get('agent/pre-step')({ agent: w.agent, messages: [], signal: undefined }, () => Promise.resolve())
	check('热改成非法组合时钳制并告警', w.warns.some((l) => l.includes('clamping')), JSON.stringify(w.warns))
}

{
	// 非法组合在装载时仍然直接报错（schema 管不了跨字段关系）
	const bare = () => ({ get: () => undefined, on: () => {}, effect: () => {}, inject: () => ({ dispose: () => Promise.resolve() }), sessionProjections: { snapshot: () => ({ values: {} }) } })
	let threw = false
	try {
		apply(bare(), { compactAtTokens: volatileRef(100000), retainTokens: volatileRef(60000) })
	} catch {
		threw = true
	}
	check('引用字段的非法组合装载时被拒', threw)
}

// ── 6. 设置页与历史统计的接线 ──────────────────────────────────────────────
{
	const routes = []
	const configured = []
	const ctx = makeCtx({
		handlers: new Map(),
		calls: [],
		logs: [],
		warns: [],
		meter: { measure: () => ({ totalTokens: 0, nodes: [] }) },
		engine: {},
		services: {
			connection: {
				fetch: {
					register: (route) => {
						routes.push(route)
						return () => {
							const index = routes.indexOf(route)
							if (index >= 0) routes.splice(index, 1)
						}
					},
				},
			},
			settings: {
				configure: (presentation, owner) => {
					configured.push({ presentation, owner })
					return () => {
						configured.pop()
					}
				},
			},
		},
	})
	ctx.fiber = { marker: 'parent-fiber' }
	apply(ctx, { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0 })
	check('有 connection 服务时注册统计数据路由', routes.length === 1 && routes[0].path === '/api/step-compact/stats', JSON.stringify(routes.map((r) => r.path)))
	check(
		'统计路由只接 GET / 缓冲请求体（只读接口）',
		routes[0]?.methods?.join(',') === 'GET' && routes[0]?.requestBody === 'buffered',
		JSON.stringify(routes[0] && { methods: routes[0].methods, requestBody: routes[0].requestBody }),
	)
	check('关掉自动 schema 页（自带设置 tab 只占一个入口）', configured.length === 1 && configured[0].presentation?.auto === false, JSON.stringify(configured.map((c) => c.presentation)))
	check('presentation 记在父级 fiber 上（子作用域卸载不带走它）', configured[0]?.owner === ctx.fiber, JSON.stringify(configured[0]?.owner))
	const handler = routes[0]?.fetch
	const response = handler === undefined ? undefined : await handler(new Request('http://127.0.0.1/api/step-compact/stats'))
	const body = response === undefined ? undefined : await response.json()
	check('统计路由在无持久层时也回 200 + 空统计（不报错）', response?.status === 200 && body?.ok === true && body?.totals?.compactions === 0, JSON.stringify({ status: response?.status, ok: body?.ok, totals: body?.totals }))
	await ctx.dispose()
	check('卸载插件时注销统计路由与设置页', routes.length === 0 && configured.length === 0, JSON.stringify({ routes: routes.length, configured: configured.length }))
}

{
	// headless / sdk profile 里没有 connection、settings：插件必须照常装载，只是没有 UI 和路由
	const bare = makeCtx({
		handlers: new Map(),
		calls: [],
		logs: [],
		warns: [],
		meter: { measure: () => ({ totalTokens: 0, nodes: [] }) },
		engine: {},
	})
	let threw = null
	try {
		apply(bare, { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0 })
	} catch (error) {
		threw = error
	}
	check('缺 connection / settings 时照常装载（headless profile）', threw === null, String(threw))
	check('缺服务时不留下半启动的子作用域', bare.children.length === 0, JSON.stringify(bare.children.length))
	await bare.dispose()
}

// ── 8. 压不动的会话不能卡死：基准 + 压缩周期重新武装 ─────────────────────────
//
// 2026-11-27 现场：一个长会话 369 次采样，上下文长度稳定在 124k–325k，
// compactAtTokens=80000 永远够不着。旧判据要求回落到 80000 以下才重新武装，
// 压缩成功后 armed 停在 false，之后每一步都在武装检查处直接返回 —— 该会话最后一次
// 真正压缩停在 11-27 02:06:46。这条用例固定住「压不动也会按周期重试」。
{
	const handlers = new Map()
	const calls = []
	const warns = []
	// 引擎压得动但压不回阈值以下：只砍掉一半，仍然远在 80000 之上。
	let total = 300000
	const meter = { measure: () => ({ totalTokens: total, nodes: [] }) }
	const engine = {
		compactRegion: async (start, end) => {
			calls.push(total)
			return { shadowedRange: { start: 2, end: 9 } }
		},
		compactIfNeeded: async () => {
			calls.push(total)
			return { shadowedRange: { start: 2, end: 9 } }
		},
	}
	apply(makeCtx({ handlers, calls, logs: [], warns, meter, engine }), { compactAtTokens: 80000, retainTokens: 20000, minIntervalMs: 0 })
	const agent = { session: { id: 's8', surface: { nodes: [], replaceGeneration: 0 }, eventAt: () => undefined } }
	const step = () => handlers.get('agent/pre-step')({ agent, messages: [], signal: undefined }, () => Promise.resolve())

	await step()
	check('越过阈值压一次', calls.length === 1, JSON.stringify(calls))

	// 长度没掉下去、也没再涨：不该连压。
	await step()
	await step()
	check('压不动、长度不变时不连压', calls.length === 1, JSON.stringify(calls))

	// 涨了一个压缩周期（80000-20000=60000）→ 重试一次。
	total = 360000
	await step()
	check('再涨一个压缩周期后重试', calls.length === 2, JSON.stringify(calls))

	// 周期内的小幅上涨不触发。
	total = 380000
	await step()
	check('周期内的小幅上涨不触发', calls.length === 2, JSON.stringify(calls))

	// 旧判据的反证：若门槛仍等于 compactAtTokens，300000 早已越线，但 armed=false 会让
	// 上面第二、三次调用永远返回。此处确认 armed 没有卡在 false。
	// 注意基准是「每次压完之后第一次观测到的长度」，所以 380000 那次也把基准抬到了 380000，
	// 下一次要涨到 380000+60000=440000 才重试。
	total = 450000
	await step()
	check('门槛跟着基准走，不会卡死在 armed=false', calls.length === 3, JSON.stringify(calls))
}

// ── 9. 切模型先压一次（compactOnModelSwitch）─────────────────────────────
//
// 用户 2026-12-01 口径：切模型时（**不同供应商的同名模型也算不同模型**）先把历史压缩再上传。
// 依据是 2026-11-27 的事故：会话从 baidu（缓存命中 95.6%）切到 dds（39.6%）后，同一批
// 历史在新供应商那里全部算 cache-miss，20.6M 输入 token 里约 19.1M 是全价重传。
{
	/**
	 * 造一个能跑 agent/request 的世界。
	 * 24 个节点、每个 5000 token（system 头也是 5000）⇒ 120000 > compactAtTokens=100000，
	 * 所以「阈值以上」这个前提成立。retain 8000 ⇒ 尾部只留 2 个节点（剪切点 = seq22），
	 * retain 40000 ⇒ 留 8 个（剪切点 = seq16）：两者端点不同，可以反推实际用了哪个保留值。
	 */
	const makeSwitchWorld = ({ config = {}, previousConfig, total } = {}) => {
		const handlers = new Map()
		const calls = []
		const logs = []
		const warns = []
		const nodes = Array.from({ length: 24 }, (_, i) => i + 1)
		const types = new Map(nodes.map((seq) => [seq, seq === 1 ? 'system/message' : 'user/message']))
		const session = {
			id: 'sw',
			surface: { nodes },
			eventAt: (seq) => ({ type: types.get(seq) }),
			requestHeader: () => (previousConfig === undefined ? undefined : { config: previousConfig }),
		}
		const tokensNow = () => total ?? nodes.length * 5000
		const meter = { measure: () => ({ totalTokens: tokensNow(), nodes: nodes.map((seq) => ({ seq, tokens: 5000 })) }) }
		const engine = {
			compactRegion: async (start, end) => {
				calls.push({ kind: 'bounded', start, end })
				return { shadowedRange: { start, end } }
			},
			compactIfNeeded: async () => {
				calls.push({ kind: 'fallback' })
				return { shadowedRange: { start: 2, end: 9 } }
			},
		}
		const ctx = makeCtx({ handlers, calls, logs, warns, meter, engine })
		apply(ctx, { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0, ...config })
		const agent = { session }
		const request = async (target) => {
			// agent/request 的形状：`next()` 返回真实要用的 { provider, model }。
			// agent 由 cordis 的 agentEvents 分发器注入（dsh-agent lib/types/dispatch.js:46），
			// 载荷里本来就没有 agent 字段，这里手动补上以模拟注入结果。
			const run = handlers.get('agent/request')
			if (typeof run !== 'function') return undefined // 开关关掉时钩子根本没挂
			return run({ agent, signal: undefined }, () => Promise.resolve(target))
		}
		return { handlers, calls, logs, warns, request, agent, session }
	}

	// 跨供应商：压，而且用 switchRetainTokens（默认 8000）而不是常规 40000
	{
		const w = makeSwitchWorld({ previousConfig: { provider: 'baidu', model: 'deepseek-v4.1-flash' } })
		const out = await w.request({ provider: 'dds', model: 'deepseek-v4.1-flash' })
		check('跨供应商切换会压缩历史', w.calls.length === 1 && w.calls[0].kind === 'bounded', JSON.stringify(w.calls))
		check('切换压缩用 switchRetainTokens（留更短的尾巴）', w.calls[0].end === 22, JSON.stringify(w.calls[0]))
		check('切换压缩不阻断请求（原样返回目标路由）', out.provider === 'dds' && out.model === 'deepseek-v4.1-flash', JSON.stringify(out))
	}

	// 同供应商换模型：也是换模型（缓存按模型走），要压
	{
		const w = makeSwitchWorld({ previousConfig: { provider: 'baidu', model: 'deepseek-v4.1-flash' } })
		await w.request({ provider: 'baidu', model: 'deepseek-v4.1-pro' })
		check('同供应商换模型也算换模型（要压）', w.calls.length === 1, JSON.stringify(w.calls))
	}

	// 不同供应商的同名模型 = 不同模型（用户明确口径）
	{
		const w = makeSwitchWorld({ previousConfig: { provider: 'ali', model: 'deepseek-v4.1-flash' } })
		await w.request({ provider: 'baidu', model: 'deepseek-v4.1-flash' })
		check('不同供应商的同名模型算换模型（要压）', w.calls.length === 1, JSON.stringify(w.calls))
	}

	// 只换 reasoningEffort：provider/model 都没变，不算换模型
	{
		const w = makeSwitchWorld({ previousConfig: { provider: 'baidu', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } })
		await w.request({ provider: 'baidu', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' })
		check('只换 effort 不算换模型（不压）', w.calls.length === 0, JSON.stringify(w.calls))
	}

	// 首次请求（没有上一次请求头）：不压，交给常规阈值
	{
		const w = makeSwitchWorld({ previousConfig: undefined })
		await w.request({ provider: 'baidu', model: 'deepseek-v4.1-flash' })
		check('首次请求没有旧路由可比（不压）', w.calls.length === 0, JSON.stringify(w.calls))
	}

	// 阈值以下不压：历史不够大时，摘要开销不小于直接重传，压缩是净亏
	{
		const w = makeSwitchWorld({ previousConfig: { provider: 'baidu', model: 'm' }, total: 60000 })
		await w.request({ provider: 'dds', model: 'm' })
		check('阈值以下的切换不压（摘要开销不划算）', w.calls.length === 0, JSON.stringify(w.calls))
	}

	// Epoch 门：同一段历史只压一次。offpeak 在 TIMEOUT/QUOTA 时自动换模型，
	// 端点抖动那几分钟里路由会来回跳；照「每次变化都压」会变成每跳一次付一次摘要钱。
	{
		const w = makeSwitchWorld({ previousConfig: { provider: 'baidu', model: 'm' } })
		await w.request({ provider: 'dds', model: 'm' })
		check('第一次切换压一次', w.calls.length === 1, JSON.stringify(w.calls))
		await w.request({ provider: 'ali', model: 'm' })
		check('同一 Epoch 内的第二次切换不再压（不重复付摘要钱）', w.calls.length === 1, JSON.stringify(w.calls))
		// 跳过可能落在两个分支上：刚压完还没量新基准（needsBaseline），或本 Epoch 已压过
		// 且尚未涨回一个压缩周期（armed=false）。两者都要能说清「为什么不压」。
		check('第二次切换有明确的跳过日志', w.logs.some((l) => l.includes('nothing to re-condense') || l.includes('already condensed at this epoch')), JSON.stringify(w.logs))
	}

	// 开关关掉：钩子还在，但一次都不压
	{
		const w = makeSwitchWorld({ config: { compactOnModelSwitch: false }, previousConfig: { provider: 'baidu', model: 'm' } })
		await w.request({ provider: 'dds', model: 'm' })
		check('compactOnModelSwitch=false 时不压（钩子仍在，开关现读）', w.calls.length === 0 && w.handlers.has('agent/request'), JSON.stringify({ calls: w.calls, has: w.handlers.has('agent/request') }))
	}

	// 默认开启时切换即压（上面「跨供应商切换会压缩历史」已覆盖开箱行为）

	// 压缩失败不能挡住请求（压缩是省钱的优化，不是正确性前提）
	{
		const handlers = new Map()
		const warns = []
		const nodes = [1, 2, 3]
		const types = new Map([[1, 'system/message'], [2, 'user/message'], [3, 'user/message']])
		const session = { id: 'swfail', surface: { nodes }, eventAt: (seq) => ({ type: types.get(seq) }), requestHeader: () => ({ config: { provider: 'baidu', model: 'm' } }) }
		const meter = { measure: () => ({ totalTokens: 200000, nodes: nodes.map((seq) => ({ seq, tokens: 90000 })) }) }
		const engine = { compactRegion: async () => { throw new Error('summarizer unavailable') }, compactIfNeeded: async () => { throw new Error('summarizer unavailable') } }
		apply(makeCtx({ handlers, calls: [], logs: [], warns, meter, engine }), { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0 })
		const out = await handlers.get('agent/request')({ agent: { session }, signal: undefined }, () => Promise.resolve({ provider: 'dds', model: 'm2' }))
		check('切换压缩失败只告警、请求照发', out.provider === 'dds' && warns.some((l) => l.includes('switch compaction failed')), JSON.stringify({ out, warns }))
	}

	// 节流：minIntervalMs 内第二次切换不再压（enforce 与手切可能连写两次选择）。
	// 这里要先越过 Epoch 门，所以用「首轮切换 → 涨一个压缩周期 → 再切换」的序列，
	// 并把 minIntervalMs 设得比两次调用之间的真实间隔大。
	{
		const w = makeSwitchWorld({ config: { minIntervalMs: 60000 }, previousConfig: { provider: 'baidu', model: 'm' } })
		await w.request({ provider: 'dds', model: 'm' })
		check('节流前第一次切换压一次', w.calls.length === 1, JSON.stringify(w.calls))
		// 模拟「涨了一个压缩周期」：armed 已置 false，但切换路径的 Epoch 门按 needsBaseline 复位，
		// 这里直接构造连续两次切换，第二次应当被 minIntervalMs 挡下。
		const w2 = makeSwitchWorld({ config: { minIntervalMs: 60000 }, previousConfig: { provider: 'baidu', model: 'm' } })
		await w2.request({ provider: 'dds', model: 'm' })
		const before = w2.calls.length
		await w2.request({ provider: 'ali', model: 'm' })
		check('minIntervalMs 内不再压（第二次被节流或 Epoch 门拦住）', w2.calls.length === before, JSON.stringify(w2.calls))
	}
}

rmSync(sandboxHome, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
