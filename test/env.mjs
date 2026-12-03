/**
 * 测试用的环境探测：把「这台机器上的 DSH 装在哪」集中到一处。
 *
 * 为什么单独一个模块：测试原本把 `/dsh-home` 和
 * `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules` 写死在断言里，
 * 换台机器（或换个 DSH_HOME、用 nvm 装的 node）就跑不了，而且失败原因看起来
 * 像是插件本身坏了。现在所有路径都从这里解析，找不到就当作「本机没有安装」
 * 跳过对应断言，而不是误报失败。
 *
 * 解析顺序（先命中先生效）：
 *   1. 显式覆盖：`DSH_HOME` / `DSH_SCHEMASTERY` / `DSH_BIN`
 *   2. `$DSH_HOME`（默认 `~/.dsh`）下的 profile 依赖
 *   3. 全局 npm 前缀（`dsh` 全局安装时依赖在它自己的 node_modules 里）
 *
 * 每个函数都只回答「有没有」，不做任何安装动作。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 本机路径覆盖放在独立文件里，不进版本控制：`test/env.local`。
 *
 * 内容就是三行键值（`DSH_HOME=` / `DSH_SCHEMASTERY=` / `DSH_BIN=`），格式与 `.env` 相同，
 * 由 Node 自带的 `process.loadEnvFile` 读取（Node ≥ 20.12）。文件不存在就跳过，
 * 于是干净机器/CI 上什么都不用配，探测会自动跑默认顺序。
 * 模板见 `test/env.local.example`。
 */
const envLocalPath = join(dirname(fileURLToPath(import.meta.url)), 'env.local')
if (existsSync(envLocalPath)) {
	try {
		process.loadEnvFile?.(envLocalPath)
	} catch {
		// 老版本 Node 没有 loadEnvFile：忽略该文件，继续走默认探测
	}
}

/** DSH 的 home 目录；与插件运行期 `lib/stats.js:cachePath` 的口径一致。 */
export const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')

/** 候选的 profile 目录：web 是默认带 settings/connection 的那个。 */
const profileNames = ['web', 'headless', 'sdk', 'acp']

/** 全局 npm 前缀下的 dsh 安装目录（`npm i -g @deepseek-ai/dsh` 的落点）。 */
function globalDshRoots() {
	const roots = []
	try {
		const prefix = execFileSync('npm', ['prefix', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
		if (prefix) roots.push(join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
	} catch {
		// 没有 npm / 超时：忽略这条路，下面还有 $PATH 推导
	}
	// `dsh` 可执行文件在 <prefix>/bin/dsh，真实包在 <prefix>/lib/node_modules/...
	const fromPath = process.env.DSH_BIN
	if (fromPath && existsSync(fromPath)) {
		roots.push(join(dirname(dirname(fromPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
	}
	return roots.filter((path) => existsSync(path))
}

/** `@deepseek-ai/schemastery` 的全部候选安装位置。 */
export function schemasteryCandidates() {
	const explicit = process.env.DSH_SCHEMASTERY
	const list = explicit ? [explicit] : []
	for (const name of profileNames) list.push(join(dshHome, 'profiles', name, 'node_modules', '@deepseek-ai', 'schemastery'))
	for (const root of globalDshRoots()) list.push(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))
	return list
}

/** 找到第一份真实安装的 schemastery；不存在返回 `undefined`（调用方应跳过断言）。 */
export function findSchemastery() {
	return schemasteryCandidates().find((path) => existsSync(join(path, 'package.json')))
}

/** 找到真实的 `dsh` 可执行文件；不存在返回 `undefined`。 */
export function findDshBin() {
	const explicit = process.env.DSH_BIN
	if (explicit && existsSync(explicit)) return explicit
	// 直接按 $PATH 找文件，不经过 shell（避免把参数拼进命令行）
	const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh']
	for (const dir of (process.env.PATH ?? '').split(delimiter)) {
		if (!dir) continue
		for (const name of names) {
			const candidate = join(dir, name)
			if (existsSync(candidate)) return candidate
		}
	}
	return undefined
}

/** 供 README 与失败信息引用的「我都找过哪些位置」。 */
export function describeSearched() {
	return {
		dshHome,
		schemastery: schemasteryCandidates(),
		dshBin: findDshBin(),
	}
}