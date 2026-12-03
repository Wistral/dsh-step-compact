# Design notes

English | [中文](design.zh-CN.md)

Why the plugin is built the way it is. Numbers quoted here come from real sessions on a 1M-token
window; they are evidence, not requirements.

## Mount points: per-step, with a turn-end fallback

Two hooks have been registered since 0.3.0:

| Hook | When it runs | Role |
|---|---|---|
| `agent/pre-step` | Before each step, when that step carries **no** inbound message | Workhorse: catches growth inside a turn |
| `agent/turn-stopping` | After the turn's answer is on screen | Fallback: whatever crossed the line after the last step |

**Why per-step is mandatory.** 0.2.0 only hooked turn-end, on the assumption that a turn has a few
steps. That holds for short turns and fails badly for long ones. One observed lead session ran
6,108 steps in 241 turns — a single turn chained 388 tool calls, and the context grew from 20K to
600K+ *within that turn*. Checking only at turn end means the entire turn is dispatched at
pre-compaction size. That session averaged 301K tokens per step (p50 320K, peak 678K) and compacted
14 times in 6,108 steps.

**Why steps with an inbound message are skipped.** After a user submits a message, the core loop
(`@deepseek-ai/dsh-agent-loop`) does:

1. `inbox.claim()` — the message is claimed and the web queue chip disappears;
2. `agent/pre-step` waterfall — the plugin runs here;
3. `session.append('user/message')` inside `step()` — only now does the message become a surface
   node and appear in the transcript;
4. `buildRequest()` → `llm.stream()`.

Compacting at step 2 puts the "message appears" step behind a full summary call: the queue chip is
gone, the bubble shows up tens of seconds later, and the UI looks like it never received the input.
Nothing between steps 3 and 4 is hookable (`agent/request` fires *before* step 3), so the plugin
cannot pull the bubble earlier. Continuation steps — the model just returned a tool call and the
result is coming back — have no pending bubble and are exactly where context grows fastest, often
tens of KB per step. Hence the rule: check only when `messages.length === 0`.

Cost: if the user submits right at the threshold, that one request still goes out at
pre-compaction size and compaction happens on the next step. The threshold is an approximation of
"the next request's size" anyway; being one step late does not matter.

## Why not the engine's own range

`compactIfNeeded(agent, 'context-overflow', signal)` selects the range via
`selectCompactableRange(session, measurement, 0)`. `retainTokens=0` means **keep only the last
surface node** — after compaction the surface is system + summary + one node (about 24K here).

At turn end that was tolerable. Moved to per-step it is not: the agent forgets the file it just read
and immediately re-reads it. In 12 observed lead sessions `script_runtime.cpp` was read 253 times and
a 212 KB rules document was read in full 240 times.

So the plugin selects the range itself:

1. `ctx.tokenMeter.measure(session).nodes` and `session.surface.nodes` must have equal length in the
   same order; otherwise fall back to the engine.
2. The system header (surface node 0) never enters the range — same convention as the engine.
3. Walk backwards accumulating tokens until `retainTokens` is covered.
4. If the cut point lands on a `tool/result`, move it earlier so an assistant tool call is never
   separated from its result.
5. Hand the range to `engine.compactRegion(start, end, agent, signal)`; the engine still validates
   pairing and surface stability and can reject, in which case path 1's fallback applies.

## Compacting before a model switch

Prefix caches are per endpoint. When a request goes to a different provider, replaying the history
verbatim makes every token a cache miss at full price. The observed incident: a session was moved
from one provider (95.6% cache hit) to a reseller endpoint (39.6%); across 429 messages it sent
20,582,901 input tokens, about 19.1M of them re-billed at full price.

The plugin hooks `agent/request` and compares routes *before* dispatch:

- `previous = agent.session.requestHeader()`, `target = await next()`;
- the comparison is on the **`(provider, model)` pair**; the same model name on a different provider
  counts as a different model, because the cache is keyed by endpoint, not by name;
- changing only `reasoningEffort` does **not** count (one observed log showed
  `deepseek-flash#high → deepseek-flash` every 1–3 s; compacting on that would summarize on every
  step);
- model-switch compaction uses `switchRetainTokens` (default 8000, much shorter than
  `retainTokens`): the target endpoint's cache is empty, so keeping a large tail just re-uploads it;
- **below the threshold it does nothing**: summarizing costs a full read of the old history, which is
  not cheaper than resending it;
- **the same stretch of history is compacted once** (Epoch gate). The `offpeak-model` plugin switches
  providers automatically on TIMEOUT/QUOTA, so during an endpoint wobble the route can flip back and
  forth. "Compact on every change" would become "switch → pay for a summary → switch → pay again".
  Model-switch compaction shares the ordinary Epoch criterion: compact again only after the context
  grew another full cycle;
- one attempt, no retry loop; **failure only warns and the request proceeds**. Compaction is a cost
  optimization, not a correctness requirement — the built-in `compaction-basic` still guards the
  window;
- `minIntervalMs` throttles the case where the plugin and a manual switch both write within a very
  short window.

Hooking `agent/request` rather than `agent/pre-step` matters: pre-step only knows the *intended*
target, while `next()` returns the route that is *actually* dispatched — effort materialization,
default seeding and other plugins' rewrites are all already applied. Judging by intent misses the
"assumed no switch, actually switched" case, which is exactly what happened in the incident.

No `prepend`: `compaction-basic`'s `agent/request` uses `prepend: true` and has already compacted
against the new target's window pressure; running after it means measuring the post-compaction
length and avoids paying for a second summary.

The cost is real: a summary call (a full read of the old history) and the loss of detail the new
model could have held. It only pays off when the new endpoint's prefix-cache affinity is weak or
absent. The Epoch gate and the threshold gate make sure it is not paid repeatedly for the same
history.

## Runtime behaviour

Both hooks just call `maybeCompact`; the logic is identical:

1. `tokens = ctx.tokenMeter.measure(session).totalTokens` (falling back to
   `contextPressure.projectedTokens / pressureTokens / surfaceTokens`).
2. `tokens < rearmAt` → mark armed and **clear the throttle stamp** (so crossing again counts as a
   new crossing), return.
3. `tokens >= rearmAt`:
   - not armed (compacted and has not grown a full cycle since) → return;
   - less than `minIntervalMs` since the last attempt → return (throttles only useless retries);
   - otherwise select a range and call `compactRegion`, falling back to `compactIfNeeded`:
     - success → disarm, record the post-compaction length as the new baseline; log
       `[pre-step] context=… reached … → condensed start-end`;
     - `null` (range empty: the whole surface is inside the retained tail) → stay armed, retry after
       the throttle;
     - throws `summary is not smaller than the shadowed content` → treat as "surface still too
       small": disarm, record a baseline, re-arm after another full cycle, so it does not burn a
       doomed summary call on every step;
     - any other error (network, summary model unavailable) → stay armed, retry after the throttle.

### Re-arm criterion (changed in 0.7.0)

The criterion is not "fell back below `compactAtTokens`", it is "grew one more cycle since the last
compaction":

```
cycle   = max(compactAtTokens - retainTokens, ceil(compactAtTokens * 0.1), 1)
rearmAt = max(compactAtTokens, baseline + cycle)      # baseline = length observed after the last compaction
```

The old criterion deadlocks when compaction cannot push the surface below the threshold. One
observed long session was sampled 369 times with the context steady at 124k–325k against
`compactAtTokens=80000`: after one successful compaction `armed` went false, re-arming waited for
`tokens < 80000` which never happened, and every later step returned at the arm check. That session's
last real compaction was at 02:06:46 on 2026-11-27. The engine was fine; the gate was wrong. The new
criterion uses the observed post-compaction length as the baseline, so an incompressible session
still retries once per cycle.

Logs are prefixed `[step-compact]` with the hook in brackets (`pre-step` / `turn-stopping`); watch
the ratio between the two `dsh web` to see whether compaction really happens inside turns.

## Incident: the cumulative-usage version compacted on every step

The first version (commit `c8f10ac`) triggered on **cumulative usage** crossing whole multiples of
`stepTokens` (50000), with `baseTokens` defaulting to 0. Installed on a long session that had already
accumulated 18.8M tokens:

- `reached = floor(18.8M / 50000) = 376`, while `target` started at 1 and incremented once per turn;
- so `reached >= target` held on **every** pre-step → compact every step;
- every successful compaction really did issue a summary LLM call (~35K tokens) and inject the
  summary into the surface.

Measured over 02:11:53–02:41:41 on 2026-09-23 (same web process, long-lived sessions):

| Session | Summaries recorded | Tokens spent on summaries | Agent steps between consecutive compactions |
|---|---|---|---|
| `session-48fd4e69…` | 46 | 1 590 518 | `{1: 46, 42: 1}` — nearly every step |
| `session-faa5b56e…` | 44 | 1 533 320 | `{1: 24, 2: 26}` |
| `session-53287068…` | 42 | 1 614 415 | `{0: 1, 1: 41}` |

The built-in backend was ruled out: its threshold is `floor(1 000 000 × 0.8)` = 800 000 tokens,
while `contextPressure.pressureTokens` was 54 005 at the same moment.

Conclusion: switch to a **context-length** criterion (`compactAtTokens` plus cycle-based re-arming).
No "historical staircase" needs to be caught up, because the comparison is against an instantaneous
length, not a monotonically growing total.