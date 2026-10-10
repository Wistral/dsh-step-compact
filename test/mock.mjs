// 逻辑回归：假 ctx + 假引擎，不起 DSH 进程。
//   node test/mock.mjs
import { apply, selectCompactRange } from '../index.js'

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

/** 收集日志的假 ctx（有 logger 时插件应走 ctx.logger，而不是 console）。 */
function makeCtx({ handlers, calls, logs, warns, meter, engine, projections }) {
	return {
		get: (name) => (name === 'tokenMeter' ? meter : name === 'agentPresets' ? { serviceFor: () => engine } : undefined),
		on: (event, handler) => handlers.set(event, handler),
		effect: () => {},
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
	}
}

function makeWorld({ compactAtTokens = 100000, retainTokens = 40000, minIntervalMs = 0, engineReturns = () => ({ shadowedRange: { start: 2, end: 9 } }), ...config } = {}) {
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
	const ctx = makeCtx({ handlers, calls, logs, warns, meter, engine })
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
	const bare = () => ({ get: () => undefined, on: () => {}, effect: () => {}, sessionProjections: { snapshot: () => ({ values: {} }) } })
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
	check('两个钩子都能关（关完不挂钩子）', handlers.size === 0, [...handlers.keys()].join(','))

	const onlyTurn = new Map()
	apply(makeCtx({ handlers: onlyTurn, calls: [], logs: [], warns: [] }), { hookPreStep: false })
	check('只留回合级兜底', [...onlyTurn.keys()].join(',') === 'agent/turn-stopping', [...onlyTurn.keys()].join(','))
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
	const bare = () => ({ get: () => undefined, on: () => {}, effect: () => {}, sessionProjections: { snapshot: () => ({ values: {} }) } })
	let threw = false
	try {
		apply(bare(), { compactAtTokens: volatileRef(100000), retainTokens: volatileRef(60000) })
	} catch {
		threw = true
	}
	check('引用字段的非法组合装载时被拒', threw)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
