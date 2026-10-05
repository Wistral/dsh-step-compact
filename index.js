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
 * 兜底。内置挂在 `agent/pre-step`，本插件挂在 `agent/pre-step`（步级，见下）与
 * `agent/turn-stopping`（回合级兜底）两处，互不干扰。
 *
 * 挂载：host 半，无需 client 半。只改 `config` 可以热生效（patchReload: live）；
 * 换挂载点属于代码改动，需要重启 DSH。
 */
export const name = 'step-compact'

// cordis 的 ctx 代理只暴露已声明 inject 的服务：读投影必须声明 sessionProjections，
// 否则访问会抛 "cannot get property ... without inject"。
export const inject = ['sessionProjections']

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

export function apply(ctx, config) {
	const log = (...args) => console.log('[step-compact]', ...args)
	const warn = (...args) => console.warn('[step-compact]', ...args)
	// 配置由 loader 作为 apply 的第二个参数下发（ctx.config 未 inject 时不可读）。
	const { compactAtTokens = 100000, retainTokens = 40000, minIntervalMs = 60000 } = config ?? {}

	if (!Number.isFinite(compactAtTokens) || compactAtTokens <= 0) throw new Error('step-compact: compactAtTokens must be a positive number')
	if (!Number.isFinite(retainTokens) || retainTokens < 0) throw new Error('step-compact: retainTokens must be a non-negative number')
	// 压缩后表面 ≈ system envelope + 摘要 + 保留尾巴，必须落回阈值以下才能重新武装，
	// 否则一次「压完仍在阈值上」会让这个会话永久停摆（armed 卡在 false）。
	if (retainTokens * 2 > compactAtTokens) throw new Error(`step-compact: retainTokens (${retainTokens}) must not exceed half of compactAtTokens (${compactAtTokens})`)
	if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) throw new Error('step-compact: minIntervalMs must be a non-negative number')

	/** session.id → 是否处于「已回落到阈值以下」的待触发状态；false = 已压过，等回落。 */
	const armed = new Map()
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
	const rangeFor = (session) => {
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
			retainTokens,
		})
	}

	/**
	 * 压一次。先按保留尾巴自选区间走 `compactRegion`；算不出区间、或引擎以
	 * 「区间不合法 / 摘要压不小」拒绝时，退回引擎自己的 `compactIfNeeded`。
	 * 压缩引擎按 preset 作用域挂在 agent 身上；web 之外（如 headless）没有
	 * agentPresets 服务，此时退回 host 平面上的 ctx.compaction。
	 * 用 ctx.get 而不是 ctx.<service>：前者不触发 inject 栅栏，缺服务给 undefined。
	 */
	const compact = async (agent, signal) => {
		const presets = ctx.get('agentPresets')
		const engine = presets?.serviceFor(agent, 'compaction') ?? ctx.get('compaction')
		if (engine === undefined || typeof engine.compactIfNeeded !== 'function') {
			warn(`session ${agent.session.id}: no compaction service mounted; skipping`)
			return null
		}
		const range = rangeFor(agent.session)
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
		return engine.compactIfNeeded(agent, 'context-overflow', signal)
	}

	/** @param where - 触发本次检查的钩子名，只进日志，方便分辨步级/回合级。 */
	const maybeCompact = async (agent, signal, where) => {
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
			log(`session ${session.id}: [${where}] context=${tokens} (${source}) >= ${compactAtTokens}; compacting`)
			const result = await compact(agent, signal)
			if (result === null || result === undefined) {
				// 此刻没有可缩减的段落（表面太小、或全在保留尾巴里）。保持武装，
				// 但由 minIntervalMs 节流，等表面长大后重试。
				log(`session ${session.id}: [${where}] context ${tokens} reached ${compactAtTokens}, nothing condensable yet (retry after ${minIntervalMs}ms)`)
			} else {
				armed.set(session.id, false)
				const range = result.shadowedRange
				log(`session ${session.id}: [${where}] context ${tokens} reached ${compactAtTokens} → condensed ${range === undefined ? '?' : `${range.start}-${range.end}`}`)
			}
		} catch (error) {
			const message = error?.message ?? String(error)
			if (signal !== undefined && signal.aborted) {
				log(`session ${session.id}: [${where}] compaction at context ${tokens} cancelled`)
			} else if (/not smaller than the shadowed/i.test(message)) {
				// 引擎嫌摘要不比被遮蔽内容小（表面太小）。这不是错误，只是时机偏早：
				// 标记为已压、等上下文回落再重新武装，避免每步空转一次摘要调用。
				armed.set(session.id, false)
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
	// 有入站消息的这一步跳过：pre-step 发生在 `session.append('user/message')` **之前**，
	// 在这里压缩会把「消息上屏」卡在一次摘要调用后面（v0.2.0 正是为此改挂回合结束的）。
	// 延续步（模型刚交了工具调用、正在回传结果）没有这个顾虑，而它恰恰是上下文增长最快
	// 的地方——每一步都可能是几十 KB 的工具结果。代价：用户提交那一刻若刚好越线，
	// 那一轮请求仍按压缩前的规模发出，压缩发生在下一步。
	ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
		try {
			if (!Array.isArray(messages) || messages.length === 0) await maybeCompact(agent, signal, 'pre-step')
		} catch (error) {
			warn('pre-step check failed:', error?.message ?? String(error))
		}
		return next()
	})

	// 钩子 2：回合级（`agent/turn-stopping`）—— 兜住「本回合最后一步之后才越线」的情况：
	// 那一步之后再没有 pre-step，只有回合结束这一次机会。
	ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
		try {
			await maybeCompact(agent, signal, 'turn-stopping')
		} catch (error) {
			warn('turn-stopping check failed:', error?.message ?? String(error))
		}
	})

	ctx.effect(() => () => {
		armed.clear()
		lastAttempt.clear()
		inFlight.clear()
	})

	log(`armed at agent/pre-step (per-step) + agent/turn-stopping (fallback): compactAtTokens=${compactAtTokens}, retainTokens=${retainTokens}, minIntervalMs=${minIntervalMs} (current context length, cache reads included)`)
}
