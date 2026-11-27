// 统计聚合回归：假持久层 + 临时目录，不起 DSH 进程。
//   node test/stats.mjs
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	cachePath,
	createStatsCollector,
	foldCompactionEvents,
	normalizeCache,
	totalsOf,
	topOf,
	recentOf,
} from '../lib/stats.js'

let failures = 0
const check = (name, ok, detail = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
	if (!ok) failures += 1
}

const homes = []
const freshHome = async () => {
	const dir = await mkdtemp(join(tmpdir(), 'step-compact-stats-'))
	homes.push(dir)
	return dir
}
const now = 1_700_000_000_000

// ── 1. 事件折叠 ─────────────────────────────────────────────────────────────
{
	const state = {
		revision: undefined,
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
		createdAt: 0,
		title: undefined,
		recent: [],
	}
	const events = [
		{ type: 'session/title', seq: 1, time: now, data: { title: '重构设置页', messageSeqs: [], source: 'user' } },
		{ type: 'compaction/start', seq: 2, time: now, data: { compactionId: 'c1', turn: 3 } },
		{ type: 'compaction/summary', seq: 3, time: now + 1000, data: { compactionId: 'c1', shadowedTokenCount: 11413, provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 48267 } } },
		{ type: 'compaction/end', seq: 4, time: now + 1000, data: { compactionId: 'c1', turn: 3 } },
		{ type: 'compaction/start', seq: 5, time: now + 2000, data: { compactionId: 'c2', turn: null } },
		{ type: 'compaction/summary', seq: 6, time: now + 3000, data: { compactionId: 'c2', shadowedTokenCount: 500, provider: 'p', model: 'm' } },
		{ type: 'compaction/end', seq: 7, time: now + 3000, data: { compactionId: 'c2', turn: null, error: 'needle' } },
		{ type: 'compaction/prune', seq: 8, time: now + 4000, data: { shadowedRange: { start: 9, end: 20 }, shadowedSeqs: [], shadowedTokenCount: 700 } },
	]
	check('折叠返回变化', foldCompactionEvents(state, events) === true)
	check('压缩次数', state.compactions === 2, String(state.compactions))
	check('省下的 token 累加', state.tokensSaved === 11913, String(state.tokensSaved))
	check('摘要自身消耗 token 累加', state.summaryTokens === 48267, String(state.summaryTokens))
	check('手动/自动按 turn 区分', state.manual === 1 && state.automatic === 1, `${state.manual}/${state.automatic}`)
	check('失败计数', state.failures === 1 && state.lastError === 'needle', JSON.stringify(state.lastError))
	check('prune 计数与 token', state.prunes === 1 && state.tokensPruned === 700)
	check('游标推进到最后一条', state.consumed === 8, String(state.consumed))
	check('标题被折叠进来', state.title === '重构设置页', String(state.title))
	check('时间区间', state.firstTime === now + 1000 && state.lastTime === now + 3000, `${state.firstTime}/${state.lastTime}`)
	// 幂等：同一批事件再喂一次不应该重复计数
	check('重复折叠不重复计数', foldCompactionEvents(state, events) === false && state.compactions === 2)
}

// ── 2. 缓存归一化（坏文件一律退回空缓存，不许抛） ─────────────────────────────
{
	check('null → 空缓存', normalizeCache(null).version === 1)
	check('版本不符 → 空缓存', Object.keys(normalizeCache({ version: 99, sessions: { a: {} } }).sessions).length === 0)
	const restored = normalizeCache({
		version: 1,
		generatedAt: 123,
		sessions: { s1: { revision: 'r1', consumed: 4, compactions: 2, tokensSaved: 900, title: 't', recent: [{ sessionId: 's1', time: 5, tokensSaved: 100 }] } },
		scan: { total: 3, read: 3, failed: 0, done: true, complete: true, backlog: 0, cooldownUntil: 0 },
	})
	check('正常缓存往返', restored.sessions.s1.tokensSaved === 900 && restored.scan.complete === true && restored.generatedAt === 123)
	check('缓存里非法 recent 被丢掉', normalizeCache({ version: 1, sessions: { s1: { recent: [{ nope: 1 }] } } }).sessions.s1.recent.length === 0)
}

// ── 3. 汇总 ─────────────────────────────────────────────────────────────────
{
	const cache = {
		sessions: {
			a: { compactions: 3, tokensSaved: 900, attempts: 3, failures: 0, manual: 1, automatic: 2, tokensPruned: 0, prunes: 0, summaryTokens: 10, lastTime: 200, createdAt: 1, title: 'A', recent: [{ sessionId: 'a', time: 200, tokensSaved: 100 }] },
			b: { compactions: 1, tokensSaved: 100, attempts: 2, failures: 1, manual: 0, automatic: 1, tokensPruned: 5, prunes: 1, summaryTokens: 5, lastTime: 900, createdAt: 2, title: 'B', recent: [{ sessionId: 'b', time: 900, tokensSaved: 100 }] },
			c: { compactions: 0, tokensSaved: 0, attempts: 0, failures: 0, manual: 0, automatic: 0, tokensPruned: 0, prunes: 0, summaryTokens: 0, lastTime: 0, createdAt: 3, title: 'C', recent: [] },
		},
	}
	const totals = totalsOf(cache)
	check('总量：压缩次数', totals.compactions === 4, String(totals.compactions))
	check('总量：省下 token', totals.tokensSaved === 1000, String(totals.tokensSaved))
	check('总量：受影响的会话数（0 次的会话不计）', totals.sessionsAffected === 2, String(totals.sessionsAffected))
	check('总量：扫描到的会话数', totals.sessionsScanned === 3, String(totals.sessionsScanned))
	check('总量：平均每次省下', totals.averageTokensSaved === 250, String(totals.averageTokensSaved))
	check('总量：最近时间取最大', totals.lastAt === 900, String(totals.lastAt))
	check('最近记录按时间倒序', recentOf(cache)[0].sessionId === 'b' && recentOf(cache)[0].title === 'B')
	check('收益排行按省下 token 倒序', topOf(cache)[0].sessionId === 'a' && topOf(cache).length === 2)
}

// ── 4. 收集器：真实读写缓存文件 ───────────────────────────────────────────────
function makePersistence() {
	const logs = new Map()
	const reads = { count: 0, ids: [] }
	const service = {
		list: async () => [...logs.entries()].map(([id, log]) => ({ header: { version: 4, id, createdAt: log.createdAt ?? 1 }, revision: log.revision })),
		open: async (id) => {
			const log = logs.get(id)
			if (log === undefined) throw new Error(`no such session: ${id}`)
			reads.count += 1
			reads.ids.push(id)
			if (log.error !== undefined) throw log.error
			return {
				read: async (fromSeq = 0) => ({ eventState: 'persisted', events: log.events.filter((event) => event.seq >= fromSeq) }),
				close: async () => {},
			}
		},
	}
	return { service, logs, reads }
}

const summary = (seq, tokens, time) => ({ type: 'compaction/summary', seq, time, data: { compactionId: `c${seq}`, shadowedTokenCount: tokens, provider: 'p', model: 'm' } })

{
	const { service, logs, reads } = makePersistence()
	const home = await freshHome()
	logs.set('s1', { revision: 'r1', createdAt: 10, events: [summary(1, 1000, now), summary(2, 2000, now + 1)] })
	logs.set('s2', { revision: 'r1', createdAt: 20, events: [{ type: 'compaction/start', seq: 1, time: now, data: { compactionId: 'c', turn: 1 } }] })
	const collector = createStatsCollector({ persistence: () => service, home, now: () => now })
	const first = await collector.snapshot(false)
	check('首轮扫描：总量正确', first.totals.tokensSaved === 3000 && first.totals.compactions === 2, JSON.stringify(first.totals))
	check('首轮扫描：尝试次数来自 start', first.totals.attempts === 1 && first.totals.automatic === 1)
	check('首轮扫描：扫到的会话数', first.totals.sessionsScanned === 2 && first.scan.total === 2)
	check('首轮扫描：接口 ok', first.ok === true && first.version === 1)

	// revision 没变 → 不许再读日志
	const before = reads.count
	const second = await collector.snapshot(true)
	check('revision 未变时不重复读日志', reads.count === before, `reads=${reads.count - before}`)
	check('revision 未变时数据不变', second.totals.tokensSaved === 3000)

	// revision 变了 → 只读增量，且累加不重算
	logs.get('s1').revision = 'r2'
	logs.get('s1').events.push(summary(3, 500, now + 2))
	await collector.snapshot(true)
	const third = await collector.snapshot(false)
	check('revision 变化触发增量读', third.totals.tokensSaved === 3500, String(third.totals.tokensSaved))
	check('增量折叠不重复旧事件', third.totals.compactions === 3, String(third.totals.compactions))

	// 缓存落盘并可被新实例复用
	const saved = JSON.parse(await readFile(cachePath(home), 'utf8'))
	check('缓存写入临时目录', saved.version === 1 && saved.sessions.s1.tokensSaved === 3500, cachePath(home))
	const revived = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => now })
	const afterRestart = await revived.snapshot(false)
	const restartReads = reads.count
	check('重启后直接读缓存', afterRestart.totals.tokensSaved === 3500, String(afterRestart.totals.tokensSaved))
	check('重启后未过期不重扫', reads.count === restartReads && restartReads > 0)
	await collector.dispose()
	await revived.dispose()
}

{
	// 日志被截断重写（不连续）→ 整份重扫，不能把新数据拼在旧折叠后面
	const { service, logs } = makePersistence()
	logs.set('s1', { revision: 'r1', createdAt: 1, events: [summary(1, 1000, now), summary(2, 1000, now + 1)] })
	const collector = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => now })
	await collector.snapshot(true)
	logs.set('s1', { revision: 'r2', createdAt: 1, events: [summary(10, 42, now + 2)] })
	const after = await collector.snapshot(true)
	check('不连续日志整份重扫', after.totals.tokensSaved === 42 && after.totals.compactions === 1, JSON.stringify(after.totals))
	await collector.dispose()
}

{
	// 单个日志读失败只记一笔，别的会话照旧
	const { service, logs } = makePersistence()
	logs.set('good', { revision: 'r1', createdAt: 2, events: [summary(1, 777, now)] })
	logs.set('bad', { revision: 'r1', createdAt: 1, error: new Error('zstd: Unknown frame descriptor') })
	const collector = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => now, warn: () => {} })
	const body = await collector.snapshot(true)
	check('坏日志不拖垮整份统计', body.totals.tokensSaved === 777, String(body.totals.tokensSaved))
	check('坏日志计入失败数', body.scan.failed === 1 && body.totals.sessionsScanned === 2, JSON.stringify(body.scan))
	check('坏日志被记进 scan.lastError', String(body.scan.lastError).includes('zstd'), String(body.scan.lastError))
	await collector.dispose()
}

{
	// 已折叠过的会话读到空日志 → 保留旧折叠，也不记 revision（下次还会重试）
	const { service, logs } = makePersistence()
	logs.set('s1', { revision: 'r1', createdAt: 1, events: [summary(1, 900, now)] })
	const collector = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => now })
	await collector.snapshot(true)
	logs.set('s1', { revision: 'r2', createdAt: 1, events: [] })
	const body = await collector.snapshot(true)
	check('空读不清零已有折叠', body.totals.tokensSaved === 900, String(body.totals.tokensSaved))
	const third = await collector.snapshot(true)
	check('空读不记 revision，仍会重试', third.totals.tokensSaved === 900)
	await collector.dispose()
}

{
	// 已删除的会话从缓存里摘掉
	const { service, logs } = makePersistence()
	logs.set('gone', { revision: 'r1', createdAt: 1, events: [summary(1, 500, now)] })
	const collector = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => now })
	await collector.snapshot(true)
	logs.delete('gone')
	const body = await collector.snapshot(true)
	check('已删除会话从总量里移除', body.totals.tokensSaved === 0 && body.totals.sessionsScanned === 0, JSON.stringify(body.totals))
	await collector.dispose()
}

{
	// 缺持久层服务：给一条明确的失败说明，而不是 500
	const collector = createStatsCollector({ persistence: () => undefined, home: await freshHome(), now: () => now, warn: () => {} })
	const body = await collector.snapshot(true)
	check('缺持久层服务时接口仍返回', body.ok === true && body.scan.lastError.includes('持久层'), String(body.scan.lastError))
	await collector.dispose()
}

{
	// 续扫节奏：一轮没收完要进冷却，前端 2 秒轮询不许把它串成永动机。
	// 这是 0.6.1 修的缺陷：旧判据是 `complete`，而库存大时一轮根本扫不完、
	// `complete` 永远是 false，于是每次 stale() 都为真、每轮都重扫，
	// 实测把 Host CPU 钉在 ~3 核。
	let clock = now
	// 每次 open 都把时钟推过一轮预算（SCAN_MAX_MS=45s），保证一轮必定被预算打断。
	const BUDGET_OVERRUN_MS = 120_000
	const logs = new Map()
	const reads = { count: 0 }
	for (let i = 0; i < 6; i += 1) logs.set(`s${i}`, { revision: 'r1', createdAt: i, events: [summary(1, 100, now)] })
	const service = {
		list: async () => [...logs.entries()].map(([id, log]) => ({ header: { version: 4, id, createdAt: log.createdAt }, revision: log.revision })),
		open: async (id) => {
			reads.count += 1
			clock += BUDGET_OVERRUN_MS
			return { read: async () => ({ events: logs.get(id).events }), close: async () => {} }
		},
	}
	const collector = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => clock, waitMs: 0 })
	const first = await collector.snapshot(false)
	check('预算打断时 backlog 反映剩余待读量', first.scan.total === 6 && first.scan.backlog > 0 && first.scan.backlog < 6, JSON.stringify(first.scan))
	check('没收完就不谎报 complete/done', first.scan.complete === false && first.scan.done === false)
	check('没收完进冷却期', first.scan.cooldownUntil > clock, `+${first.scan.cooldownUntil - clock}ms`)
	check('没收完 fresh 必须是 false', first.scan.fresh === false)

	// 冷却期内连续轮询：一次日志都不许再读
	const before = reads.count
	for (let i = 0; i < 5; i += 1) {
		clock += 2000
		if (clock >= first.scan.cooldownUntil) break
		await collector.snapshot(false, { waitMs: 0 })
	}
	check('冷却期内轮询不重扫', reads.count === before, `reads=${reads.count - before}`)

	// 冷却到期后重新起一轮（仍然预算打断，于是再次进冷却，不会瞬间连扫）
	clock = first.scan.cooldownUntil + 1
	await collector.snapshot(false)
	check('冷却到期后重扫一次', reads.count > before, `reads=${reads.count - before}`)

	await collector.dispose()
}

// ── 5. 路由处理函数 ─────────────────────────────────────────────────────────
{
	const { service, logs } = makePersistence()
	logs.set('s1', { revision: 'r1', createdAt: 1, events: [summary(1, 1234, now)] })
	const collector = createStatsCollector({ persistence: () => service, home: await freshHome(), now: () => now })
	const response = await collector.handle(new Request('http://localhost/api/step-compact/stats'))
	const body = await response.json()
	check('路由返回 JSON', response.status === 200 && body.ok === true, String(response.status))
	check('路由带上省下 token', body.totals.tokensSaved === 1234, String(body.totals.tokensSaved))
	check('路由禁止缓存', response.headers.get('cache-control') === 'no-store')
	check('?refresh=1 也被接受', (await collector.handle(new Request('http://localhost/api/step-compact/stats?refresh=1'))).status === 200)
	check('请求体不是合法 URL 也不炸', (await collector.handle({ url: 'not a url' })).status === 200)
	await collector.dispose()
}

{
	// 缓存文件是坏 JSON：当不存在处理，重新扫
	const { service, logs } = makePersistence()
	const home = await freshHome()
	logs.set('s1', { revision: 'r1', createdAt: 1, events: [summary(1, 60, now)] })
	const target = cachePath(home)
	await mkdir(join(home, 'storages'), { recursive: true })
	await writeFile(target, '{ this is not json', 'utf8')
	const collector = createStatsCollector({ persistence: () => service, home, now: () => now, warn: () => {} })
	const body = await collector.snapshot(false)
	check('坏缓存文件退回重扫', body.totals.tokensSaved === 60, String(body.totals.tokensSaved))
	await collector.dispose()
}

for (const dir of homes) await rm(dir, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)