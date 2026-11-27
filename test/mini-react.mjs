/**
 * 最小的 React 垫片，只给 `client.js` 的单元测试用。
 *
 * 为什么自己写而不引 react：容器里既没有 `react` 也没有 `react-dom`
 * （`/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules` 里两者都没有），
 * 而客户端 bundle 里能 `require('react')` 是因为外壳在浏览器里播种了模块表。
 * 所以测试侧提供一个同步渲染、按「树内位置」保存 hook 状态的近似实现：
 * 树形在每个状态下都是稳定的，位置即身份，足够覆盖本次要验的渲染逻辑。
 *
 * 语义对齐点（与真 React 一致的部分）：
 * - `useState` 的 setter 接受函数式更新，值不变则不重渲染；
 * - `useSyncExternalStore` 的 getSnapshot 在渲染期调用，subscribe 只订阅一次；
 * - `useEffect` 在整棵树渲染完后跑，deps 浅比较，变化时先跑旧 cleanup；
 * - 渲染结束后若有 setState，自动再跑一轮（有上限，防止死循环）。
 */

export function createHarness() {
	/** 树内位置 → hook 槽位列表。位置用「子节点下标链」表示。 */
	const slots = new Map()
	/** 本次渲染里各组件用到的 hook 游标；渲染开始前重置。 */
	let cursors = new Map()
	/** 渲染结束后要跑的 effect 任务（含上一轮留下的跳过判定）。 */
	let pendingEffects = []
	let dirty = false
	let root = null
	let renders = 0
	const timers = new Map()
	let nextTimerId = 1

	function scheduleRerender() {
		dirty = true
	}

	function useSlots(key) {
		let list = slots.get(key)
		if (list === undefined) {
			list = []
			slots.set(key, list)
		}
		const index = cursors.get(key) ?? 0
		cursors.set(key, index + 1)
		return { list, index }
	}

	function sameDeps(next, previous) {
		if (!Array.isArray(previous)) return false
		if (!Array.isArray(next)) return false
		if (next.length !== previous.length) return false
		for (let index = 0; index < next.length; index += 1) {
			if (!Object.is(next[index], previous[index])) return false
		}
		return true
	}

	const react = {
		createElement(type, props, ...children) {
			const merged = { ...(props ?? {}) }
			if (children.length === 1) merged.children = children[0]
			else if (children.length > 1) merged.children = children
			return { type, props: merged }
		},
		useState(initial) {
			const key = cursors.get('__component__')
			const { list, index } = useSlots(key)
			if (list[index] === undefined) list[index] = { value: typeof initial === 'function' ? initial() : initial }
			const slot = list[index]
			const setState = (next) => {
				const value = typeof next === 'function' ? next(slot.value) : next
				if (Object.is(value, slot.value)) return
				slot.value = value
				scheduleRerender()
			}
			return [slot.value, setState]
		},
		useRef(initial) {
			const key = cursors.get('__component__')
			const { list, index } = useSlots(key)
			if (list[index] === undefined) list[index] = { value: { current: initial } }
			return list[index].value
		},
		useMemo(factory, deps) {
			const key = cursors.get('__component__')
			const { list, index } = useSlots(key)
			const slot = list[index]
			if (slot === undefined || !sameDeps(deps, slot.deps)) {
				const value = factory()
				list[index] = { value, deps }
				return value
			}
			return slot.value
		},
		useEffect(effect, deps) {
			const key = cursors.get('__component__')
			const { list, index } = useSlots(key)
			const previous = list[index]
			if (previous !== undefined && sameDeps(deps, previous.deps)) return
			const slot = { deps, cleanup: previous?.cleanup }
			list[index] = slot
			pendingEffects.push(() => {
				if (typeof slot.cleanup === 'function') slot.cleanup()
				const cleanup = effect()
				slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
			})
		},
		useSyncExternalStore(subscribe, getSnapshot) {
			const key = cursors.get('__component__')
			const { list, index } = useSlots(key)
			if (list[index] === undefined) {
				const slot = { unsubscribe: undefined }
				list[index] = slot
				slot.unsubscribe = subscribe(() => scheduleRerender())
			}
			return getSnapshot()
		},
	}

	const jsxRuntime = {
		jsx(type, props) {
			return { type, props: props ?? {} }
		},
		jsxs(type, props) {
			return { type, props: props ?? {} }
		},
	}

	/**
	 * 渲染一个节点。
	 * @param node - createElement 产物 / 字符串 / 数字 / 数组 / null。
	 * @param path - 树内位置（`''` 为根）。
	 * @param trail - 组件名链，只为报错时看得懂。
	 */
	function render(node, path, trail) {
		if (node === null || node === undefined || typeof node === 'boolean') return null
		if (Array.isArray(node)) {
			const children = node.map((child, index) => render(child, `${path}.${index}`, trail))
			return { children: children.filter((child) => child !== null) }
		}
		if (typeof node === 'string' || typeof node === 'number') {
			return { text: String(node), raw: true }
		}
		if (typeof node.type === 'function') {
			const label = node.type.name === '' ? 'anonymous' : node.type.name
			const outer = cursors.get('__component__')
			cursors.set('__component__', path)
			let output
			try {
				output = node.type({ ...node.props })
			} finally {
				if (outer === undefined) cursors.delete('__component__')
				else cursors.set('__component__', outer)
			}
			return render(output, path, `${trail}/${label}`)
		}
		const renderedChildren = []
		const source = node.props?.children
		// 纯文本子节点留在 props 上（collectText 直接读），不再进 children 数组，
		// 否则同一段文本会被数两次。
		const primitive = typeof source === 'string' || typeof source === 'number'
		if (source !== undefined && !primitive) {
			const list = Array.isArray(source) ? source : [source]
			for (let index = 0; index < list.length; index += 1) {
				const child = render(list[index], `${path}.${index}`, trail)
				if (child !== null) renderedChildren.push(child)
			}
		}
		const flatText = renderedChildren.map((child) => child.text ?? '').join('')
		return {
			type: node.type,
			props: node.props,
			children: renderedChildren,
			text: flatText,
			raw: false,
		}
	}

	function collectText(tree) {
		if (tree === null) return ''
		if (tree.raw === true) return tree.text
		const own = tree.props?.children
		const direct = typeof own === 'string' || typeof own === 'number' ? String(own) : ''
		return `${direct}${(tree.children ?? []).map((child) => collectText(child)).join('')}`
	}

	/** 深度优先找第一个匹配谓词的宿主/组件节点。 */
	function find(tree, predicate) {
		if (tree === null || tree.raw === true) return null
		if (predicate(tree) === true) return tree
		for (const child of tree.children ?? []) {
			const hit = find(child, predicate)
			if (hit !== null) return hit
		}
		return null
	}

	/** 找所有匹配的节点。 */
	function findAll(tree, predicate, out = []) {
		if (tree === null || tree.raw === true) return out
		if (predicate(tree) === true) out.push(tree)
		for (const child of tree.children ?? []) findAll(child, predicate, out)
		return out
	}

	let current = null

	function renderPass() {
		cursors = new Map()
		pendingEffects = []
		dirty = false
		renders += 1
		current = render(root, '', '')
		const tasks = pendingEffects
		pendingEffects = []
		for (const task of tasks) task()
	}

	/** 挂载并跑第一轮渲染 + effect，直到状态稳定。 */
	function mount(element) {
		root = element
		slots.clear()
		for (let round = 0; round < 40; round += 1) {
			renderPass()
			if (!dirty) return current
		}
		throw new Error(`渲染没有收敛（提交 ${renders} 次仍有 setState）`)
	}

	/** 触发重渲染（模拟外部 SetState / 点击后），直到稳定。 */
	function flush() {
		for (let round = 0; round < 40; round += 1) {
			renderPass()
			if (!dirty) return current
		}
		throw new Error(`渲染没有收敛（提交 ${renders} 次仍有 setState）`)
	}

	const document = {
		styles: [],
		selectors: new Set(),
		querySelector(selector) {
			return this.selectors.has(selector) ? { selector } : null
		},
		createElement(tag) {
			const element = {
				tag,
				attributes: {},
				textContent: '',
				setAttribute(name, value) {
					this.attributes[name] = value
				},
			}
			return element
		},
		head: {
			appendChild(element) {
				document.styles.push(element)
				const key = Object.entries(element.attributes).map(([name, value]) => `${name}="${value}"`).join(',')
				document.selectors.add(`style[${key}]`)
			},
		},
	}

	const fakeSetTimeout = (callback, delay) => {
		const id = nextTimerId
		nextTimerId += 1
		timers.set(id, { callback, delay })
		return id
	}
	const fakeClearTimeout = (id) => {
		timers.delete(id)
	}

	return {
		react,
		jsxRuntime,
		document,
		collectText,
		find,
		findAll,
		mount,
		flush,
		setTimeout: fakeSetTimeout,
		clearTimeout: fakeClearTimeout,
		/** 手动触发排队中的定时器（模拟 2s 轮询）。 */
		fireTimers() {
			const queued = [...timers.entries()]
			timers.clear()
			for (const [, timer] of queued) timer.callback()
			return queued.length
		},
		get pendingTimerCount() {
			return timers.size
		},
		get renders() {
			return renders
		},
		get tree() {
			return current
		},
	}
}