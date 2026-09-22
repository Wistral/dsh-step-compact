/**
 * step-compact — 按「上下文累计 token 跨过 N 级台阶」触发一次压缩。
 *
 * 判据：会话日志里提供方上报用量的累计和（uncachedInput + output + cacheRead +
 * cacheWrite，含命中缓存的 token），每跨过 stepTokens 的整数倍各触发一次。
 * 例：stepTokens=50000 → 累计过 50K 触发一次，过 100K 再触发一次，依此类推。
 *
 * 基线：插件第一次看到某个会话时，把当前累计量当作 0 级台阶，之后只对「新跨过的」
 * 里程碑各压一次。装入之前已经跨过的历史台阶不补压——否则一个累计 20M 的老会话
 * 会在每个 pre-step 补一级，等于每步压缩一次（实测故障，见 README「已知缺陷」）。
 *
 * 与内置 compaction-basic 的区别：后者按「当前请求占模型窗口的比例」判据，本插件
 * 按「整个会话累计消耗」判据——压缩不会让累计量回落，所以台阶是单向的里程碑。
 *
 * 挂载：host 半，无需 client 半。<50000, 50000, 200000>
 */
export const name = 'step-compact'

// cordis 的 ctx 代理只暴露已声明 inject 的服务：读投影必须声明 sessionProjections，
// 否则访问会抛 "cannot get property ... without inject"。
export const inject = ['sessionProjections']

export function apply(ctx, config) {
	const log = (...args) => console.log('[step-compact]', ...args)
	const warn = (...args) => console.warn('[step-compact]', ...args)
	// 配置由 loader 作为 apply 的第二个参数下发（ctx.config 未 inject 时不可读）。
	const { baseTokens = 0, stepTokens = 50000 } = config ?? {}

	if (!Number.isFinite(baseTokens) || baseTokens < 0) throw new Error('step-compact: baseTokens must be a non-negative number')
	if (!Number.isFinite(stepTokens) || stepTokens <= 0) throw new Error('step-compact: stepTokens must be a positive number')

	/** session.id → 已经触发过的最高台阶序号（0 = 尚未跨过 base+step）。 */
	const firedBracket = new Map()
	/** session.id → 已经对齐过基线，避免把装上之前的里程碑逐级补压。 */
	const baselined = new Set()
	/** session.id → 压缩进行中，避免 pre-step 重入。 */
	const inFlight = new Set()

	/** 累计用量口径：四个互斥 bucket 之和，cacheRead/cacheWrite 即命中缓存的 token。 */
	const cumulativeTokens = (session) => {
		// stateOf 返回该 unit 的完整 host state（{ totals, last }），累计量在 totals 上。
		const state = ctx.sessionProjections.stateOf(session, 'tokenUsage')
		const totals = state?.totals
		if (totals === undefined) return 0
		return (totals.uncachedInputTokens ?? 0)
			+ (totals.outputTokens ?? 0)
			+ (totals.cacheReadTokens ?? 0)
			+ (totals.cacheWriteTokens ?? 0)
	}

	/** 当前累计量已经跨到第几级台阶（0 = 一级都没到）。 */
	const bracketOf = (total) => {
		const crossed = total - baseTokens
		return crossed < stepTokens ? 0 : Math.floor(crossed / stepTokens)
	}

	/** 每次尝试压缩打一行：累计量由哪几个 bucket 组成、跨到了哪一级台阶。 */
	const logAttempt = (session, total, boundary, target) => {
		const totals = ctx.sessionProjections.stateOf(session, 'tokenUsage')?.totals ?? {}
		const parts = ['uncachedInput', 'output', 'cacheRead', 'cacheWrite']
			.map((key) => `${key}=${totals[`${key}Tokens`] ?? 0}`)
			.join(' ')
		const window = ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure?.contextWindow
		log(`session ${session.id}: cumulative=${total} boundary=${boundary} bracket=${target} (${parts}) window=${window ?? 'unknown'}`)
	}

	const maybeCompact = async (agent, signal) => {
		if (agent?.session === undefined) return
		if (signal !== undefined && signal.aborted) return
		const session = agent.session
		if (inFlight.has(session.id)) return

		const total = cumulativeTokens(session)
		const reached = bracketOf(total)
		// 首次看到这个会话：把台阶基线对齐到「当前累计量」，已经跨过的历史里程碑
		// 不再补压。baseTokens 默认 0，若直接以 0 为基线，一个累计已经 20M 的老
		// 会话会把 376 级历史台阶当成待办，在每个 pre-step 补一级——实测每步压一
		// 次、单次摘要约 35K token（见 README「已知缺陷」）。
		if (!baselined.has(session.id)) {
			baselined.add(session.id)
			firedBracket.set(session.id, reached)
			log(`session ${session.id}: baseline ${reached} at cumulative=${total}; next fire at ${baseTokens + (reached + 1) * stepTokens}`)
			return
		}
		// 一次只推进一级：跨了很多级时先压最早那一级，避免一步之内连压多次。
		const target = (firedBracket.get(session.id) ?? 0) + 1
		if (reached < target) return
		const boundary = baseTokens + target * stepTokens

		inFlight.add(session.id)
		try {
			// 压缩引擎按 preset 作用域挂在 agent 身上；web 之外（如 headless）没有
			// agentPresets 服务，此时退回 host 平面上的 ctx.compaction。
			// 用 ctx.get 而不是 ctx.<service>：前者不触发 inject 栅栏，缺服务给 undefined。
			const presets = ctx.get('agentPresets')
			const engine = presets?.serviceFor(agent, 'compaction') ?? ctx.get('compaction')
			if (engine === undefined || typeof engine.compactIfNeeded !== 'function') {
				warn(`session ${session.id}: no compaction service mounted; skipping boundary ${boundary}`)
				return
			}
			logAttempt(session, total, boundary, target)
			const result = await engine.compactIfNeeded(agent, 'context-overflow', signal)
			if (result === null || result === undefined) {
				// 台阶早于可压缩内容出现：此刻压缩没有可缩减的段落。记下这一级已经
				// 试过，等累计量再涨一级（表面必然更大）后接着往前推进。
				firedBracket.set(session.id, target)
				log(`session ${session.id}: cumulative ${total} reached ${boundary}, nothing condensable yet`)
			} else {
				firedBracket.set(session.id, target)
				const range = result.shadowedRange
				log(`session ${session.id}: cumulative ${total} reached ${boundary} → condensed ${range === undefined ? '?' : `${range.start}-${range.end}`}`)
			}
		} catch (error) {
			const message = error?.message ?? String(error)
			if (signal !== undefined && signal.aborted) {
				log(`session ${session.id}: compaction for boundary ${boundary} cancelled`)
			} else if (/not smaller than the shadowed/i.test(message)) {
				// 引擎嫌摘要不比被遮蔽内容小（表面太小）。这不是错误，只是时机偏早：
				// 跳过这一级，等下一级再试，避免每个 pre-step 都空转一次摘要调用。
				firedBracket.set(session.id, target)
				log(`session ${session.id}: boundary ${boundary} too early for the current surface (${message})`)
			} else {
				// 真实失败（网络、摘要模型不可用等）：不记账，下个 pre-step 重试同一级。
				warn(`session ${session.id}: compaction for boundary ${boundary} failed: ${message}`)
			}
		} finally {
			inFlight.delete(session.id)
		}
	}

	ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
		try {
			await maybeCompact(agent, signal)
		} catch (error) {
			warn('pre-step check failed:', error?.message ?? String(error))
		}
		return next()
	})

	ctx.effect(() => () => {
		firedBracket.clear()
		baselined.clear()
		inFlight.clear()
	})

	log(`armed: base=${baseTokens}, step=${stepTokens} (cumulative provider usage, cache reads included)`)
}