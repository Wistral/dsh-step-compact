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
function makeWorld({ compactAtTokens = 100000, retainTokens = 40000, minIntervalMs = 0, engineReturns = () => ({ shadowedRange: { start: 2, end: 9 } }) } = {}) {
	const handlers = new Map()
	const calls = []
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
		compactIfNeeded: async () => {
			calls.push({ kind: 'fallback' })
			return engineReturns()
		},
	}
	const ctx = {
		get: (name) => (name === 'tokenMeter' ? meter : name === 'agentPresets' ? { serviceFor: () => engine } : undefined),
		on: (event, handler) => handlers.set(event, handler),
		effect: () => {},
		sessionProjections: { snapshot: () => ({ values: {} }) },
	}
	apply(ctx, { compactAtTokens, retainTokens, minIntervalMs })
	const agent = { session }
	// 上下文只由“新节点”增长，压缩后 surface 被裁剪
	const grow = (n) => push('tool/result', n)
	return { handlers, calls, push, grow, agent, session, meter, ctx, shrinkTo: () => shrinkTo }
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
	apply({ get: (n) => (n === 'tokenMeter' ? meter : { serviceFor: () => engine }), on: (e, h) => handlers.set(e, h), effect: () => {}, sessionProjections: { snapshot: () => ({ values: {} }) } }, { compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 0 })
	await handlers.get('agent/pre-step')({ agent: { session }, messages: [], signal: undefined }, () => Promise.resolve())
	check('自选区间被拒 → 退回引擎选择', calls.join(',') === 'bounded,fallback', calls.join(','))
}

// ── 4. 配置校验 ────────────────────────────────────────────────────────────
{
	const bad = (cfg) => {
		try {
			apply({ get: () => undefined, on: () => {}, effect: () => {}, sessionProjections: { snapshot: () => ({ values: {} }) } }, cfg)
			return false
		} catch {
			return true
		}
	}
	check('retainTokens > compactAtTokens/2 被拒', bad({ compactAtTokens: 100000, retainTokens: 60000 }))
	check('retainTokens=0 允许', !bad({ compactAtTokens: 100000, retainTokens: 0 }))
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
