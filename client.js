// 浏览器半侧：在「设置 → 插件」里给 step-compact 一个自己的 tab，一页放两件事
// —— 参数表单 + 历史收益统计。
//
// 为什么自带 tab 而不是用自动生成的 schema 页：
//   · 自动页只能画 Config 里的字段，画不出统计；
//   · 参数里有两个字段（hookPreStep / hookTurnStopping）**不是 volatile**，改它们会
//     重载插件行、把 armed 状态清零，不适合和热改字段混在一张「改完立刻生效」的表单里，
//     这一页把它们当只读信息展示；
//   · 自己有页面以后，Host 侧同时 `settings.configure({ auto: false })`（见 index.js:481），
//     否则同一个插件会在「插件」列表里出现两个入口。
//
// 数据来源：
//   · 参数：客户端服务 `configForms.get('step-compact')`（命名空间 = 行的 patch id，
//     见 dsh-settings/lib/index.js:432），写入走 `mutate(ops, revision)`，只允许 volatile 字段；
//   · 统计：Host 注册的 `GET /api/step-compact/stats`（index.js:453-473）。/api 载体自带
//     浏览器认证，所以这里直接 fetch，不用自己带 token。
//
// 模块格式是 dsh 客户端模块系统的 lazy-CJS factory（`window.__ModuleLoader__.load`），
// 本包没有构建链，所以手写而不是走 tsdown；不写 JSX，用 jsx-runtime 拼调用。

window.__ModuleLoader__.load({
	id: 'dsh-step-compact',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

		const react = require('react')
		const jsxRuntime = require('react/jsx-runtime')

		/** 极简 hyperscript：本文件不经过 JSX 编译。 */
		const h = (type, props, ...children) => {
			const merged = { ...(props ?? {}) }
			if (children.length === 1) merged.children = children[0]
			else if (children.length > 1) merged.children = children
			return children.length > 1 ? jsxRuntime.jsxs(type, merged) : jsxRuntime.jsx(type, merged)
		}

		/** tab 的本体座位（list slot，增量式，不会顶掉内置的「全部」页）。 */
		const TAB_SLOT = 'settings.plugins.tab'
		/** 自己的 tab id：用新 id 才会「并排多一个」，复用内置 id 会顶掉别人。 */
		const TAB_ID = 'step-compact'
		/** 内置「全部」= 10、商城 = 60，所以排在两者之间。 */
		const TAB_ORDER = 20
		const TAB_LABEL = '上下文压缩'

		/**
		 * 配置命名空间 = 行的 **patch id**（`entry.options.id`），不是 Loader 的
		 * `include:step-compact`。官方设置页按 patch id 找表单，两边因此对得上。
		 */
		const CONFIG_NAMESPACE = 'step-compact'
		/** 历史收益接口，与 index.js 的 STATS_ROUTE 必须一致。 */
		const STATS_PATH = '/api/step-compact/stats'
		/** 扫描还在跑时的轮询间隔。 */
		const POLL_MS = 2000
		const STYLE_ID = 'dsh-step-compact'

		const EMPTY_SNAPSHOT = {
			status: 'unavailable', value: undefined, base: undefined, user: undefined,
			revision: undefined, writable: false, mode: 'memory',
		}

		/**
		 * 表单字段 = Config 里 9 个 `.volatile()` 键，顺序与 Config schema 一致。
		 * `scale` 只用于人读换算（毫秒 ↔ 分钟），存回去仍是 schema 的原始单位。
		 * 故意不放 hookPreStep / hookTurnStopping：它们不是 volatile，写入会被 Host 拒绝
		 * （`Config field "hookPreStep" is not volatile`），点保存就先失败一次很讨厌。
		 */
		const FIELDS = [
			{
				field: 'compactAtTokens', label: '触发阈值（token）', kind: 'number', min: 1, step: 1000,
				hint: '上下文长度（含命中缓存的输入 token）越过这个值就压缩。留空 = 回落补丁层/默认值。',
			},
			{
				field: 'retainTokens', label: '保留尾巴（token）', kind: 'number', min: 0, step: 1000,
				hint: '压缩后原样留在上下文里的尾部原文。不能超过阈值的一半，越界会被运行期钳到一半并告警。',
			},
			{
				field: 'minIntervalMs', label: '最短间隔（分钟）', kind: 'number', min: 0, step: 1, scale: 60000,
				hint: '两次压缩之间至少隔这么久，避免连续压缩空转。0 = 不节流。',
			},
			{
				field: 'trigger', label: '触发来源标记', kind: 'select', fallback: 'context-overflow',
				options: [
					{ value: 'context-overflow', label: 'context-overflow —— 默认，与内置压缩同款' },
					{ value: 'pressure', label: 'pressure —— 按上下文压力命名' },
				],
				hint: '只影响传给引擎的触发原因标记，压缩逻辑本身不变。',
			},
			{
				field: 'skipInboundSteps', label: '跳过用户提交当步', kind: 'boolean', fallback: false,
				hint: '开着时，带用户消息的那一步不压缩（压缩推迟到下一步），代价是那一轮请求仍按压缩前的规模发出。',
			},
			{
				field: 'logLevel', label: '日志级别', kind: 'select', fallback: 'info',
				options: [
					{ value: 'silent', label: 'silent —— 静默' },
					{ value: 'warn', label: 'warn —— 错误 + 警告' },
					{ value: 'info', label: 'info —— 默认' },
				],
			},
			{
				field: 'tooEarlyPattern', label: '「时机偏早」正则', kind: 'text',
				placeholder: 'not smaller than the shadowed',
				hint: '引擎以「摘要不比被遮蔽内容小」拒绝时算正常的时机偏早，不当错误上报。留空 = 不识别成偏早。',
			},
			{
				field: 'compactOnModelSwitch', label: '换供应商先压一次', kind: 'boolean', fallback: true,
				hint: '派发请求前发现路由换了供应商（不同供应商的同名模型算不同模型），先把历史压一遍再上传。'
					+ '前缀缓存不跨供应商共享，不压等于整段历史按全价重传。同供应商换模型不触发。',
			},
			{
				field: 'switchRetainTokens', label: '切换时保留尾巴（token）', kind: 'number', min: 0, step: 1000,
				hint: '换供应商时用的保留尾巴，通常比常规「保留尾巴」短得多：目标供应商的缓存此刻是空的，留太多等于把大头原样重传。',
			},
		]

		/** 只读展示的两个挂载点开关（非 volatile，改它们要动 profile 补丁并重载行）。 */
		const HOOK_FIELDS = [
			{ field: 'hookPreStep', label: '步级钩子 agent/pre-step', hint: '主路径：每一步都能检查一次上下文。' },
			{ field: 'hookTurnStopping', label: '回合兜底 agent/turn-stopping', hint: '兜住「本回合最后一步之后才越线」。' },
		]

		/** 从快照取展示值（`scale` 换算成人读单位）。 */
		const displayOf = (snapshot, item) => {
			const value = snapshot?.value?.[item.field]
			if (typeof value === 'number' && typeof item.scale === 'number') return String(value / item.scale)
			if (value === undefined || value === null) return ''
			return String(value)
		}

		const boolOf = (snapshot, item) => {
			const value = snapshot?.value?.[item.field]
			return typeof value === 'boolean' ? value : Boolean(item.fallback)
		}

		/**
		 * 「改过的字段」→ 写入意图列表（纯函数，便于测试）。
		 * 空字符串表示清空这个键 → `value: undefined` → 卡片那边发 `unset`，回落到
		 * 补丁层与默认值（这样「我没改」不会被固化成一份 user 覆盖）。
		 */
		function toEdits(draft) {
			const edits = []
			for (const item of FIELDS) {
				if (!Object.prototype.hasOwnProperty.call(draft, item.field)) continue
				const raw = draft[item.field]
				if (item.kind === 'boolean') {
					edits.push({ field: item.field, value: Boolean(raw) })
					continue
				}
				if (item.kind === 'number') {
					const text = String(raw ?? '').trim()
					if (text === '') {
						edits.push({ field: item.field, value: undefined })
						continue
					}
					const parsed = Number(text)
					if (!Number.isFinite(parsed)) throw new Error(`${item.label} 不是数字`)
					edits.push({ field: item.field, value: typeof item.scale === 'number' ? Math.round(parsed * item.scale) : parsed })
					continue
				}
				const text = String(raw ?? '').trim()
				edits.push({ field: item.field, value: text === '' ? undefined : text })
			}
			return edits
		}

		/**
		 * 把 `configForms` 的控制器收敛成卡片要的三件套（快照 / 订阅 / 保存）。
		 * 拿不到控制器时返回一个**恒定的**空控制器：`useSyncExternalStore` 要求
		 * `getSnapshot` 在没变化时返回同一引用，否则会无限重渲染。
		 */
		const EMPTY_CONTROLLER = {
			getSnapshot: () => EMPTY_SNAPSHOT,
			subscribe: () => () => {},
			save: () => Promise.reject(new Error('宿主没有为这一行提供配置表单')),
		}

		function wrapController(form) {
			if (form === null || form === undefined) return EMPTY_CONTROLLER
			const snapshotOf = () => {
				if (typeof form.getSnapshot === 'function') return form.getSnapshot() ?? EMPTY_SNAPSHOT
				return form.state ?? EMPTY_SNAPSHOT
			}
			const subscribe = typeof form.subscribe === 'function'
				? (listener) => form.subscribe(listener)
				: () => () => {}
			return {
				getSnapshot: snapshotOf,
				subscribe,
				save: async (edits) => {
					if (typeof form.mutate !== 'function') throw new Error('宿主没有为这一行提供写入面')
					const ops = edits.map((edit) => (edit.value === undefined
						? { op: 'unset', path: [edit.field] }
						: { op: 'set', path: [edit.field], value: edit.value }))
					const accepted = await form.mutate(ops, snapshotOf().revision)
					// `mutate` 用 false 表示宿主拒绝（revision 过期 / 校验失败），不抛异常。
					if (accepted === false) throw new Error('宿主拒绝了这次写入（配置可能刚被别处改动，或数值不合法）')
				},
			}
		}

		/**
		 * 在 `configForms` 的 describe 镜像里找本行的命名空间。
		 * 正常情况就是 patch id；万一将来这一行被塞进别的组、ns 带前缀，也能按后缀匹配上。
		 */
		function servedNamespace(service) {
			try {
				const view = service?.describe?.()?.getSnapshot?.()?.view
				const namespaces = view?.namespaces
				if (Array.isArray(namespaces)) {
					if (namespaces.some((item) => item?.ns === CONFIG_NAMESPACE)) return CONFIG_NAMESPACE
					const scoped = namespaces.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(`:${CONFIG_NAMESPACE}`))
					if (scoped !== undefined) return scoped.ns
				}
			} catch { /* describe 镜像还没到：按裸命名空间试一次 */ }
			return CONFIG_NAMESPACE
		}

		/**
		 * 数字展示：`1,234,567`。统计里的数字都很大，分组比裸数字好读得多；
		 * 用 `en-US` 分组（逗号）而不是跟随 locale，避免中文环境下出现「1,2345」这类歧义。
		 */
		function grouped(value) {
			if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
			return Math.round(value).toLocaleString('en-US')
		}

		/** token 数：分组数字 + 量级提示（≥ 10 万才加，小数字加提示只是噪声）。 */
		function formatTokens(value) {
			const text = grouped(value)
			if (typeof value !== 'number' || !Number.isFinite(value) || value < 100000) return text
			if (value < 1e6) return `${text}（${(value / 1e4).toFixed(1)} 万）`
			return `${text}（${(value / 1e6).toFixed(2)} M）`
		}

		/** 时间戳（epoch ms）→ 本地时间；0 / 缺失显示破折号。 */
		function formatTime(value) {
			if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
			return new Date(value).toLocaleString()
		}

		/** 会话 id 只展示前 8 位：设置页里够定位，也不会把表格撑爆。 */
		const shortId = (id) => (typeof id === 'string' && id.length > 8 ? id.slice(0, 8) : (id ?? '—'))

		/** 一次性注入样式表（带 data 标记，卸载重装不会重复插）。 */
		function ensureStyle() {
			try {
				if (typeof document === 'undefined') return
				if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) !== null) return
				const style = document.createElement('style')
				style.setAttribute('data-plugin-css', STYLE_ID)
				style.textContent = CSS_TEXT
				document.head.appendChild(style)
			} catch { /* 非浏览器环境（测试）里没有 document */ }
		}

		const CSS_TEXT = `
.dsc-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 2px 28px; color: var(--dsw-alias-label-primary); }
.dsc-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.dsc-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dsc-card-title { font-size: 13px; font-weight: 600; }
.dsc-hint { font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-secondary); }
.dsc-warn { font-size: 11px; line-height: 1.55; color: var(--dsw-alias-state-warn-primary); }
.dsc-error { font-size: 11px; line-height: 1.55; color: var(--dsw-alias-state-error-primary); }
.dsc-ok { font-size: 11px; line-height: 1.55; color: var(--dsw-alias-state-success-primary); }
.dsc-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.dsc-tile { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsc-tile-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsc-tile-value { font-size: 19px; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.dsc-tile-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dsc-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; }
.dsc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsc-label { font-size: 12px; font-weight: 600; }
.dsc-input { font: inherit; font-size: 12px; padding: 4px 6px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: inherit; min-width: 0; }
.dsc-readonly { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.dsc-scroll { overflow-x: auto; }
.dsc-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.dsc-table th { text-align: left; font-weight: 600; font-size: 11px; color: var(--dsw-alias-label-secondary); padding: 4px 10px 4px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); white-space: nowrap; }
.dsc-table td { padding: 5px 10px 5px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); font-variant-numeric: tabular-nums; }
.dsc-table tr:last-child td { border-bottom: none; }
.dsc-num { text-align: right; }
.dsc-btn { font: inherit; font-size: 12px; padding: 4px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: inherit; cursor: pointer; }
.dsc-btn:disabled { opacity: 0.5; cursor: default; }
.dsc-btn-primary { background: var(--dsw-alias-brand-primary); border-color: transparent; color: #fff; font-weight: 600; }
.dsc-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.dsc-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; }
@media (max-width: 1280px) { .dsc-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 860px) { .dsc-fields { grid-template-columns: 1fr; } }
@media (max-width: 430px) { .dsc-page { gap: 12px; } .dsc-card { padding: 12px; } .dsc-tiles { grid-template-columns: 1fr; } .dsc-tile-value { font-size: 17px; } }
`

		/**
		 * 历史收益的数据源。首屏请求会顺带把 Host 侧的第一轮扫描拉起来（缓存是空的
		 * 时候 Host 会等 DEFAULT_WAIT_MS 再回，所以首屏可能是「零星数字 + 扫描中」）；
		 * `scan.running` 为真时继续轮询，扫完自然停。
		 */
		function useStatsFeed() {
			const [state, setState] = react.useState({ phase: 'loading', body: null, error: '', at: 0 })
			const [tick, setTick] = react.useState(0)
			const forceRefresh = react.useRef(false)
			const refresh = () => {
				forceRefresh.current = true
				setTick((value) => value + 1)
			}
			react.useEffect(() => {
				let disposed = false
				let timer = null
				const url = forceRefresh.current ? `${STATS_PATH}?refresh=1` : STATS_PATH
				forceRefresh.current = false
				fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
					.then((response) => {
						if (!response.ok) throw new Error(`HTTP ${response.status}`)
						return response.json()
					})
					.then((body) => {
						if (body === null || typeof body !== 'object' || body.ok !== true) throw new Error(body?.message ?? '返回体不是预期的统计结构')
						if (disposed) return
						setState({ phase: 'ready', body, error: '', at: Date.now() })
						// 扫描没跑完（首轮超预算 / 后台续扫）就再拉一次；这只是读缓存，很便宜。
						if (body.scan?.running === true) timer = setTimeout(() => { if (!disposed) setTick((value) => value + 1) }, POLL_MS)
					})
					.catch((error) => {
						if (disposed) return
						setState((previous) => ({
							phase: previous.body === null ? 'failed' : 'ready',
							body: previous.body,
							error: String(error?.message ?? error),
							at: previous.at,
						}))
					})
				return () => {
					disposed = true
					if (timer !== null) clearTimeout(timer)
				}
			}, [tick])
			return { state, refresh }
		}

		function Tile({ label, value, hint }) {
			return h('div', { className: 'dsc-tile' }, [
				h('div', { key: 'label', className: 'dsc-tile-label', children: label }),
				h('div', { key: 'value', className: 'dsc-tile-value', children: value }),
				hint === undefined ? null : h('div', { key: 'hint', className: 'dsc-tile-hint', children: hint }),
			])
		}

		function Table({ head, rows, empty }) {
			if (rows.length === 0) return h('div', { className: 'dsc-hint', children: empty })
			return h('div', { className: 'dsc-scroll' }, h('table', { className: 'dsc-table' }, [
				h('thead', { key: 'head' }, h('tr', {}, ...head.map((cell, index) => h('th', { key: index, className: cell.num === true ? 'dsc-num' : undefined, children: cell.label })))),
				h('tbody', { key: 'body' }, ...rows.map((row, index) => h('tr', { key: row.key ?? index }, ...row.cells.map((cell, cellIndex) => h('td', { key: cellIndex, className: head[cellIndex]?.num === true ? 'dsc-num' : undefined, children: cell.text }))))),
			]))
		}

		/** 收益概览 + 明细表。 */
		function StatsCard() {
			const { state, refresh } = useStatsFeed()
			const body = state.body
			const totals = body?.totals
			const scan = body?.scan
			const scanning = scan?.running === true
			const failed = state.phase === 'failed'

			const head = h('div', { className: 'dsc-card-head' }, [
				h('div', { key: 'title', className: 'dsc-card-title', children: '历史收益' }),
				h('div', { key: 'actions', className: 'dsc-row' }, [
					scan === undefined ? null : h('span', {
						key: 'state',
						className: scanning || scan.failed > 0 ? 'dsc-warn' : (scan.backlog > 0 ? 'dsc-hint' : 'dsc-ok'),
						children: scanning
							? `扫描中… 已读 ${grouped(scan.read)} / ${grouped(scan.total)} 个会话`
							: scan.backlog > 0
								? `已扫 ${grouped(scan.total)} 个会话，还剩 ${grouped(scan.backlog)} 个待读（后台续扫）`
								: `已扫 ${grouped(scan.total)} 个会话${scan.failed > 0 ? `（${grouped(scan.failed)} 个读取失败）` : ''}`,
					}),
					h('button', {
						key: 'refresh', type: 'button', className: 'dsc-btn', disabled: state.phase === 'loading',
						onClick: refresh,
						children: state.phase === 'loading' ? '读取中…' : '刷新',
					}),
				]),
			])

			if (!totals) {
				const message = failed
					? `统计接口不可用：${state.error}。宿主可能没有挂上 connection 服务（统计接口挂在它的 /api 路由上），此时插件本身仍正常工作。`
					: '正在读取统计…'
				return h('div', { className: 'dsc-card' }, [head, h('div', { key: 'msg', className: failed ? 'dsc-error' : 'dsc-hint', children: message })])
			}

			const tiles = h('div', { className: 'dsc-tiles' }, [
				h(Tile, {
					key: 'saved', label: '已省下的 token', value: formatTokens(totals.tokensSaved),
					hint: `共 ${grouped(totals.compactions)} 次压缩${totals.compactions > 0 ? `，平均每次 ${formatTokens(totals.averageTokensSaved)}` : ''}`,
				}),
				h(Tile, {
					key: 'sessions', label: '受影响会话', value: grouped(totals.sessionsAffected),
					hint: `本 profile 共扫到 ${grouped(totals.sessionsScanned)} 个历史会话`,
				}),
				h(Tile, {
					key: 'manual', label: '手动 / 自动', value: `${grouped(totals.manual)} / ${grouped(totals.automatic)}`,
					hint: `失败 ${grouped(totals.failures)} 次（多半是引擎拒绝或时机偏早）`,
				}),
				h(Tile, {
					key: 'prune', label: '工具结果裁剪', value: formatTokens(totals.tokensPruned),
					hint: `独立记 ${grouped(totals.prunes)} 次，不与摘要节省重复计算`,
				}),
			])

			const notes = []
			notes.push(h('div', {
				key: 'explain', className: 'dsc-hint',
				children: `「省下的 token」= 每次压缩用摘要取代的那段历史原本占用的 token；摘要本身的开销（累计 ${formatTokens(totals.summaryTokens)}，来自 usage）要按 LLM 计费另算。最近一次压缩：${formatTime(totals.lastAt)}。`,
			}))
			if (failed) notes.push(h('div', { key: 'stale', className: 'dsc-error', children: `上一次刷新失败（${state.error}），下面是上一次成功读取的数据。` }))
			if (state.error === '' && scan !== undefined && scan.lastError) notes.push(h('div', { key: 'last', className: 'dsc-warn', children: `最近一次读取失败：${scan.lastError}` }))
			notes.push(h('div', {
				key: 'cache', className: 'dsc-hint',
				children: `统计缓存在 Host 侧：${body.cacheFile ?? '（未找到）'}；生成时间 ${formatTime(body.generatedAt)}。全量扫描要解压历史日志，仓库大时分会话分批续扫（每轮之间强制冷却，避免占满 CPU），期间数字会逐步补全；之后按日志 revision 增量更新。`,
			}))

			const recentRows = (body.recent ?? []).map((row, index) => ({
				key: `recent-${index}`,
				cells: [
					{ text: formatTime(row.time) },
					{ text: shortId(row.sessionId), title: row.sessionId },
					{ text: row.model ? `${row.provider ?? ''} / ${row.model}` : '—' },
					{ text: formatTokens(row.tokensSaved), num: true },
					{ text: row.turn === null || row.turn === undefined ? '手动' : '自动' },
				],
			}))

			const topRows = (body.top ?? []).map((row, index) => ({
				key: `top-${index}`,
				cells: [
					{ text: row.title ? `${row.title}` : shortId(row.sessionId) },
					{ text: shortId(row.sessionId) },
					{ text: grouped(row.compactions), num: true },
					{ text: formatTokens(row.tokensSaved), num: true },
					{ text: formatTime(row.lastTime) },
				],
			}))

			return h('div', { className: 'dsc-card' }, [
				head,
				tiles,
				...notes,
				h('div', { key: 'recent-title', className: 'dsc-card-title', children: `最近压缩（最多 ${(body.recent ?? []).length} 条）` }),
				h(Table, {
					key: 'recent',
					head: [{ label: '时间' }, { label: '会话' }, { label: '模型' }, { label: '省下 token', num: true }, { label: '方式' }],
					rows: recentRows,
					empty: totals.compactions === 0 ? '还没有压缩记录：上下文没过阈值，或扫描还没读完历史日志。' : '没有可展示的最近记录。',
				}),
				h('div', { key: 'top-title', className: 'dsc-card-title', children: '收益最高的会话' }),
				h(Table, {
					key: 'top',
					head: [{ label: '会话标题' }, { label: '会话 id' }, { label: '压缩次数', num: true }, { label: '省下 token', num: true }, { label: '最近压缩' }],
					rows: topRows,
					empty: '还没有任何会话被压缩过。',
				}),
			])
		}

		/** 参数表单：7 个热改字段可写，2 个挂载点开关只读展示。 */
		function ParamsCard({ service }) {
			const controller = react.useMemo(() => {
				if (service === null || service === undefined || typeof service.get !== 'function') return EMPTY_CONTROLLER
				try {
					return wrapController(service.get(servedNamespace(service)))
				} catch {
					return EMPTY_CONTROLLER
				}
			}, [service])
			const snapshot = react.useSyncExternalStore(controller.subscribe, controller.getSnapshot)
			// draft 只放「被改过的字段」；没改过的跟随宿主（含补丁层与默认值）。
			const [draft, setDraft] = react.useState({})
			const [saving, setSaving] = react.useState(false)
			const [error, setError] = react.useState('')
			const [notice, setNotice] = react.useState('')

			const valueOf = (item) => {
				if (Object.prototype.hasOwnProperty.call(draft, item.field)) return draft[item.field]
				return item.kind === 'boolean' ? boolOf(snapshot, item) : displayOf(snapshot, item)
			}
			const dirty = Object.keys(draft).length > 0
			const writable = snapshot?.status === 'ready' && snapshot?.writable !== false
			const unavailable = snapshot?.status === 'unavailable'

			// 跨字段关系 schema 管不了：先在本地提醒，别让用户保存完才发现运行期被钳。
			const draftNumber = (field) => {
				const raw = Object.prototype.hasOwnProperty.call(draft, field) ? draft[field] : snapshot?.value?.[field]
				const parsed = Number(raw)
				return Number.isFinite(parsed) ? parsed : undefined
			}
			const compactAt = draftNumber('compactAtTokens')
			const retain = draftNumber('retainTokens')
			const clampHint = compactAt !== undefined && retain !== undefined && retain * 2 > compactAt
				? `保留尾巴 ${grouped(retain)} 超过阈值 ${grouped(compactAt)} 的一半，运行期会被钳到 ${grouped(Math.floor(compactAt / 2))} 并记一条告警。`
				: ''

			const edit = (field, value) => {
				setError('')
				setNotice('')
				setDraft((previous) => ({ ...previous, [field]: value }))
			}

			const save = async () => {
				if (!dirty || saving) return
				setSaving(true)
				setError('')
				try {
					await controller.save(toEdits(draft))
					setDraft({})
					setNotice('已保存，立即生效（不重载插件行）。')
				} catch (failure) {
					setError(String(failure?.message ?? failure))
				} finally {
					setSaving(false)
				}
			}

			const rows = FIELDS.map((item) => {
				const id = `step-compact-${item.field}`
				const current = valueOf(item)
				let control
				if (item.kind === 'boolean') {
					control = h('input', { id, type: 'checkbox', checked: Boolean(current), onChange: (event) => edit(item.field, event.target.checked) })
				} else if (item.kind === 'select') {
					const text = String(current ?? '')
					const selected = item.options.some((option) => option.value === text) ? text : item.fallback
					control = h('select', {
						id, className: 'dsc-input', value: selected,
						onChange: (event) => edit(item.field, event.target.value),
					}, ...item.options.map((option) => h('option', { key: option.value, value: option.value, children: option.label })))
				} else {
					control = h('input', {
						id, type: item.kind === 'number' ? 'number' : 'text',
						className: 'dsc-input', value: String(current ?? ''), placeholder: item.placeholder ?? '',
						...(item.min === undefined ? {} : { min: item.min }),
						...(item.step === undefined ? {} : { step: item.step }),
						onChange: (event) => edit(item.field, event.target.value),
					})
				}
				return h('div', { key: item.field, className: 'dsc-field' }, [
					h('label', { key: 'label', htmlFor: id, className: 'dsc-label', children: item.label }),
					control,
					item.hint === undefined ? null : h('div', { key: 'hint', className: 'dsc-hint', children: item.hint }),
				])
			})

			const hookRows = HOOK_FIELDS.map((item) => h('div', { key: item.field, className: 'dsc-readonly' }, [
				h('span', { key: 'name', children: `${item.label}：${snapshot?.value?.[item.field] === false ? '已关闭' : '已开启'}` }),
				h('span', { key: 'hint', className: 'dsc-hint', children: item.hint }),
			]))

			return h('div', { className: 'dsc-card' }, [
				h('div', { key: 'head', className: 'dsc-card-head' }, [
					h('div', { key: 'title', className: 'dsc-card-title', children: '参数（改完立即生效，不重载插件）' }),
					h('div', { key: 'rev', className: 'dsc-hint', children: snapshot?.status === 'ready' ? `配置版本 r${snapshot.revision ?? 0}` : '' }),
				]),
				unavailable
					? h('div', { key: 'unavailable', className: 'dsc-warn', children: '宿主没有把这一行作为配置表单提供（settings.describe 里没有 step-compact 命名空间），此时请改 profile 的 cordis.patch.yml。' })
					: null,
				h('div', { key: 'fields', className: 'dsc-fields' }, ...rows),
				clampHint === '' ? null : h('div', { key: 'clamp', className: 'dsc-warn', children: clampHint }),
				h('div', { key: 'hooks', className: 'dsc-card' }, [
					h('div', { key: 'hooks-title', className: 'dsc-card-title', children: '挂载点（只读：改它们会重载插件行）' }),
					...hookRows,
					h('div', { key: 'hooks-hint', className: 'dsc-hint', children: '这两个开关决定 apply 里挂哪些钩子，所以不是热改字段：请改 profile 的 cordis.patch.yml 里 step-compact 那一行，保存后这一行会重载（armed 状态清零）。' }),
				]),
				h('div', { key: 'actions', className: 'dsc-row' }, [
					h('button', {
						key: 'save', type: 'button', className: 'dsc-btn dsc-btn-primary', disabled: !dirty || saving || !writable,
						onClick: () => void save(),
						children: saving ? '保存中…' : '保存',
					}),
					dirty ? h('span', { key: 'dirty', className: 'dsc-hint', children: '有未保存的修改' }) : null,
					notice === '' ? null : h('span', { key: 'notice', className: 'dsc-ok', children: notice }),
					error === '' ? null : h('span', { key: 'error', className: 'dsc-error', children: `保存失败：${error}` }),
				]),
			])
		}

		/**
		 * `configForms` 实例的落地盒，**按 apply 的 ctx 隔离**。
		 *
		 * 两个理由：
		 *  - 插件加载顺序不定，apply 时 `configForms` 可能还没挂上，所以渲染那一刻再解析一次，
		 *    救回「注册早、服务晚到」的时序；
		 *  - 盒子必须是每份 ctx 各一个。模块级单例在插件重装、或同一进程里多个 ctx 各自 apply 时，
		 *    会让后来者继续用先来者的服务实例（写到别处去），这种串线极难排查。
		 */
		const serviceBoxes = new WeakMap()

		function boxOf(ctx) {
			if (ctx === null || typeof ctx !== 'object') return undefined
			let box = serviceBoxes.get(ctx)
			if (box === undefined) {
				box = { current: undefined }
				serviceBoxes.set(ctx, box)
			}
			return box
		}

		function resolveConfigForms(ctx) {
			const box = boxOf(ctx)
			if (box === undefined) {
				// ctx 不是对象：退化成一次性解析，别为缓存把渲染搞崩。
				try {
					return typeof ctx?.get === 'function' ? ctx.get('configForms') : undefined
				} catch {
					return undefined
				}
			}
			try {
				const live = typeof ctx?.get === 'function' ? ctx.get('configForms') : undefined
				if (live !== undefined) box.current = live
				return box.current
			} catch {
				return box.current
			}
		}

		const name = 'dsh-step-compact-client'
		// 只硬声明 slots；configForms 走可选依赖 —— 服务不在时不注册表单，tab 照常出现
		// （统计面板不依赖它），profile 也不会因为缺依赖而起不来。
		const inject = ['slots']

		function whenService(ctx, serviceName, install) {
			const live = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
			if (live !== undefined) {
				install(ctx, live)
				return
			}
			if (typeof ctx.inject !== 'function') return
			ctx.inject([serviceName], (scoped) => {
				const service = typeof scoped.get === 'function' ? scoped.get(serviceName) : scoped[serviceName]
				install(scoped, service)
			})
		}

		function apply(ctx) {
			ensureStyle()
			boxOf(ctx)
			const Tab = () => {
				const service = resolveConfigForms(ctx)
				return h('div', { className: 'dsc-page' }, [
					h(StatsCard, { key: 'stats' }),
					h(ParamsCard, { key: 'params', service }),
				])
			}
			const register = (scoped) => {
				if (typeof scoped?.slots?.register !== 'function') return
				// `label` 传函数：外壳每次投影都会重新读，将来接 locale 不用重注册。
				scoped.slots.inject(TAB_SLOT, () => scoped.slots.register({
					name: TAB_SLOT,
					id: TAB_ID,
					order: TAB_ORDER,
					label: () => TAB_LABEL,
				}, Tab))
			}
			if (typeof ctx.slots?.register === 'function') {
				register(ctx)
				return
			}
			whenService(ctx, 'slots', register)
		}

		exports.ParamsCard = ParamsCard
		exports.StatsCard = StatsCard
		exports.toEdits = toEdits
		exports.grouped = grouped
		exports.formatTokens = formatTokens
		exports.formatTime = formatTime
		exports.servedNamespace = servedNamespace
		exports.wrapController = wrapController
		exports.FIELDS = FIELDS
		exports.TAB_SLOT = TAB_SLOT
		exports.TAB_ID = TAB_ID
		exports.TAB_ORDER = TAB_ORDER
		exports.CONFIG_NAMESPACE = CONFIG_NAMESPACE
		exports.STATS_PATH = STATS_PATH
		exports.apply = apply
		exports.inject = inject
		exports.name = name
		return module.exports
	},
})