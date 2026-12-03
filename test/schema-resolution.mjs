/**
 * `Config` 的 schemastery 解析回归测试（0.4.0 的线上故障）。
 *
 * 背景：0.4.0 只在 CJS 路径上 `createRequire(...)('@deepseek-ai/schemastery')`，而
 * schemastery 的 CJS 入口会 `require()` ESM-only 的 `@deepseek-ai/cosmokit`，启动期并发
 * 加载时 Node 抛 `ERR_REQUIRE_ESM_RACE_CONDITION`，于是 `Config` 变成 undefined、Loader
 * 状态 `absent`、**GUI 里没有任何参数配置入口**。改成 ESM 动态 import 优先后必须锁住：
 *
 * 1. 拿得到真实的 schemastery 时，`Config` 是函数，且 `~standard.vendor === 'schemastery'`
 *    （Loader 判定 volatile / 原生 schema 就靠这个标记），并且真的能填默认值；
 * 2. 拿不到时（`link:` 安装形态、源码目录没有 node_modules）不抛错、`Config` 为 undefined
 *    —— 降级成「无 schema」必须比「插件加载失败」优先。
 *
 * schemastery 从 profile 或 dsh 安装目录里取真实的那一份；都找不到就跳过（不误报失败）。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, copyFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describeSearched, findSchemastery, schemasteryCandidates } from './env.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

/** cosmokit 的 volatile 引用协议（`Symbol.for`，跨 ESM/CJS 副本稳定），与 index.js 同款判断。 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const isVolatile = (value) => typeof value === 'object' && value !== null && VOLATILE_WRITE in value && typeof value.get === 'function'

let failed = 0
const check = (label, ok, detail) => {
	if (ok) console.log(`PASS  ${label}`)
	else {
		failed++
		console.log(`FAIL  ${label}  ${detail ?? ''}`)
	}
}

const candidates = schemasteryCandidates()
const realSchemastery = findSchemastery()

/**
 * 造一个「插件已装到这里」的沙箱：拷贝本仓库的 index.js + 最小 package.json，
 * 需要时把真实的 schemastery 软链进它自己的 node_modules（= 正规安装时的解析结果）。
 * 有/无 schema 两种情形用**各自独立的目录**：Node 的 ESM 解析结果按父模块缓存，
 * 同一目录里「先失败、后补 symlink、再 import」拿到的还是第一次的结果。
 */
const sandboxes = []
function makeSandbox({ withSchema, tag }) {
	const dir = mkdtempSync(join(tmpdir(), `step-compact-${tag}-`))
	sandboxes.push(dir)
	const pluginDir = join(dir, 'dsh-step-compact')
	mkdirSync(join(pluginDir, 'node_modules', '@deepseek-ai'), { recursive: true })
	copyFileSync(join(root, 'index.js'), join(pluginDir, 'index.js'))
	// 插件现在有 `lib/` 子模块（历史收益统计），沙箱必须把它一起复制：漏了就会
	// 在 import 阶段 ERR_MODULE_NOT_FOUND，而不是走到要验的 schema 分支。
	mkdirSync(join(pluginDir, 'lib'), { recursive: true })
	for (const name of readdirSync(join(root, 'lib'))) copyFileSync(join(root, 'lib', name), join(pluginDir, 'lib', name))
	writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-step-compact', type: 'module', main: 'index.js' }))
	if (withSchema) symlinkSync(realSchemastery, join(pluginDir, 'node_modules', '@deepseek-ai', 'schemastery'), 'dir')
	return { pluginDir, url: pathToFileURL(join(pluginDir, 'index.js')).href }
}

try {
	// 1) 没有 schemastery：降级，不抛错
	const degraded = await import(makeSandbox({ withSchema: false, tag: 'noschema' }).url)
	check('解析不到 schemastery 时 Config 降级为 undefined', degraded.Config === undefined, `Config=${typeof degraded.Config}`)
	check('降级时 apply 依然导出', typeof degraded.apply === 'function')

	if (realSchemastery === undefined) {
		console.log(`SKIP  schemastery 不存在于 ${candidates.join(' / ')}，跳过「拿得到时是合法 schema」的断言`)
		console.log(`      提示: 用 DSH_SCHEMASTERY=/path/to/@deepseek-ai/schemastery 显式指定，或 DSH_HOME=<dir> 指向已安装的 profile`)
		console.log(`      探测结果: ${JSON.stringify(describeSearched())}`)
	} else {
		// 2) 把真实那一份放进插件自己的 node_modules（正规安装时的解析结果）
		const withSchema = await import(makeSandbox({ withSchema: true, tag: 'schema' }).url)
		check('ESM 解析到 schemastery 时 Config 是函数', typeof withSchema.Config === 'function', `Config=${typeof withSchema.Config} (real=${realSchemastery})`)
		const vendor = withSchema.Config?.['~standard']?.vendor
		check('schema 带 schemastery 原生标记（Loader 靠它判定）', vendor === 'schemastery', `vendor=${JSON.stringify(vendor)}`)
		const filled = typeof withSchema.Config === 'function' ? withSchema.Config({}) : undefined
		// `.volatile()` 字段解析出来是 cosmokit 的引用对象（`{ get }` + 全局符号），插件里
		// `isVolatileRef` 认的就是它；非 volatile 字段是字面值。两个都验，等于把「volatile
		// 协议仍然是这个形状」也钉住了。
		const read = (value) => (value?.[VOLATILE_WRITE] !== undefined && typeof value.get === 'function' ? value.get() : value)
		check(
			'schema 能填默认值（DEFAULT_CONFIG 的 11 个键）',
			filled !== undefined && read(filled.compactAtTokens) === 100000 && read(filled.retainTokens) === 40000 && read(filled.logLevel) === 'info' && filled.hookPreStep === true,
			JSON.stringify(filled),
		)
		check(
			'volatile 字段仍是引用对象（热改靠它）',
			filled !== undefined && isVolatile(filled.compactAtTokens) && isVolatile(filled.minIntervalMs) && !isVolatile(filled.hookPreStep),
			`compactAtTokens=${JSON.stringify(filled?.compactAtTokens)}, hookPreStep=${JSON.stringify(filled?.hookPreStep)}`,
		)
		check(
			'切模型压缩两个键有默认值且在 schema 里（否则设置页看不到）',
			filled !== undefined && read(filled.compactOnModelSwitch) === true && read(filled.switchRetainTokens) === 8000 && isVolatile(filled.compactOnModelSwitch) && isVolatile(filled.switchRetainTokens),
			`compactOnModelSwitch=${JSON.stringify(filled?.compactOnModelSwitch)}, switchRetainTokens=${JSON.stringify(filled?.switchRetainTokens)}`,
		)
		check('compactOnModelSwitch 非布尔被 schema 拒绝', (() => {
			if (typeof withSchema.Config !== 'function') return false
			try {
				withSchema.Config({ compactOnModelSwitch: 'yes' })
				return false
			} catch {
				return true
			}
		})())
		check('schema 值非法时抛错（校验真的生效）', (() => {
			if (typeof withSchema.Config !== 'function') return false
			try {
				withSchema.Config({ compactAtTokens: -1 })
				return false
			} catch {
				return true
			}
		})())
	}
} finally {
	for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
