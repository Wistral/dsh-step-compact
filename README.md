# dsh-step-compact

A [DeepSeek Harness](https://github.com/deepseek-ai/dsh) host plugin that compacts the conversation
context when its **current length** crosses a threshold you set — measured on every agent step, not
once per turn, and with the tail of the conversation kept verbatim.

English | [中文](README.zh-CN.md)

## Why this exists

Harness ships `compaction-basic`, which compacts when the context reaches a fraction of the model
window (80% by default). That is the right safety net, but it is a poor spending policy:

- **Long turns blow past it.** A single turn can run hundreds of tool calls; with a 1M-token window
  the built-in backend only acts at ~800K. Everything below that is sent at full price.
- **Cumulative-token quotas misfire.** An earlier version of this plugin compacted every time the
  session's *cumulative* usage crossed another N tokens. Cumulative usage only grows, so that is a
  hard quota — it re-compacts history that was already summarized. It produced one summary call per
  step on real sessions. Context length, by contrast, falls after a compaction and self-limits.
- **The engine's own range keeps almost nothing.** `compactIfNeeded` compacts with `retainTokens=0`,
  i.e. only the last surface node survives. The agent then forgets the files it just read and
  re-reads them: one observed session read the same 212 KB document 240 times.

This plugin replaces the trigger with an absolute context-length threshold, picks the compaction
range itself so a configurable tail survives, and adds one more trigger: compact *before* a request
is sent to a different provider, because prefix caches do not cross provider boundaries.

## How it works

- **Trigger**: `ctx.tokenMeter.measure(session).totalTokens` (provider-reported, cache reads
  included), falling back to the `contextPressure` projection when no token meter is available.
- **Two hook points**: `agent/pre-step` is the workhorse (it catches growth *inside* a turn);
  `agent/turn-stopping` is the fallback for whatever crosses the line after the last step.
- **Re-arm by cycle, not by dropping below the threshold**: after a compaction the plugin records
  the observed length as a baseline and waits for one more compaction cycle
  (`compactAtTokens - retainTokens`, floored at 10% of the threshold) before it will compact again.
  A session that cannot be compacted below the threshold still retries once per cycle instead of
  deadlocking.
- **Self-selected range**: keep at least `retainTokens` of the tail verbatim, never split an
  assistant tool call from its result, never touch the system node. Falls back to the engine's own
  choice if the surface and the priced node list disagree.
- **Model-switch compaction** (`compactOnModelSwitch`): before a request is dispatched, compare the
  `(provider, model)` pair with the previous one and compact first with a shorter tail. Same-provider
  model changes count too — the cache key includes the model.
- **Everything is configurable at runtime**: 11 config keys, 9 of them hot-reloadable; the other two
  decide whether hooks are registered at all, so changing them reloads the plugin row (still no
  process restart). A built-in settings tab renders the form and the savings report.

## Quick start

```bash
# from a tarball (recommended: the profile's node_modules can resolve schemastery, so the
# settings page and config validation are available)
npm pack
dsh plugin --profile web add file:./dsh-step-compact-0.7.0.tgz

# from a source checkout (no node_modules -> schema degrades to "absent"; behaviour is identical,
# the settings page just has no fields)
dsh plugin --profile web add link:/path/to/dsh-step-compact
```

The command writes the dependency into `profiles/web/package.json` and appends the package to
`dsh.profile.bundles`. The mount row itself is declared exactly once, in the package's own
`cordis.patch.yml` — see [the duplicate-id trap](docs/development.md#never-insert-the-same-id-twice)
before you add a second declaration.

Tune it from any patch layer that targets the row by id (the home layer is convenient and applies
live):

```yaml
# $DSH_HOME/cordis.patch.yml
- id: step-compact
  config:
    compactAtTokens: 60000
    retainTokens: 20000
    logLevel: warn
```

A patch **replaces the whole config block** — there is no deep merge. Keys you omit fall back to
the schema defaults, but keep `retainTokens ≤ compactAtTokens / 2` in view: the plugin validates
that at load time and refuses to activate the row (loudly) if you break it.

Restart `dsh web` only for bundle-level changes (adding/removing the package, editing plugin code).
Config-only patches apply without a restart.

## Configuration

All 11 keys are declared in `index.js` as `export const Config`, so the loader validates and
defaults them before activation. Defaults live in exactly one place, `DEFAULT_CONFIG`.

| Key | Default | Meaning | Hot-reload |
|---|---|---|---|
| `compactAtTokens` | `100000` | Compact when the context length reaches this value | yes |
| `retainTokens` | `40000` | Tail tokens kept verbatim (accumulated backwards from the surface end) | yes |
| `minIntervalMs` | `60000` | Minimum gap between two *attempts* on the same session | yes |
| `trigger` | `'context-overflow'` | Trigger reported when falling back to `compactIfNeeded` (`'context-overflow'` \| `'pressure'`) | yes |
| `skipInboundSteps` | `true` | Skip the step that carries an inbound user message (see below) | yes |
| `logLevel` | `'info'` | `'silent'` \| `'warn'` \| `'info'` | yes |
| `tooEarlyPattern` | `'not smaller than the shadowed'` | Case-insensitive substring that marks the engine's "too early" rejection; empty string disables the special case | yes |
| `compactOnModelSwitch` | `true` | Compact before dispatching to a different `(provider, model)` | yes |
| `switchRetainTokens` | `8000` | Shorter tail used for model-switch compaction | yes |
| `hookPreStep` | `true` | Register the `agent/pre-step` hook | row reload |
| `hookTurnStopping` | `true` | Register the `agent/turn-stopping` hook | row reload |

The nine hot-reloadable keys are `.volatile()`: the loader rewrites the live reference without
re-running `apply`. The two hook switches are deliberately **not** volatile — they are read while
`apply` registers hooks, so a pure-volatile change would be a silent no-op that neither takes effect
nor reports an error. Marking them non-volatile makes the loader reload the row instead.

`skipInboundSteps` defaults to `true` because `agent/pre-step` runs *before* the user message is
appended to the session. Compact there and the message bubble waits behind a full summary call: the
queue entry disappears, then the UI looks frozen for tens of seconds. Steps that continue after a
tool call have no pending bubble, and they are exactly where context grows fastest. Set it to
`false` if you prefer to compact on the crossing step and accept the delay.

## Settings page and savings report

Once installed and restarted, **Settings → Built-in plugins** gains a tab named "Context
compaction" (`order: 20`). It holds two cards:

- **Parameters** — the 9 hot-reloadable keys, written through the same `configForms` entry point as
  the auto-generated page (`mutate([{op:'set'|'unset', path, value}], revision)`, user layer,
  namespace `step-compact`). Saving applies immediately; clearing a field writes `unset` and falls
  back to the patch layer / defaults rather than fossilizing "unchanged".
- **Savings** — aggregated from every `compaction` event already on disk for the whole profile:
  tokens actually removed (`summary.shadowedTokenCount`), affected sessions, manual vs automatic
  (`turn === null` means `/compact`), tool-result pruning kept separate from full compactions, and
  the cost of the summaries recorded as a cost — never presented as a saving.

The plugin registers `settings.configure({ auto: false }, ctx.fiber)` so the auto-generated page is
suppressed and the same plugin does not appear twice. Statistics travel over
`GET /api/step-compact/stats` on `connection.fetch`; the `/api` carrier already does Host/Origin and
browser authentication, so the handler adds no second trust fence.

Scanning every historical log is the most expensive thing this plugin does, so results are cached in
`$DSH_HOME/storages/step-compact-stats.json` and updated incrementally per session `revision`. The
first paint waits at most 2.5 s for real numbers, then reports progress (`scan.running`, `已读 N /
共 M` — the progress strings are localized in the UI); each round has a 45 s budget, small logs go
first, and an incomplete round enters a cooldown instead of being retried on every 2 s poll. One
unreadable log is counted in `scan.failed` and does not take the rest of the report down.
Freshness is 5 minutes; `?refresh=1` forces a rescan.

## Relationship to `compaction-basic`

Both read the same measurement; this plugin compares it to an absolute number, the built-in compares
it to `floor(contextWindow × thresholdRatio)` (0.8). They do not conflict: the built-in stays as the
safety net, and on a 1M window it only acts at 800K. This plugin prefers its own range via
`engine.compactRegion(start, end, agent, signal)` and falls back to `compactIfNeeded` when it cannot
compute one or when the engine rejects it. Both are `agent/pre-step` hooks and run in series; the
built-in threshold is far higher, so in practice only this plugin fires. To silence the built-in,
set `auto: false` on `compaction-basic` in a patch layer.

## Known limitations

- A tiny surface cannot be compacted: the fixed envelope plus the summary's own frame cost more than
  the content being shadowed. The plugin disarms, records a baseline, and retries next cycle.
- The tail has a lower bound: the cut point never lands on a tool result, so one
  assistant-call/result pair may keep the surface above the threshold.
- Two internal shapes are assumed to stay aligned (`session.surface.nodes` and
  `ctx.tokenMeter.measure(session).nodes`). If they diverge the plugin returns `undefined` and lets
  the engine choose — the tail guarantee is lost, nothing crashes.
- Each compaction invalidates the prompt prefix cache; do not set `retainTokens` very small just to
  avoid re-reads.
- `armed` state, baselines and throttle stamps are in memory per session; a process restart simply
  re-evaluates from the current length.
- The "too early" detection matches the engine's error text — it is a bare `Error`, with no code.

## Documentation

| Document | Contents |
|---|---|
| [docs/design.md](docs/design.md) | Mount points, range selection, model-switch compaction, re-arm criteria |
| [docs/development.md](docs/development.md) | Test suites, isolated-home smoke tests, the duplicate-id trap, incident write-ups |
| [docs/design.zh-CN.md](docs/design.zh-CN.md) · [docs/development.zh-CN.md](docs/development.zh-CN.md) | 中文版本 |
| [CHANGELOG.md](CHANGELOG.md) | Per-release notes, each with the reason for the change |

## License

[MIT](LICENSE)