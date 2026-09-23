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
 * 兜底。内置挂在 `agent/pre-step`，本插件挂在 `agent/turn-stopping`（见下方注释：
 * 为了不把「输入上屏」卡在摘要调用后面），互不干扰。
 *
 * 挂载：host 半，无需 client 半。只改 `config` 可以热生效（patchReload: live）；
 * 换挂载点属于代码改动，需要重启 DSH。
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
	/** session.id → 压缩进行中，避免重入（回合结束的钩子理论上不会并发，防御性保留）。 */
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
				// 标记为已压、等上下文回落再重新武装，避免每个回合结束空转一次摘要调用。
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

	// 挂在回合结束、而不是 agent/pre-step。
	//
	// 原因：用户提交后，核心循环的顺序是
	//   1. inbox.claim()                         —— 队列行消失
	//   2. 触发 agent/pre-step（本插件原先在这里压）
	//   3. step() → session.append('user/message') —— 气泡才在对话里出现
	//   4. buildRequest() → llm.stream()
	// 在 2 里做压缩，就等于把「消息上屏」卡在一次摘要调用之后，输入提交后要等
	// 几十秒才显示。而 step() 里第 3 步和第 4 步之间没有任何钩子，插件无法把上屏
	// 提前。因此改为在回合结束（上屏、请求都已完成后）做压缩：
	//   - 显示路径完全回到上游行为（空闲提交立刻上屏）；
	//   - 「先压缩再处理输入」依然成立，而且更强：压缩在本回合就已完成，
	//     下一次输入到达时上下文已经是压缩后的；
	//   - 每个回合结束都会触发一次，仍然受 minIntervalMs 节流。
	// 代价：越过阈值的那一轮请求仍以压缩前的上下文发出，压缩发生在该轮结束之后。
	ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
		try {
			await maybeCompact(agent, signal)
		} catch (error) {
			warn('turn-stopping check failed:', error?.message ?? String(error))
		}
	})

	ctx.effect(() => () => {
		armed.clear()
		lastAttempt.clear()
		inFlight.clear()
	})

	log(`armed at agent/turn-stopping: compactAtTokens=${compactAtTokens}, minIntervalMs=${minIntervalMs} (current context length, cache reads included)`)
}
