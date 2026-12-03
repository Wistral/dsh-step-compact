# Development

English | [中文](development.zh-CN.md)

Everything here runs without a browser, a network, or credentials — except the optional smoke tests
that boot a real `dsh` process against an isolated `$DSH_HOME`.

## Test suites

```bash
npm test        # all four suites
node test/mock.mjs               # 62 assertions: plugin logic against a fake ctx + fake engine
node test/stats.mjs              # 54 assertions: savings folding, cache and scan state machine
node test/schema-resolution.mjs  # 9 assertions: schemastery resolution and degradation
node test/client.mjs             # 114 assertions: the browser half, rendered headlessly
```

What each one pins:

- **`test/mock.mjs`** — the system header never enters the range; the tail accumulates by token; the
  cut point never splits a tool pair; returns `null` when there is nothing to compact; returns
  `undefined` when the priced node list disagrees with the surface; no compaction on a step with
  inbound messages; compaction on a continuation step that crosses; no back-to-back compaction;
  fallback to `compactIfNeeded` when `compactRegion` is rejected; an error when
  `retainTokens > compactAtTokens / 2`; the two hooks can be disabled independently;
  `skipInboundSteps: false` compacts on the crossing step; `trigger` is passed through; custom and
  empty `tooEarlyPattern`; `logLevel: 'silent'` prints nothing; `.volatile()` references are
  dereferenced and hot changes take effect immediately; an illegal hot change is clamped with one
  warning. The fake ctx carries a `logger`, which also pins "log through `ctx.logger`, not `console`".
- **`test/stats.mjs`** — `shadowedTokenCount` summation; `turn === null` recorded as manual; `prune`
  counted separately from full compactions; unchanged logs skipped by `revision`; an empty read does
  not zero existing totals; non-consecutive logs trigger a full rescan; a corrupt log counts in
  `failed` without taking the report down; deleted sessions drop out of the cache; the route still
  answers without a persistence service; the route returns `{ok:true}` with `no-store`; `?refresh=1`
  is accepted; an invalid request URL does not throw.
- **`test/schema-resolution.mjs`** — two independent sandboxes, each holding a copy of this plugin's
  `index.js`. One gets no schemastery (assert `Config === undefined` and no throw — the degradation
  path); one gets the real package symlinked in (assert `Config` is a function,
  `~standard.vendor === 'schemastery'`, all 11 defaults filled, volatile fields still
  `{ get, [symbol] }` references, invalid values throw). The sandboxes must be separate: Node caches
  ESM resolution per parent module, so "fail first, symlink, import again" returns the first result.
- **`test/client.mjs`** — renders the whole settings page through a hand-written mini React host
  (`test/mini-react.mjs` provides `jsx` / `jsxs` / `useState` / `useSyncExternalStore` equivalents,
  because DSH's install tree ships neither `react` nor `react-dom`) and asserts the text: tab
  registration, `toEdits` `set`/`unset` folding (including minutes × 60000), the formatters,
  `wrapController` turning `mutate → false` into an error, the out-of-range hint, draft clearing after
  save, `500` / network error / `scan.running` polling / refresh button hitting `?refresh=1`,
  read-only degradation without `configForms`, and no registration when `slots` is missing. It also
  pins the host side: the route shape `{path, methods:['GET'], requestBody:'buffered'}`,
  `settings.configure` called exactly once with `{auto:false}` and the **parent** fiber, and both the
  route and the presentation removed on dispose.

## Where the tests find DSH

`test/env.mjs` resolves installation paths in one place, in this order:

1. explicit overrides — `DSH_HOME`, `DSH_SCHEMASTERY`, `DSH_BIN`;
2. `$DSH_HOME` (default `~/.dsh`) profile dependencies for `web` / `headless` / `sdk` / `acp`;
3. the global npm prefix's `@deepseek-ai/dsh/node_modules`.

If no real `schemastery` is found, the schema suite prints the locations it searched and **skips** the
"valid schema" assertions instead of failing — a machine without DSH installed must not look like a
broken plugin. Nothing here hardcodes `/dsh-home` or a specific node installation.

```bash
# how the probe sees this machine
node -e "import('./test/env.mjs').then(m => console.log(m.describeSearched()))"
```

## Never insert the same id twice

This is the trap the first version fell into, at the cost of a profile that would not boot:

```
Error: dsh: plugin tree failed to load: failed to apply loader entry include
(cordis:include): duplicate loader entry id: step-compact
TypeError: duplicate loader entry id: step-compact
    at EntryGroup.update (cordis-plugin-loader/lib/index.js:91)
```

The loader indexes entries by id; two layers each contributing a `step-compact` row collide. Worse,
`dsh --profile web --dump-config` does **not** catch it — it prints the composition, exits 0, and even
shows both rows. The real check happens in `EntryTree.update` during boot.

| Package layer | Another layer | Result |
|---|---|---|
| `insert` | `insert` same id | boot fails: `duplicate loader entry id` |
| `insert` | id-targeted `config` override | single row, override applies |
| `[]` | `insert` | single row, but the package layer declares nothing |
| `[]` | id-targeted `config` override | `patch: entry "step-compact" not found` (no row to target) |

So: **declare the row once in the package, and only override config elsewhere.**

## Smoke test against an isolated home

Never experiment against the production profile. Isolate a home and use `headless`. **Install from a
tarball** so the profile's `node_modules` can resolve schemastery (schema active); swap in a `link:` to
reproduce the "no schema" path.

```bash
H=/tmp/sc-home
rm -rf "$H"; mkdir -p "$H/profiles/headless/node_modules"
npm pack                                    # -> dsh-step-compact-0.7.0.tgz
tar -xzf dsh-step-compact-0.7.0.tgz
mv package "$H/profiles/headless/node_modules/dsh-step-compact"
mkdir -p "$H/profiles/headless/node_modules/@deepseek-ai"
SCHEMA=$(node -e "import('./test/env.mjs').then(m => console.log(m.findSchemastery() ?? ''))")
[ -n "$SCHEMA" ] && ln -s "$SCHEMA" "$H/profiles/headless/node_modules/@deepseek-ai/schemastery"
cat > "$H/profiles/headless/package.json" <<'JSON'
{ "name": "dsh-profile-headless", "private": true,
  "dependencies": { "dsh-step-compact": "file:/path/to/dsh-step-compact-0.7.0.tgz" },
  "dsh": { "profile": { "bundles": [ "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-step-compact" ] } } }
JSON
# config override only; the mount row is declared by the package's cordis.patch.yml
cat > "$H/profiles/headless/cordis.patch.yml" <<'YML'
- id: step-compact
  config: { compactAtTokens: 5000, retainTokens: 200, minIntervalMs: 0, logLevel: info }
- id: permission
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    presets:
      danger-full-access: { sandbox: danger-full-access, approval: never }
    defaultPreset: danger-full-access
YML
DSH_HOME="$H" dsh --profile headless --dump-config | grep -A4 step-compact  # exactly one row, no "not found"
DSH_HOME="$H" dsh --profile headless "run a few bash commands and paste the output"
```

**Prove the schema is really attached to the loader** (no credentials, no turn needed): set an
illegal value and start. The loader rejects the row before activation, and it only reports a field
path when it *did* resolve `Config` — so this output doubles as proof that "tarball install → schema
active":

```bash
# set the step-compact row to config: { compactAtTokens: 'abc' }
DSH_HOME="$H" dsh --profile headless "say hi"
# dsh: warning: 1 entry did not activate
# step-compact (dsh-step-compact): ValidationError: invalid config:
#   - $.compactAtTokens expected number but got abc (at compactAtTokens)
```

Threshold at 5K is only to trigger within a few dozen steps — watch the behaviour in the log, not the
compaction quality:

- `armed at agent/pre-step (per-step) + agent/turn-stopping (fallback): … schema=present` — loaded,
  configured, schema present;
- `[pre-step] context=… >= …; compacting` — the per-step hook really runs inside turns;
- `bounded range a-b rejected (…); falling back` — the self-selected range reached the engine and was
  rejected;
- `[pre-step] context … → condensed a-b` — compacted with the **self-selected** range (`a` differs
  from what the engine would pick with `retainTokens=0`).

`headless` has no `agentPresets`, so it goes through the host-level `ctx.compaction` fallback path;
the `web` profile goes through the preset-scoped path. Both paths exist in the code.

Note that `headless` stops at `dsh: MISSING_CREDENTIAL: …` when no credentials are available and
prints **no plugin info logs** (the agent loop has not started). In that case the only signals are
`--dump-config` and the `ValidationError` above.

## Settings page and stats endpoint, end to end

The `headless` setup cannot exercise the browser half (no `slots` / `connection` there). Copy the
plugin **as-is** into a `web` profile sandbox and boot `dsh web`:

```bash
SB=/tmp/sc-web-home
cp -a "$DSH_HOME/profiles/web" "$SB/profiles/web"      # includes .npmrc / pnpm-workspace.yaml / pnpm-lock.yaml
# copy the repo's index.js client.js package.json cordis.patch.yml lib/ over
#   "$SB/profiles/web/node_modules/dsh-step-compact/"
DSH_HOME="$SB" dsh web --port 3099 --no-open
```

Three readings (this container has no browser automation, so only the host assembly and the endpoint
contents are verified):

```bash
# 1) the client bundle is in the boot manifest and sits after its two inject packages
curl -s -b jar "http://127.0.0.1:3099/" | grep -o '"id":"dsh-step-compact"[^}]*}'
#   {"id":"dsh-step-compact","url":"plugins/??dsh-step-compact/client.js&rev=…",
#    "inject":["@deepseek-ai/dsh-client-ui-settings-plugins","@deepseek-ai/dsh-client-ui-settings"]}

# 2) the stats endpoint is really mounted on connection.fetch (the /api carrier handles the cookie)
curl -s -b jar "http://127.0.0.1:3099/api/step-compact/stats" | jq .totals

# 3) the settings tab (host-side inspect, no browser needed)
#    cordis_inspect_query platform=client provider=Slots method=listSubTree root=settings.plugins.tab
```

Measured with six real historical logs in the sandbox, five of which contain compactions:

```json
{"compactions":6,"attempts":6,"failures":0,"manual":0,"automatic":6,
 "tokensSaved":244612,"tokensPruned":0,"prunes":0,"summaryTokens":489552,
 "sessionsAffected":5,"sessionsScanned":6,"lastAt":1795012493309,"averageTokensSaved":40769}
```

The first `?refresh=1` read six logs in 0.21 s; the second took 0.04 s (revision hit, everything
skipped). The served bundle is byte-identical to the source file except for one appended
`sourceMappingURL` comment — that is the shortest evidence that the *client* code is served rather
than a stale cached file.

## Schema viability in a real install layout

In a layout that has `node_modules`, verify the schema itself (`.volatile()` fields are cosmokit
reference objects at runtime and must be read with `.get()`):

```bash
SCHEMA=$(node -e "import('./test/env.mjs').then(m => console.log(m.findSchemastery() ?? ''))")
T=/tmp/sc-schema-probe
mkdir -p "$T/node_modules/@deepseek-ai" "$T/node_modules/dsh-step-compact"
ln -s "$SCHEMA" "$T/node_modules/@deepseek-ai/schemastery"
cp index.js "$T/node_modules/dsh-step-compact/"
node --input-type=module -e "
const { Config } = await import('$T/node_modules/dsh-step-compact/index.js')
console.log(typeof Config, Config['~standard'].vendor)
for (const c of [{compactAtTokens:'x'}, {logLevel:'nope'}, {trigger:'nope'}, {minIntervalMs:-1}])
  console.log(JSON.stringify(c), '->', Config['~standard'].validate(c).issues?.[0]?.message)
// Only keys that are read on every use should be volatile. The two hook switches must be false,
// otherwise a hot change would be treated as pure-volatile: reference rewritten, apply not re-run,
// neither effective nor reported.
for (const k of Object.keys(Config.dict)) console.log(k, Config.dict[k].meta?.volatile === true)
"
```

Expected (`vendor: schemastery`): `compactAtTokens` / `retainTokens` / `minIntervalMs` / `trigger` /
`skipInboundSteps` / `logLevel` / `tooEarlyPattern` / `compactOnModelSwitch` / `switchRetainTokens` are
`true`; `hookPreStep` / `hookTurnStopping` are `false`.

## End-to-end reproduction of the 0.4.0 schema incident

To see the Loader's real verdict you must go through the **same CLI boot path as production**, not
`import()`. Copy a home into a sandbox, temporarily append a diagnostic block to the plugin file that
writes `diag.json`, then:

```bash
DSH_HOME=/tmp/sc2b/home timeout 70 dsh --profile web --port 3099 --no-open
```

Running 0.4.0 and 0.5.0 in the same sandbox produced:

```json
// 0.4.0 (CJS only)
{"configExport":"undefined"}                      // -> Loader records absent -> no config UI at all
// 0.5.0 (ESM first)
{"configExport":"function","vendor":"schemastery","filled":{"compactAtTokens":100000,"logLevel":"info"}}
```

The 0.4.0 failure text was captured by the same block (`tries[0].code`):
`ERR_REQUIRE_ESM_RACE_CONDITION ... cosmokit/lib/index.js because it is not yet fully loaded`, while
the ESM path simultaneously reported `ok: true, object: "function"`. The sandbox runs the full
profile, so disable `session-sync` in the patch layer first — otherwise it reads and writes real
sessions.