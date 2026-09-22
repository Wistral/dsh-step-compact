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
 * 兜底。两者都挂在 `agent/pre-step` 上，互不干扰。
 *
 * 挂载：host 半，无需 client 半。
 */
export const name = 'step-compact'

// cordis 的 ctx 代理只暴露已声明 inject 的服务：读投影必须声明 sessionProjections，
// 否则访问会抛 "cannot get property ... without inject"。
export const inject = ['sessionProjections']

export function apply(ctx, config) {
	const log = (...args) => console.log('[step-compact]', ...args)
	const warn = (...args) => console.warn('[step-compact]', ...args)
	// 配置由 loader 作为 apply 的第二个参数下发（ctx.config 未 inject 时不可读）。
	const { compactAtTokens = 100000, minIntervalMs = 60000 } = config ?? {}

	if (!Number.isFinite(compactAtTokens) || compactAtTokens <= 0) throw new Error('step-compact: compactAtTokens must be a positive number')
	if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) throw new Error('step-compact: minIntervalMs must be a non-negative number')

	/** session.id → 是否处于「已回落到阈值以下」的待触发状态；false = 已压过，等回落。 */
	const armed = new Map()
	/** session.id → 上次尝试压缩的时间戳，用于节流空转。 */
	const lastAttempt = new Map()
	/** session.id → 压缩进行中，避免 pre-step 重入。 */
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

	const maybeCompact = async (agent, signal) => {
		if (agent?.session === undefined) return
		if (signal !== undefined && signal.aborted) return
		const session = agent.session
		if (inFlight.has(session.id)) return

		const { tokens, source } = contextLength(session)
		if (tokens === undefined) return
		// 回落到阈值以下 → 重新武装；只有「从阈值下方涨上来」的那一次才触发。
		if (tokens < compactAtTokens) {
			armed.set(session.id, true)
			// 重新武装时清掉节流戳：上一次压缩过后又回落再涨上来，是一次新的跨越，
			// 不该被「距离上次尝试不足 minIntervalMs」压掉。
			lastAttempt.delete(session.id)
			return
		}
		if (armed.get(session.id) === false) return
		const now = Date.now()
		if (now - (lastAttempt.get(session.id) ?? 0) < minIntervalMs) return
		lastAttempt.set(session.id, now)

		inFlight.add(session.id)
		try {
			// 压缩引擎按 preset 作用域挂在 agent 身上；web 之外（如 headless）没有
			// agentPresets 服务，此时退回 host 平面上的 ctx.compaction。
			// 用 ctx.get 而不是 ctx.<service>：前者不触发 inject 栅栏，缺服务给 undefined。
			const presets = ctx.get('agentPresets')
			const engine = presets?.serviceFor(agent, 'compaction') ?? ctx.get('compaction')
			if (engine === undefined || typeof engine.compactIfNeeded !== 'function') {
				warn(`session ${session.id}: no compaction service mounted; skipping at context ${tokens}`)
				return
			}
			log(`session ${session.id}: context=${tokens} (${source}) >= ${compactAtTokens}; compacting`)
			const result = await engine.compactIfNeeded(agent, 'context-overflow', signal)
			if (result === null || result === undefined) {
				// 此刻没有可缩减的段落（表面太小或都在当前回合里）。保持武装，
				// 但由 minIntervalMs 节流，等表面长大后重试。
				log(`session ${session.id}: context ${tokens} reached ${compactAtTokens}, nothing condensable yet (retry after ${minIntervalMs}ms)`)
			} else {
				armed.set(session.id, false)
				const range = result.shadowedRange
				log(`session ${session.id}: context ${tokens} reached ${compactAtTokens} → condensed ${range === undefined ? '?' : `${range.start}-${range.end}`}`)
			}
		} catch (error) {
			const message = error?.message ?? String(error)
			if (signal !== undefined && signal.aborted) {
				log(`session ${session.id}: compaction at context ${tokens} cancelled`)
			} else if (/not smaller than the shadowed/i.test(message)) {
				// 引擎嫌摘要不比被遮蔽内容小（表面太小）。这不是错误，只是时机偏早：
				// 标记为已压、等上下文回落再重新武装，避免每个 pre-step 空转一次摘要调用。
				armed.set(session.id, false)
				log(`session ${session.id}: context ${tokens} too early for the current surface (${message})`)
			} else {
				// 真实失败（网络、摘要模型不可用等）：保持武装，节流后重试。
				warn(`session ${session.id}: compaction at context ${tokens} failed: ${message}`)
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
		armed.clear()
		lastAttempt.clear()
		inFlight.clear()
	})

	log(`armed: compactAtTokens=${compactAtTokens}, minIntervalMs=${minIntervalMs} (current context length, cache reads included)`)
}
