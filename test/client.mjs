/**
 * 浏览器半侧（`client.js`）的单元测试。
 *
 * 目标不是「画得像不像」，而是这四条硬约束：
 *  1. 座位注册契约：`settings.plugins.tab` + `{ id, order, label }`，label 是函数；
 *  2. 参数表单只碰 9 个 volatile 键，写入走 `mutate(ops, revision)`，空值发 `unset`；
 *  3. 统计面板只读 `/api/step-compact/stats`，状态机（loading / ready / failed /
 *     scan.running 轮询）都有可视反馈，不因为接口挂了就白屏；
 *  4. 宿主要是没有 `slots` / `configForms`，apply 不抛异常、也不注册。
 *
 * `react` / `react-dom` 在容器里根本不存在，所以用 `./mini-react.mjs` 顶替。
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createHarness } from './mini-react.mjs'
import { dshHome } from './env.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const clientPath = join(root, 'client.js')

/** 统计接口回报的缓存路径：跟随本机的 DSH_HOME，而不是写死某个用户的 /dsh-home。 */
const CACHE_FILE = join(dshHome, 'storages', 'step-compact-stats.json')

let checks = 0
let failed = 0

function ok(condition, label, detail) {
	checks += 1
	if (condition) return
	failed += 1
	console.error(`✗ ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

function equal(actual, expected, label) {
	ok(Object.is(actual, expected), label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

/**
 * 把挂起的微任务全跑完。
 * `fetch().then(json).then(setState)` 是三跳，加上 Hook 触发的重渲染，固定跳数不够稳，
 * 所以循环若干轮微任务队列 —— 垫片里的 Promise 全是已解决的，提前退出很快。
 */
async function settle() {
	for (let round = 0; round < 12; round += 1) await Promise.resolve()
}

/** 稳定后的界面树：挂载 + 反复「跑完微任务、重渲染」，直到 fetch 链与状态都落地。 */
async function quiet(instance) {
	let tree = harness.mount(instance)
	for (let round = 0; round < 8; round += 1) {
		await settle()
		tree = harness.flush()
	}
	return tree
}

/** 交互之后同样要等微任务与重渲染落地。 */
async function repaint() {
	let tree = harness.flush()
	for (let round = 0; round < 8; round += 1) {
		await settle()
		tree = harness.flush()
	}
	return tree
}

function includes(haystack, needle, label) {
	ok(typeof haystack === 'string' && haystack.includes(needle), label, `未找到 ${JSON.stringify(needle)}，实际 ${JSON.stringify(haystack)?.slice(0, 400)}`)
}

// ---------------------------------------------------------------------------
// 装载：把 `window.__ModuleLoader__.load` 拦下来，拿到 factory 的导出面
// ---------------------------------------------------------------------------

const harness = createHarness()
const loaded = new Map()

globalThis.document = harness.document
globalThis.setTimeout = harness.setTimeout
globalThis.clearTimeout = harness.clearTimeout

const fetchCalls = []
let fetchResponder = () => ({ ok: true, status: 200, body: { ok: true } })

globalThis.fetch = async (url, options) => {
	fetchCalls.push({ url, options })
	const reply = fetchResponder(url)
	return {
		ok: reply.ok,
		status: reply.status,
		json: async () => reply.body,
	}
}

globalThis.window = {
	__ModuleLoader__: {
		load({ id, factory }) {
			loaded.set(id, factory)
		},
	},
}

const source = readFileSync(clientPath, 'utf8')
// 客户端模块是被外壳 eval 的，这里同样按脚本执行（它自带 window 前缀，不需要 import）。
new Function(source)()

equal(loaded.size, 1, 'client.js 只注册一个模块 id')
const moduleId = [...loaded.keys()][0]
equal(moduleId, 'dsh-step-compact', '模块 id = 包名')

const mod = loaded.get(moduleId)((specifier) => {
	if (specifier === 'react') return harness.react
	if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
	throw new Error(`测试垫片没有提供 ${specifier}`)
})

equal(mod.name, 'dsh-step-compact-client', '导出 name')
equal(JSON.stringify(mod.inject), JSON.stringify(['slots']), '只硬依赖 slots，configForms 走可选探针')
equal(typeof mod.apply, 'function', '导出 apply')
equal(mod.TAB_SLOT, 'settings.plugins.tab', '座位键 = settings.plugins.tab')
equal(mod.TAB_ID, 'step-compact', '座位 id')
equal(mod.TAB_ORDER, 20, '座位 order 落在内置「全部」10 与商城 60 之间')
equal(mod.CONFIG_NAMESPACE, 'step-compact', '配置命名空间 = patch id')
equal(mod.STATS_PATH, '/api/step-compact/stats', '统计接口路径')

// ---------------------------------------------------------------------------
// 1. 纯函数：draft → 写入意图
// ---------------------------------------------------------------------------

{
	const edits = mod.toEdits({
		compactAtTokens: '120000',
		minIntervalMs: '2.5',
		retainTokens: '',
		skipInboundSteps: true,
		logLevel: 'warn',
		tooEarlyPattern: '  ',
	})
	const byField = new Map(edits.map((edit) => [edit.field, edit.value]))
	equal(byField.get('compactAtTokens'), 120000, '数字字段按 schema 原始单位写入')
	equal(byField.get('minIntervalMs'), 150000, '带 scale 的字段先把人读值乘回毫秒')
	equal(byField.get('retainTokens'), undefined, '空字符串 → undefined（触发 unset，回落默认值）')
	equal(byField.get('skipInboundSteps'), true, '布尔字段写入布尔值')
	equal(byField.get('logLevel'), 'warn', '下拉字段原样写入')
	equal(byField.get('tooEarlyPattern'), undefined, '纯空白等价于清空')
	ok(!byField.has('hookPreStep'), '非 volatile 字段永远不进写入意图')

	// 「换供应商先压一次」两个字段（compactOnModelSwitch / switchRetainTokens）
	const switchEdits = mod.toEdits({ compactOnModelSwitch: false, switchRetainTokens: '8000' })
	const switchByField = new Map(switchEdits.map((edit) => [edit.field, edit.value]))
	equal(switchByField.get('compactOnModelSwitch'), false, '布尔开关能关掉切换压缩')
	equal(switchByField.get('switchRetainTokens'), 8000, '切换保留尾巴按 token 写入')

	let threw = false
	try {
		mod.toEdits({ compactAtTokens: 'abc' })
	} catch {
		threw = true
	}
	ok(threw, '数字字段写非数字时抛错（不静默发一个 NaN 给宿主）')

	equal(JSON.stringify(mod.toEdits({})), '[]', '没有改动 → 空 ops')
}

// ---------------------------------------------------------------------------
// 2. 纯函数：人读格式
// ---------------------------------------------------------------------------

{
	equal(mod.grouped(1234567), '1,234,567', 'grouped 用逗号分组')
	equal(mod.grouped(undefined), '—', 'grouped 缺值给破折号')
	equal(mod.grouped(0), '0', 'grouped 的 0 不是缺值')
	equal(mod.formatTokens(99999), '99,999', '小数字不加量级提示')
	equal(mod.formatTokens(150000), '150,000（15.0 万）', '十万级加「万」')
	equal(mod.formatTokens(2500000), '2,500,000（2.50 M）', '百万级加 M')
	includes(mod.formatTime(0), '—', '时间戳 0 视为缺失')
	includes(mod.formatTime(Date.now()), new Date().getFullYear(), '时间戳按本地时间展示')
}

// ---------------------------------------------------------------------------
// 3. 控制器：configForms 的三件套收敛
// ---------------------------------------------------------------------------

{
	const empty = mod.wrapController(undefined)
	equal(empty.getSnapshot().status, 'unavailable', '没有控制器时快照停在 unavailable')
	equal(empty.getSnapshot(), empty.getSnapshot(), '空快照是同引用（useSyncExternalStore 不会死循环）')
	let rejected = false
	try {
		await empty.save([{ field: 'retainTokens', value: 1 }])
	} catch {
		rejected = true
	}
	ok(rejected, '没有写入面时 save 抛错而不是静默成功')

	const calls = []
	const listeners = []
	const form = {
		getSnapshot: () => ({ status: 'ready', value: { retainTokens: 40000 }, revision: 7, writable: true }),
		subscribe: (listener) => {
			listeners.push(listener)
			return () => {}
		},
		mutate: async (ops, revision) => {
			calls.push({ ops, revision })
			return true
		},
	}
	const controller = mod.wrapController(form)
	equal(controller.getSnapshot().revision, 7, '快照透传')
	controller.subscribe(() => {})
	equal(listeners.length, 1, 'subscribe 透传')
	await controller.save([{ field: 'retainTokens', value: 20000 }, { field: 'logLevel', value: undefined }])
	equal(calls.length, 1, 'mutate 只调一次（批量提交）')
	equal(calls[0].revision, 7, 'mutate 带上快照里的 revision（乐观并发控制）')
	equal(JSON.stringify(calls[0].ops), JSON.stringify([
		{ op: 'set', path: ['retainTokens'], value: 20000 },
		{ op: 'unset', path: ['logLevel'] },
	]), 'ops 形状：set / unset + 单段 path')

	const rejecting = mod.wrapController({
		getSnapshot: () => ({ status: 'ready', value: {}, revision: 1, writable: true }),
		subscribe: () => () => {},
		mutate: async () => false,
	})
	let conflict = ''
	try {
		await rejecting.save([{ field: 'retainTokens', value: 1 }])
	} catch (error) {
		conflict = String(error?.message ?? error)
	}
	includes(conflict, '拒绝', 'mutate 返回 false → 抛成用户能看懂的冲突提示')
}

// ---------------------------------------------------------------------------
// 4. 命名空间解析：patch id 为主，带前缀的兜底
// ---------------------------------------------------------------------------

{
	const wrap = (namespaces) => ({
		describe: () => ({ getSnapshot: () => ({ view: { namespaces } }) }),
		get: () => undefined,
	})
	equal(mod.servedNamespace(wrap([{ ns: 'step-compact' }])), 'step-compact', '命中裸 patch id')
	equal(mod.servedNamespace(wrap([{ ns: 'include:step-compact' }])), 'include:step-compact', '带 include 前缀也能对上')
	equal(mod.servedNamespace(wrap([{ ns: 'other' }])), 'step-compact', '镜像里没有本行 → 退回裸命名空间再试一次')
	equal(mod.servedNamespace({ describe: () => { throw new Error('还没到') } }), 'step-compact', 'describe 抛错也不炸')
	equal(mod.servedNamespace(undefined), 'step-compact', '服务缺失时的兜底')
}

// ---------------------------------------------------------------------------
// 5. 座位注册 + 整页渲染
// ---------------------------------------------------------------------------

/** 造一个像模像样的 configForms 替身。 */
function fakeConfigForms({ snapshot, mutate } = {}) {
	const state = {
		status: 'ready',
		value: {
			compactAtTokens: 100000, retainTokens: 40000, minIntervalMs: 60000,
			trigger: 'context-overflow', skipInboundSteps: false, logLevel: 'info',
			tooEarlyPattern: 'not smaller than the shadowed',
			compactOnModelSwitch: true, switchRetainTokens: 8000,
			hookPreStep: true, hookTurnStopping: true,
		},
		base: {},
		user: {},
		revision: 3,
		writable: true,
		mode: 'memory',
		...(snapshot ?? {}),
	}
	const listeners = new Set()
	const registrations = []
	return {
		state,
		registrations,
		get(ns) {
			registrations.push(ns)
			return {
				getSnapshot: () => state,
				subscribe: (listener) => {
					listeners.add(listener)
					return () => listeners.delete(listener)
				},
				mutate: mutate ?? (async () => true),
			}
		},
		describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'step-compact' }] } }) }),
	}
}

/** 造一个假 ctx：`slots.register` 记下注册参数。 */
function fakeCtx({ slots = true, services = {} } = {}) {
	const registered = []
	const injected = []
	const ctx = {
		registered,
		injected,
		get(name) {
			if (name === 'slots') return slots ? ctx.slots : undefined
			return services[name]
		},
		inject(names, callback) {
			injected.push(names)
			const missing = names.filter((name) => (name === 'slots' ? !slots : services[name] === undefined))
			if (missing.length > 0) return { dispose: async () => {}, missing }
			callback(ctx)
			return { dispose: async () => {}, missing: [] }
		},
	}
	ctx.slots = slots ? {
		register(options, component) {
			registered.push({ options, component })
			return () => {}
		},
		inject(key, callback) {
			ctx.injected.push([key])
			callback()
			return () => {}
		},
	} : undefined
	return ctx
}

const statsBody = {
	ok: true,
	version: 1,
	generatedAt: Date.UTC(2025, 0, 2, 3, 4, 5),
	scan: { total: 42, read: 42, failed: 0, running: false, fresh: true, lastError: '单会话读取失败：boom' },
	totals: {
		compactions: 12, attempts: 15, failures: 3, manual: 2, automatic: 10,
		tokensSaved: 1234567, tokensPruned: 45000, prunes: 4, summaryTokens: 89000,
		sessionsAffected: 6, sessionsScanned: 42, lastAt: Date.UTC(2025, 0, 2, 3, 0, 0),
		averageTokensSaved: 102880,
	},
	recent: [
		{ sessionId: 'abcdef0123456789', title: '长会话 A', time: Date.UTC(2025, 0, 2, 3, 0, 0), tokensSaved: 200000, provider: 'deepseek', model: 'deepseek-chat', turn: 12 },
		{ sessionId: 'aaaabbbbccccdddd', title: '长会话 B', time: Date.UTC(2025, 0, 1, 2, 0, 0), tokensSaved: 100000, turn: null },
	],
	top: [
		{ sessionId: 'abcdef0123456789', title: '长会话 A', createdAt: Date.UTC(2024, 11, 1), compactions: 5, tokensSaved: 800000, lastTime: Date.UTC(2025, 0, 2, 3, 0, 0) },
	],
	cacheFile: CACHE_FILE,
}

{
	const ctx = fakeCtx({ services: { configForms: fakeConfigForms() } })
	fetchCalls.length = 0
	fetchResponder = () => ({ ok: true, status: 200, body: statsBody })
	mod.apply(ctx)

	equal(ctx.registered.length, 1, '只注册一个 tab')
	equal(ctx.registered[0].options.name, 'settings.plugins.tab', '注册进 settings.plugins.tab')
	equal(ctx.registered[0].options.id, 'step-compact', '注册 id')
	equal(ctx.registered[0].options.order, 20, '注册 order')
	equal(typeof ctx.registered[0].options.label, 'function', 'label 是函数（跟随 locale 重读）')
	equal(ctx.registered[0].options.label(), '上下文压缩', 'label 文本')
	equal(typeof ctx.registered[0].component, 'function', '注册的是组件')

	const tree = await quiet(harness.react.createElement(ctx.registered[0].component, {}))
	const text = harness.collectText(tree)

	// 样式表只插一次
	equal(harness.document.styles.length, 1, '样式表插一次')
	includes(harness.document.styles[0].textContent, '--dsw-alias-bg-layer-1', '样式用主题 token 而不是硬编码颜色')
	includes(harness.document.styles[0].textContent, '@media (max-width: 430px)', '有移动端断点')
	includes(harness.document.styles[0].textContent, '@media (max-width: 1280px)', '有窄桌面断点')

	// 统计已就绪 → fetch 只发一次、路径正确
	equal(fetchCalls.length, 1, '统计只拉一次（scan.running=false 不轮询）')
	equal(fetchCalls[0].url, '/api/step-compact/stats', '拉的是登记过的统计路由')
	equal(fetchCalls[0].options.credentials, 'same-origin', '带 credentials（同源 cookie，/api 需要认证）')

	includes(text, '历史收益', '统计卡片标题')
	includes(text, '1,234,567（1.23 M）', '省下的 token 量级展示')
	includes(text, '12 次压缩', '压缩次数')
	includes(text, '平均每次 102,880', '平均每次节省')
	includes(text, '6', '受影响会话数')
	includes(text, '本 profile 共扫到 42 个历史会话', '扫到的会话总数')
	includes(text, '2 / 10', '手动/自动拆分')
	includes(text, '45,000', '工具结果裁剪（与摘要节省分开计）')
	includes(text, '摘要本身的开销（累计 89,000', '摘要成本单列，不冒充节省')
	includes(text, '长会话 A', '收益最高会话的标题')
	includes(text, 'abcdef01', '会话 id 截短展示')
	includes(text, '手动', 'turn=null 记为手动压缩')
	includes(text, CACHE_FILE, '缓存路径可见')
	includes(text, '最近一次读取失败：单会话读取失败：boom', '单会话失败不掩盖整体结果，但要可见')

	// 参数表单
	includes(text, '触发阈值（token）', '参数卡片标题字段')
	includes(text, '参数（改完立即生效，不重载插件）', '参数卡片标题')
	includes(text, '配置版本 r3', '显示 revision')
	includes(text, '步级钩子 agent/pre-step：已开启', '非 volatile 开关只读展示')
	includes(text, '改它们会重载插件行', '明确告诉用户这两个开关要去改 patch')
	ok(!harness.find(tree, (node) => node.props?.id === 'step-compact-hookPreStep'), '非 volatile 字段没有输入控件')

	const intervalInput = harness.find(tree, (node) => node.props?.id === 'step-compact-minIntervalMs')
	equal(intervalInput?.props?.value, '1', '毫秒字段按分钟展示（60000 → 1）')
	const retainInput = harness.find(tree, (node) => node.props?.id === 'step-compact-retainTokens')
	equal(retainInput?.props?.value, '40000', '数字字段回显快照值')
	const triggerSelect = harness.find(tree, (node) => node.props?.id === 'step-compact-trigger')
	equal(triggerSelect?.props?.value, 'context-overflow', '下拉字段回显')
	const skipInput = harness.find(tree, (node) => node.props?.id === 'step-compact-skipInboundSteps')
	equal(skipInput?.props?.checked, false, '布尔字段回显')

	// 跨字段关系在保存前先提醒
	const clampWarn = harness.find(tree, (node) => typeof node.text === 'string' && node.text.includes('超过阈值'))
	equal(clampWarn, null, '合法组合下不显示钳制提醒')

	// 交互：改写接线 —— 保存按钮在无改动时禁用
	let saveButton = harness.find(tree, (node) => node.props?.children === '保存')
	equal(saveButton?.props?.disabled, true, '没有改动时保存按钮禁用')
}

// ---------------------------------------------------------------------------
// 6. 保存流程：改动 → 保存 → ops/revision → 清空 draft + 提示
// ---------------------------------------------------------------------------

{
	const mutateCalls = []
	const ctx = fakeCtx({ services: { configForms: fakeConfigForms({ mutate: async (ops, revision) => { mutateCalls.push({ ops, revision }); return true } }) } })
	fetchResponder = () => ({ ok: true, status: 200, body: statsBody })
	mod.apply(ctx)
	const Safe = ctx.registered[0].component

	const tree = harness.mount(harness.react.createElement(Safe, {}))
	const retainInput = harness.find(tree, (node) => node.props?.id === 'step-compact-retainTokens')
	retainInput.props.onChange({ target: { value: '70000' } })

	// 50000 * 2 > 100000 → 触发钳制提醒
	const next = harness.flush()
	includes(harness.collectText(next), '运行期会被钳到 50,000', '越界时保存前就警告，并给出会被钳成的值')

	const saveButton = harness.find(next, (node) => node.props?.children === '保存')
	equal(saveButton?.props?.disabled, false, '有改动后保存可用')
	saveButton.props.onClick()
	await settle()

	equal(mutateCalls.length, 1, '保存只提交一次')
	equal(JSON.stringify(mutateCalls[0].ops), JSON.stringify([{ op: 'set', path: ['retainTokens'], value: 70000 }]), '只提交改过的字段')
	equal(mutateCalls[0].revision, 3, '带上 revision')

	const saved = harness.flush()
	const text = harness.collectText(saved)
	includes(text, '已保存，立即生效', '保存成功提示')
	equal(harness.find(saved, (node) => node.props?.children === '有未保存的修改'), null, '保存后清空未保存提示')
	const afterRetain = harness.find(saved, (node) => node.props?.id === 'step-compact-retainTokens')
	equal(afterRetain?.props?.value, '40000', 'draft 清空后回显宿主快照值（真值以宿主为准）')
}

// ---------------------------------------------------------------------------
// 7. 保存失败：宿主动拒绝 → 就地报错，不清 draft
// ---------------------------------------------------------------------------

{
	const ctx = fakeCtx({ services: { configForms: fakeConfigForms({ mutate: async () => false }) } })
	fetchResponder = () => ({ ok: true, status: 200, body: statsBody })
	mod.apply(ctx)
	let tree = harness.mount(harness.react.createElement(ctx.registered[0].component, {}))
	harness.find(tree, (node) => node.props?.id === 'step-compact-logLevel').props.onChange({ target: { value: 'warn' } })
	tree = harness.flush()
	harness.find(tree, (node) => node.props?.children === '保存').props.onClick()
	await settle()
	const text = harness.collectText(harness.flush())
	includes(text, '保存失败：', '拒绝时显示失败原因')
	includes(text, '宿主拒绝了这次写入', '把 mutate 的 false 翻译成人话')
	includes(text, '有未保存的修改', '失败后保留 draft，用户可以直接重试')
}

// ---------------------------------------------------------------------------
// 8. 统计接口降级：不可用 / 非 ok / 扫描中轮询
// ---------------------------------------------------------------------------

{
	// 8a 接口 500：统计卡片给原因，参数卡片照常可用
	const ctx = fakeCtx({ services: { configForms: fakeConfigForms() } })
	fetchCalls.length = 0
	fetchResponder = () => ({ ok: false, status: 500, body: null })
	mod.apply(ctx)
	const tree = await quiet(harness.react.createElement(ctx.registered[0].component, {}))
	const text = harness.collectText(tree)
	includes(text, '统计接口不可用：HTTP 500', 'HTTP 失败时给出状态码')
	includes(text, '统计接口挂在它的 /api 路由上', '解释为什么可能没有统计（headless profile）')
	includes(text, '参数（改完立即生效，不重载插件）', '统计失败不影响参数表单')

	// 8b Host 侧连接不在了：.json() 直接抛
	const ctx2 = fakeCtx({ services: { configForms: fakeConfigForms() } })
	fetchResponder = () => { throw new Error('network down') }
	mod.apply(ctx2)
	const tree2 = await quiet(harness.react.createElement(ctx2.registered[0].component, {}))
	includes(harness.collectText(tree2), '统计接口不可用：network down', '网络异常也走同一条降级路径')
}

{
	// 8c scan.running=true → 挂 2s 定时器，到点再拉一次
	const ctx = fakeCtx({ services: { configForms: fakeConfigForms() } })
	fetchCalls.length = 0
	let round = 0
	fetchResponder = () => {
		round += 1
		if (round === 1) return { ok: true, status: 200, body: { ...statsBody, scan: { total: 42, read: 3, failed: 0, running: true } } }
		return { ok: true, status: 200, body: statsBody }
	}
	mod.apply(ctx)
	let tree = await quiet(harness.react.createElement(ctx.registered[0].component, {}))
	includes(harness.collectText(tree), '扫描中… 已读 3 / 42 个会话', '扫描中给进度')
	equal(harness.pendingTimerCount, 1, '扫描中挂一个轮询定时器')

	harness.fireTimers()
	tree = await repaint()
	equal(fetchCalls.length, 2, '定时器到点再拉一次')
	includes(harness.collectText(tree), '已扫 42 个会话', '扫完后显示总量')
	equal(harness.pendingTimerCount, 0, '扫完不再轮询')

	// 手动刷新：带上 ?refresh=1 并丢掉「已扫」状态里的旧数字
	const header = harness.find(tree, (node) => node.props?.children === '刷新')
	header.props.onClick()
	await repaint()
	equal(fetchCalls.length, 3, '刷新再拉一次')
	equal(fetchCalls[2].url, '/api/step-compact/stats?refresh=1', '刷新按钮强制重扫')
}

{
	// 8d 一轮没收完（冷却中的后台续扫）：不许说成「已扫完」，也不该继续 2 秒轮询
	const ctx = fakeCtx({ services: { configForms: fakeConfigForms() } })
	fetchCalls.length = 0
	fetchResponder = () => ({
		ok: true, status: 200,
		body: { ...statsBody, scan: { total: 42, read: 7, failed: 0, backlog: 35, done: false, complete: false, cooldownUntil: Date.now() + 600000, running: false, fresh: false } },
	})
	mod.apply(ctx)
	const tree = await quiet(harness.react.createElement(ctx.registered[0].component, {}))
	includes(harness.collectText(tree), '已扫 42 个会话，还剩 35 个待读（后台续扫）', '没收完时如实报积压')
	equal(harness.pendingTimerCount, 0, '冷却期内不再轮询（否则就是 0.6.1 修的永动机）')
}

// ---------------------------------------------------------------------------
// 9. 表单缺席 / 宿主缺服务：入口照常出现，但要说清原因
// ---------------------------------------------------------------------------

{
	const ctx = fakeCtx({ slots: true, services: {} })
	fetchResponder = () => ({ ok: true, status: 200, body: statsBody })
	mod.apply(ctx)
	equal(ctx.registered.length, 1, '没有 configForms 也照样注册 tab（统计面板不依赖它）')
	const tree = await quiet(harness.react.createElement(ctx.registered[0].component, {}))
	const text = harness.collectText(tree)
	includes(text, '宿主没有把这一行作为配置表单提供', '表单缺席时说明去哪改配置')
	includes(text, '历史收益', '统计面板仍可用')
}

{
	const ctx = fakeCtx({ slots: false })
	let threw = ''
	try {
		mod.apply(ctx)
	} catch (error) {
		threw = String(error?.message ?? error)
	}
	equal(threw, '', '没有 slots 服务时 apply 不抛')
	equal(ctx.registered.length, 0, '没有 slots 服务时什么都不注册（靠 inject 等它就位）')
	ok(ctx.injected.some((entry) => Array.isArray(entry) && entry[0] === 'slots'), '确实去等了 slots')

	// 样式表在 apply 里插过，第二次 apply 不再重复插
	const before = harness.document.styles.length
	mod.apply(fakeCtx({ slots: false }))
	equal(harness.document.styles.length, before, '重复 apply 不重复插样式')
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

if (failed > 0) {
	console.error(`\n${failed} FAILED / ${checks} checks`)
	process.exit(1)
}
console.log(`ok - client.js ${checks} checks`)