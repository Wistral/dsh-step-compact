/**
 * 历史收益统计：跨全部持久化会话折叠 compaction 事件，算出这个插件到底省了多少上下文。
 *
 * 数据源只有会话日志本身（`compaction/start|summary|end|prune`），不依赖插件自己的
 * 内存状态，所以重启、换 profile、甚至本插件没挂上的历史会话都能统计进去。
 *
 * 成本约束（这条是整个设计的支点）：全量 sweep 是 ~1600 个 zstd 日志 / ~2.2 GB，
 * 单次最坏 1 s（120 MB 解压 + 33 k 行 JSON.parse）。所以：
 * - 一律以持久层的 `revision` 为去重键，**没变过的日志不读**；
 * - 每读取一个会话就重新判定时间预算，超预算就收工，剩余部分由下一次请求续上；
 * - 折叠状态整体落到 `$DSH_HOME/storages/step-compact-stats.json`，重启不用重扫；
 * - 单个日志读失败只记一条失败计数，不影响其它会话，也不把已有折叠清零。
 *
 * 说明：这里把 `shadowedTokenCount` 叫「省下的 token」——它正是被摘要取代的那段
 * 事件在压缩前占用的 token 数，也就是压缩直接从请求里拿掉的量。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 缓存文件格式版本；不兼容时整份丢弃重扫，不做迁移。 */
export const CACHE_VERSION = 1
/** 缓存文件名（落在 `$DSH_HOME/storages/` 下）。 */
export const CACHE_FILE = 'step-compact-stats.json'
/** 缓存超过这个年龄，后台自动重扫一次。 */
export const SCAN_FRESH_MS = 5 * 60_000
/**
 * 单次扫描的时间预算；超时留到下一次请求续扫。
 *
 * 为什么不设很长：`SessionHandle.read` 内部是**同步**的 zstd 解帧（一个 48 MB 日志
 * 解压 693 ms），这段时间整个 Host 的事件循环是停的。一轮跑 2 分钟等于每轮都让
 * 面板卡 2 分钟，所以宁可短一点、多轮续扫。
 */
export const SCAN_MAX_MS = 45_000
/**
 * 一轮没扫完后的冷却时间：这期间 `stale()` 一律返回 false，别让前端轮询把
 * 「扫描 → 立刻再扫」串成永动机（实测正式环境 1855 个会话、68 个 >6 MB 的日志，
 * 一轮最多读几十个，无缝续扫会把 Host 的 CPU 长期钉在一核上）。
 */
export const SCAN_COOLDOWN_MS = 10 * 60_000
/** 冷却下限：一轮再快也要歇这么久，否则空转的轮次会把冷却压到 0。 */
export const SCAN_COOLDOWN_MIN_MS = 2 * 60_000
/** 首次访问时最多等这么久让第一轮扫描出数（之后都只读缓存 + 后台续扫）。 */
export const DEFAULT_WAIT_MS = 2_500
/** 并发读取的日志数。大日志解压后可能上百 MB，别开太大。 */
export const READ_CONCURRENCY = 2
/** 超过这个物理大小的日志算「大日志」，单独串行处理（一个 46 MB 的 zstd 展开后能吃掉上 GB 内存）。 */
export const BIG_LOG_BYTES = 8 * 1024 * 1024
/** 大日志阶段的并发；给 Host 留出内存余量，别把整机拖进 OOM。 */
export const BIG_LOG_CONCURRENCY = 1
/** 响应里返回的最近压缩记录条数。 */
export const MAX_RECENT = 20
/** 响应里返回的「收益最高会话」条数。 */
export const MAX_TOP = 10
/** 每个会话内部保留的最近记录条数（够撑起 MAX_RECENT 就行，别让缓存无限长）。 */
const PER_SESSION_RECENT = 4
/** 标题截断长度：只用于展示，不追求完整。 */
const TITLE_LIMIT = 120

/**
 * 解析缓存文件路径。
 * @param home - dsh home 覆盖值；缺省读 `$DSH_HOME`，再缺省 `~/.dsh`。
 * @returns 缓存文件的绝对路径。
 */
export function cachePath(home) {
	return join(home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', CACHE_FILE)
}

/** 一个会话的折叠态。字段都必须是可 JSON 往返的原始值。 */
function newSessionState(snapshot) {
	const header = snapshot?.header ?? {}
	return {
		revision: snapshot?.revision,
		consumed: 0,
		attempts: 0,
		compactions: 0,
		tokensSaved: 0,
		tokensPruned: 0,
		prunes: 0,
		summaryTokens: 0,
		failures: 0,
		manual: 0,
		automatic: 0,
		firstTime: 0,
		lastTime: 0,
		lastError: null,
		createdAt: Number.isFinite(header.createdAt) ? header.createdAt : 0,
		title: undefined,
		recent: [],
	}
}

/**
 * 一轮扫描的摘要态。所有字段都可 JSON 往返；写盘后重启能接着报进度。
 *
 * - `total` / `read` / `failed`：持久层枚举到的会话总数、本轮真正读取（或确认无需读）的个数、读失败的个数；
 * - `backlog`：本轮开始时还没被 fold 过的会话数（去重后的真实工作量，不受一轮预算影响）；
 * - `done`：`backlog` 已被消费完，这一轮的枚举结果全部对上了；
 * - `complete`：与 `done` 同义，保留旧字段名给前端/缓存兼容；
 * - `cooldownUntil`：本轮收工后到点之前 `stale()` 一律 false，别让 2 秒轮询串成永动机。
 */
function emptyScan() {
	return {
		startedAt: 0,
		finishedAt: 0,
		total: 0,
		read: 0,
		failed: 0,
		backlog: 0,
		done: false,
		complete: false,
		cooldownUntil: 0,
		lastError: null,
	}
}

/** 空缓存骨架。 */
export function createEmptyCache() {
	return {
		version: CACHE_VERSION,
		generatedAt: 0,
		sessions: {},
		scan: emptyScan(),
	}
}

/**
 * 把读到的缓存文本整理成可用结构：形状不对、版本不符、JSON 坏掉都退回空缓存。
 * 缓存只是加速层，任何情况下都不该因为它让统计接口失败。
 * @param raw - `JSON.parse` 之后的原始值。
 * @returns 可用的缓存对象。
 */
export function normalizeCache(raw) {
	const empty = createEmptyCache()
	if (raw === null || typeof raw !== 'object') return empty
	if (raw.version !== CACHE_VERSION) return empty
	if (raw.sessions === null || typeof raw.sessions !== 'object') return empty
	const cache = empty
	cache.generatedAt = Number.isFinite(raw.generatedAt) ? raw.generatedAt : 0
	for (const [id, value] of Object.entries(raw.sessions)) {
		if (value === null || typeof value !== 'object') continue
		const seed = { header: { createdAt: value.createdAt } }
		const state = newSessionState(seed)
		for (const key of Object.keys(state)) {
			if (key === 'recent' || key === 'title' || key === 'lastError') continue
			if (Number.isFinite(value[key])) state[key] = value[key]
		}
		if (typeof value.revision === 'string' && value.revision !== '') state.revision = value.revision
		if (typeof value.title === 'string' && value.title !== '') state.title = value.title
		if (typeof value.lastError === 'string' && value.lastError !== '') state.lastError = value.lastError
		if (Array.isArray(value.recent)) state.recent = value.recent.filter(isRecord).slice(-PER_SESSION_RECENT)
		cache.sessions[id] = state
	}
	if (raw.scan !== null && typeof raw.scan === 'object') {
		for (const key of Object.keys(cache.scan)) {
			if (key === 'done' || key === 'complete' || key === 'lastError') continue
			if (Number.isFinite(raw.scan[key])) cache.scan[key] = raw.scan[key]
		}
		// 老缓存只有 `complete` 没有 `done`：拿它兜底，别把扫完的库存重扫一遍。
		const done = raw.scan.done === true || raw.scan.complete === true
		cache.scan.done = done
		cache.scan.complete = done
		if (typeof raw.scan.lastError === 'string' && raw.scan.lastError !== '') cache.scan.lastError = raw.scan.lastError
	}
	return cache
}

/** 一条「最近压缩」记录，形状守卫用。 */
function isRecord(value) {
	return value !== null && typeof value === 'object' && typeof value.sessionId === 'string' && Number.isFinite(value.time)
}

/**
 * 把一个会话日志的一段事件折叠进它的折叠态。
 * @param state - 就地更新的折叠态。
 * @param events - 按 seq 升序的事件；早于 `state.consumed` 的会被跳过。
 * @returns 是否有任何字段变化。
 */
export function foldCompactionEvents(state, events) {
	let changed = false
	for (const event of events) {
		const seq = event?.seq
		if (!Number.isSafeInteger(seq) || seq <= state.consumed) continue
		state.consumed = seq
		changed = true
		const data = event.data ?? {}
		switch (event.type) {
			case 'compaction/start': {
				state.attempts += 1
				// `turn === null`：没有打开着的回合，说明是用户 `/compact` 手动触发。
				if (data.turn === null || data.turn === undefined) state.manual += 1
				else state.automatic += 1
				break
			}
			case 'compaction/summary': {
				state.compactions += 1
				const saved = Number(data.shadowedTokenCount)
				if (Number.isFinite(saved) && saved >= 0) state.tokensSaved += saved
				const used = data.usage?.totalTokens
				if (Number.isFinite(used) && used >= 0) state.summaryTokens += used
				const time = Number.isFinite(event.time) ? event.time : 0
				if (time > 0) {
					if (state.firstTime === 0) state.firstTime = time
					state.lastTime = time
					state.recent.push({
						sessionId: '',
						time,
						tokensSaved: Number.isFinite(saved) ? saved : 0,
						provider: typeof data.provider === 'string' ? data.provider : undefined,
						model: typeof data.model === 'string' ? data.model : undefined,
						turn: Number.isFinite(data.turn) ? data.turn : null,
						title: undefined,
					})
					if (state.recent.length > PER_SESSION_RECENT) state.recent = state.recent.slice(-PER_SESSION_RECENT)
				}
				break
			}
			case 'compaction/end': {
				if (data.error !== undefined && data.error !== null) {
					state.failures += 1
					state.lastError = clip(typeof data.error === 'string' ? data.error : JSON.stringify(data.error))
				}
				break
			}
			case 'compaction/prune': {
				state.prunes += 1
				const pruned = Number(data.shadowedTokenCount)
				if (Number.isFinite(pruned) && pruned >= 0) state.tokensPruned += pruned
				break
			}
			case 'session/title': {
				if (typeof data.title === 'string' && data.title !== '') state.title = clip(data.title)
				break
			}
			default:
				break
		}
	}
	return changed
}

function clip(text) {
	return text.length > TITLE_LIMIT ? `${text.slice(0, TITLE_LIMIT - 1)}…` : text
}

/**
 * 汇总跨会话总量。
 * @param cache - 折叠缓存。
 * @returns 汇总数字；`sessionsScanned` 是缓存里已知的会话数。
 */
export function totalsOf(cache) {
	const sessions = Object.values(cache.sessions ?? {})
	const totals = {
		compactions: 0,
		attempts: 0,
		failures: 0,
		manual: 0,
		automatic: 0,
		tokensSaved: 0,
		tokensPruned: 0,
		prunes: 0,
		summaryTokens: 0,
		sessionsAffected: 0,
		sessionsScanned: sessions.length,
		lastAt: 0,
		averageTokensSaved: 0,
	}
	for (const state of sessions) {
		totals.compactions += state.compactions
		totals.attempts += state.attempts
		totals.failures += state.failures
		totals.manual += state.manual
		totals.automatic += state.automatic
		totals.tokensSaved += state.tokensSaved
		totals.tokensPruned += state.tokensPruned
		totals.prunes += state.prunes
		totals.summaryTokens += state.summaryTokens
		if (state.compactions > 0) totals.sessionsAffected += 1
		if (state.lastTime > totals.lastAt) totals.lastAt = state.lastTime
	}
	if (totals.compactions > 0) totals.averageTokensSaved = Math.round(totals.tokensSaved / totals.compactions)
	return totals
}

/**
 * 最近发生的压缩，跨会话按时间倒序。
 * @param cache - 折叠缓存。
 * @returns 最多 `MAX_RECENT` 条记录，每条带上会话 id 与标题。
 */
export function recentOf(cache) {
	const rows = []
	for (const [id, state] of Object.entries(cache.sessions ?? {})) {
		for (const record of state.recent ?? []) {
			rows.push({ ...record, sessionId: id, title: state.title })
		}
	}
	rows.sort((a, b) => b.time - a.time)
	return rows.slice(0, MAX_RECENT)
}

/**
 * 收益最高的会话，用于看「这个插件在哪些长会话上最有用」。
 * @param cache - 折叠缓存。
 * @returns 最多 `MAX_TOP` 行。
 */
export function topOf(cache) {
	const rows = []
	for (const [id, state] of Object.entries(cache.sessions ?? {})) {
		if (state.compactions === 0) continue
		rows.push({
			sessionId: id,
			title: state.title,
			createdAt: state.createdAt,
			compactions: state.compactions,
			tokensSaved: state.tokensSaved,
			lastTime: state.lastTime,
		})
	}
	rows.sort((a, b) => b.tokensSaved - a.tokensSaved)
	return rows.slice(0, MAX_TOP)
}

function describeError(error) {
	if (error === null || error === undefined) return 'unknown error'
	const message = error.message ?? String(error)
	return message.length > 200 ? `${message.slice(0, 199)}…` : message
}

/**
 * 等 `promise` 落地，最多等 `ms` 毫秒。定时器 unref，别在进程退出时拖着不放。
 * @param promise - 被等的 promise（失败也算落地）。
 * @param ms - 最长等待毫秒数。
 * @returns 无返回值。
 */
function waitFor(promise, ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
		promise.then(() => {}, () => {}).then(() => {
			clearTimeout(timer)
			resolve()
		})
	})
}

/**
 * 把执行权交还事件循环一次。
 *
 * 持久层的 `handle.read` 内部是同步解帧（`zstdDecompressSync` 一帧接一帧），一个
 * 46 MB 日志就是几秒的整段阻塞；连续读几个等于把 Host 冻在那里。每个会话之间让
 * 一次，别的接口（包括这张统计面板的 2 秒轮询）才有机会插进来。
 * @returns 已经让出执行权时兑现的 promise。
 */
function yieldLoop() {
	return new Promise((resolve) => {
		setImmediate(resolve)
	})
}

/**
 * 统计收集器：独占一份折叠缓存，串行化重扫，对外只暴露「读快照 / 触发重扫」。
 *
 * @param options - 依赖注入；刻意不直接持 ctx，方便在离线测试里跑。
 * @param options.persistence - 惰性取 `sessionPersistence` 服务，缺服务返回 undefined。
 * @param options.home - dsh home 覆盖值（测试用）。
 * @param options.log - 普通日志。
 * @param options.warn - 告警日志。
 * @param options.now - 时间源（测试用）。
 */
export function createStatsCollector(options) {
	const { persistence, home, log = () => {}, warn = () => {}, now = Date.now } = options ?? {}
	const file = cachePath(home)
	let cache = createEmptyCache()
	let dirty = false
	let loaded = false
	let loading = null
	let running = null

	async function ensureLoaded() {
		if (loaded) return
		if (loading !== null) {
			await loading
			return
		}
		loading = (async () => {
			try {
				const text = await readFile(file, 'utf8')
				cache = normalizeCache(JSON.parse(text))
				log(`step-compact: 统计缓存已载入 ${Object.keys(cache.sessions).length} 个会话（${file}）`)
			} catch (error) {
				// 首次运行没有缓存文件是正常路径；其它失败也只是丢掉加速层。
				if (error?.code !== 'ENOENT') warn(`step-compact: 统计缓存不可用，将从零重扫: ${describeError(error)}`)
			} finally {
				loaded = true
				loading = null
			}
		})()
		await loading
	}

	async function save() {
		if (!dirty) return
		dirty = false
		const payload = JSON.stringify(cache)
		const temporary = `${file}.tmp`
		try {
			await mkdir(dirname(file), { recursive: true })
			await writeFile(temporary, payload, 'utf8')
			await rename(temporary, file)
		} catch (error) {
			warn(`step-compact: 统计缓存写入失败（下次重扫代替）: ${describeError(error)}`)
		}
	}

	/**
	 * 读一个会话的日志并折叠。
	 * @returns 读到的事件是否被接受（`false` = 视为空读，保留旧折叠、不记 revision）。
	 */
	async function foldOne(service, snapshot) {
		const id = snapshot.header?.id
		const previous = cache.sessions[id]
		const cursor = previous === undefined ? 0 : previous.consumed ?? 0
		const events = await readEvents(service, id, cursor)
		let fold = events
		let next = previous === undefined ? newSessionState(snapshot) : { ...previous, recent: previous.recent.slice() }
		let refolded = false
		if (previous !== undefined) {
			const fresh = events.filter((event) => Number.isSafeInteger(event?.seq) && event.seq > cursor)
			const contiguous = fresh.length === 0 ? events.some((event) => event.seq === cursor) : fresh[0].seq === cursor + 1
			if (!contiguous && cursor > 0) {
				// 日志被截断/重写：整份重扫，别把增量拼在旧折叠后面。
				fold = await readEvents(service, id, 0)
				next = newSessionState(snapshot)
				refolded = true
			} else {
				fold = fresh
			}
		}
		// 已经折叠过、现在却读到空日志：这是存储抽风而不是真空。保留旧折叠、也不记
		// revision，让下一次扫描重试，别把真实历史换成 0。只读到游标那一条（没有新
		// 事件）不算空读——那只是日志没长，记下 revision 才是正确做法。
		if (fold.length === 0 && previous !== undefined && (refolded || events.length === 0)) return false
		foldCompactionEvents(next, fold)
		next.createdAt = Number.isFinite(snapshot.header?.createdAt) ? snapshot.header.createdAt : next.createdAt
		next.revision = snapshot.revision ?? next.revision
		cache.sessions[id] = next
		return true
	}

	async function readEvents(service, id, fromSeq) {
		const handle = await service.open(id, 'read')
		try {
			const result = await handle.read(fromSeq)
			return result?.events ?? []
		} finally {
			try {
				await handle.close()
			} catch {
				// 关不上不影响已读到的事件。
			}
		}
	}

	/**
	 * 一轮收工的收尾：算 `done`/`complete`，没扫完就记一条冷却，防止前端 2 秒
	 * 轮询把「扫描 → 立刻再扫」串成永动机。
	 * @param reason - 这一轮怎么收的场（`done` / `budget`，只进日志）。
	 * @param lastError - 本轮最后一条读取错误。
	 * @returns 本轮摘要（已经落到 `cache.scan`）。
	 */
	function finishRound(reason, lastError) {
		const finishedAt = now()
		// `backlog` 是「本轮开始时去重后真正待读」的剩余值：归零才叫扫完。
		// 读失败也算消费过——坏日志会一直坏，不让它把续扫永远卡住。
		const done = cache.scan.backlog <= 0
		const cooldown = reason === 'budget' ? SCAN_COOLDOWN_MS : SCAN_COOLDOWN_MIN_MS
		cache.scan = {
			...cache.scan,
			finishedAt,
			done,
			complete: done,
			cooldownUntil: done ? 0 : finishedAt + cooldown,
			lastError: lastError ?? cache.scan.lastError,
		}
		// `generatedAt` = 「整份库存最后一次对上号的时间」，只有扫完的这一轮才刷新它；
		// 没扫完的续扫节奏交给 `cooldownUntil`（比 SCAN_FRESH_MS 长，冷却期内一律不扫，
		// 冷却到期后立刻续下一段），这样界面不会把半份数据当新鲜数据。
		if (done) cache.generatedAt = finishedAt
		dirty = true
		log(`step-compact: 统计扫描收工(${reason}) total=${cache.scan.total} 本轮读到=${cache.scan.read} 失败=${cache.scan.failed} 剩余=${cache.scan.backlog} 冷却至=${cache.scan.cooldownUntil}`)
		return cache.scan
	}

	/**
	 * 扫一轮。没变过的日志按 revision 跳过；超出时间预算就提前收工并留冷却。
	 * @returns 本轮摘要（也写进 `cache.scan`）。
	 */
	async function scanOnce() {
		const started = now()
		const service = persistence?.()
		if (service === undefined || typeof service.list !== 'function' || typeof service.open !== 'function') {
			const message = '会话持久层服务不可用，无法统计历史收益'
			cache.scan = { ...emptyScan(), startedAt: started, finishedAt: now(), lastError: message }
			warn(`step-compact: ${message}`)
			return cache.scan
		}
		let snapshots
		try {
			snapshots = await service.list()
		} catch (error) {
			const message = `枚举持久化会话失败: ${describeError(error)}`
			cache.scan = { ...emptyScan(), startedAt: started, finishedAt: now(), lastError: message }
			warn(`step-compact: ${message}`)
			return cache.scan
		}
		const seen = []
		const alive = new Set()
		for (const snapshot of snapshots ?? []) {
			const id = snapshot?.header?.id
			if (typeof id !== 'string' || id === '') continue
			alive.add(id)
			seen.push(snapshot)
		}
		// 已经不在存储里的会话（删掉 / 被清理）从缓存里摘掉，否则总量只增不减。
		for (const id of Object.keys(cache.sessions)) {
			if (alive.has(id)) continue
			delete cache.sessions[id]
			dirty = true
		}
		// 新会话优先读：正在跑的会话最新，读它最能反映「刚刚省了多少」。
		seen.sort((a, b) => (b.header?.createdAt ?? 0) - (a.header?.createdAt ?? 0))

		const pending = []
		for (const snapshot of seen) {
			const id = snapshot.header.id
			const previous = cache.sessions[id]
			if (previous !== undefined && typeof snapshot.revision === 'string' && previous.revision === snapshot.revision) continue
			pending.push(snapshot)
		}

		// 本轮的工作量以「去重后真正待读」为准，不是永久库存：`backlog` 归零才叫扫完。
		cache.scan = {
			...emptyScan(),
			startedAt: started,
			total: seen.length,
			backlog: pending.length,
		}

		// 大日志单独串行排在后面：一个 46 MB 的 zstd 解压后能吃掉上 GB 内存，混在
		// 并发池里会把小日志一起拖慢、还会让单轮内存峰值翻倍。
		const small = []
		const big = []
		for (const snapshot of pending) {
			const size = Number.isFinite(snapshot.sizeBytes) ? snapshot.sizeBytes : 0
			if (size > BIG_LOG_BYTES) big.push(snapshot)
			else small.push(snapshot)
		}

		let read = 0
		let failed = 0
		let lastError = null
		const deadline = started + SCAN_MAX_MS
		const drain = async (queue, concurrency) => {
			let index = 0
			const worker = async () => {
				for (;;) {
					if (now() > deadline) return
					const position = index++
					if (position >= queue.length) return
					const snapshot = queue[position]
					try {
						const accepted = await foldOne(service, snapshot)
						if (accepted) {
							read += 1
							dirty = true
						}
					} catch (error) {
						// 单个日志读失败只记一笔：坏日志不该让整份统计失败。
						failed += 1
						lastError = `${snapshot.header.id}: ${describeError(error)}`
					}
					cache.scan.read = read
					cache.scan.failed = failed
					cache.scan.backlog -= 1
					cache.scan.lastError = lastError ?? cache.scan.lastError
					// 交还事件循环：解压是同步的，连续读几个大日志会把 2 秒一次的
					// 统计轮询和别的接口一起卡住。
					await yieldLoop()
				}
			}
			await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
		}
		await drain(small, READ_CONCURRENCY)
		if (cache.scan.backlog > 0 && now() <= deadline) await drain(big, BIG_LOG_CONCURRENCY)

		return finishRound(cache.scan.backlog > 0 ? 'budget' : 'done', lastError)
	}

	/** 单飞：正在扫就不重复起一轮。 */
	function ensureScan() {
		if (running !== null) return running
		running = (async () => {
			try {
				await ensureLoaded()
				await scanOnce()
				await save()
			} catch (error) {
				warn(`step-compact: 统计扫描失败: ${describeError(error)}`)
			} finally {
				running = null
			}
		})()
		return running
	}

	/**
	 * 缓存是否需要重扫。
	 *
	 * 判据是**时间**，不是「上一轮有没有扫完」：`complete` 只在整份库存被消费完时
	 * 才为 true，1855 个会话、几十个大日志的机器上一轮永远扫不完；拿 `complete`
	 * 当判据等于每次都 stale，前端 2 秒轮询就会变成永动机（实测把 Host 钉在 ~3 核）。
	 *
	 * 所以没扫完时按 `cooldownUntil` 冷却（一轮收工后至少歇
	 * `SCAN_COOLDOWN_MIN_MS`，预算用尽则歇 `SCAN_COOLDOWN_MS`），扫完了才按
	 * `SCAN_FRESH_MS` 正常过期。
	 */
	function stale() {
		if (running !== null) return false
		const at = now()
		if (cache.scan.cooldownUntil > at) return false
		if (cache.generatedAt === 0) return true
		return at - cache.generatedAt > SCAN_FRESH_MS
	}

	/**
	 * 出快照。
	 *
	 * 首次访问（缓存是空的）会**等一小段时间**让扫描跑出第一批数据，而不是立刻回
	 * 一张全是 0 的表；等不到就先回现有进度（`scan.running=true`），扫描继续在后台
	 * 跑完，前端下一次轮询就能拿到。这样既有真实数字，又不会把请求拖成几分钟。
	 *
	 * @param requestRefresh - 调用方是否要求刷新。
	 * @param options - `waitMs` 覆盖等待预算（测试用）。
	 * @returns 响应体（可 JSON 序列化）。
	 */
	async function snapshot(requestRefresh, options) {
		await ensureLoaded()
		if (requestRefresh === true || stale()) {
			const scan = ensureScan()
			const waitMs = Number.isFinite(options?.waitMs) ? options.waitMs : DEFAULT_WAIT_MS
			if (waitMs > 0) await waitFor(scan, waitMs)
		}
		const totals = totalsOf(cache)
		// 「扫到的会话数」按持久层枚举到的总数算，而不是按缓存里有折叠态的会话数算：
		// 一个屡读屡失败的坏日志同样是「扫过」了，用户该看到它而不是被悄悄漏掉。
		if (cache.scan.total > 0) totals.sessionsScanned = cache.scan.total
		return {
			ok: true,
			version: CACHE_VERSION,
			generatedAt: cache.generatedAt,
			scan: {
				...cache.scan,
				running: running !== null,
				// 「新鲜」= 整份库存都已经对上号，且没过期。不能直接回 `!stale()`：
				// 冷却期内 stale() 也会是 false，那会在扫了一半时谎报数据完整。
				fresh: cache.scan.complete === true && !stale(),
			},
			totals,
			recent: recentOf(cache),
			top: topOf(cache),
			cacheFile: file,
		}
	}

	/**
	 * `GET /api/step-compact/stats` 的处理函数。
	 * 这条路由挂在 `connection.fetch` 上，/api 载体已经做了 Host/Origin 与浏览器
	 * 认证（非 owner peer 直接 403），所以这里不再自己写信任栅栏。
	 * @param request - 标准 Request。
	 * @returns 标准 Response。
	 */
	async function handle(request) {
		let refresh = false
		try {
			const url = new URL(request.url, 'http://localhost')
			const value = url.searchParams.get('refresh')
			refresh = value === '1' || value === 'true' || value === ''
		} catch {
			refresh = false
		}
		try {
			const body = await snapshot(refresh)
			return Response.json(body, { headers: { 'cache-control': 'no-store' } })
		} catch (error) {
			warn(`step-compact: 统计接口失败: ${describeError(error)}`)
			return Response.json({ ok: false, error: 'internal', message: describeError(error) }, { status: 500, headers: { 'cache-control': 'no-store' } })
		}
	}

	/** 关停：等当前扫描落地并落盘，别把半份折叠留在内存里。 */
	async function dispose() {
		if (running !== null) {
			try {
				await running
			} catch {
				// ensureScan 内部已经吃过异常。
			}
		}
		await save()
	}

	return { handle, snapshot, ensureScan, dispose, cachePath: file }
}