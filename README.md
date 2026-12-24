# pi-adafastfailcpt

**Ada**ptive **Fast-Fail** & **C**ontext-SNR Com**p**ac**t**ion extensions for [Pi](https://pi.dev) (`>= 1.10.0`).

Zero runtime dependencies · pure `node:*` APIs · compatible with Node/jiti and Bun · disjoint from `pi-cache-optimizer` mutating hooks.

## Features

- **Adaptive Context-SNR Compaction (`src/extensions/ctx_snr_plugin.ts`)**
  - **Fast-timescale admission (`tool_result`)**: continuous occupancy-entropy Pass-by-Pointer budget `B_admit(W, u, H, p)` with sub-linear `sqrt(W)` cap (`<= 64 KiB`), RLE/error-hoisting folding, UTF-8 safe head/tail slicing, crash-atomic collision-proof spill (`rename(2)` / exclusive `link(2)`), fail-closed error handling, in-place mixed text+image block preservation, nested `codemode` bypass, and **structural 0 KV prefix mutation** (`kv_reprefill_tok: 0` reflects append-only `tool_result` filtering without modifying prior prefix messages, not an on-wire provider cache measurement).
  - **Slow-timescale hysteresis compaction (`turn_end`)**: `(s, S)`-inspired band `[u_low, u_high]` derived from `ctx.model.contextWindow`, `ctx.model.cost`, and one dimensionless knob `--ctx-pressure` (with window-proportional `minReclaimTok` floor for short windows), ACT-R-inspired retention utility ranking preserving 100% of user turns, `toolCall` action spine, and non-text blocks, plus call-correlated `<= 400` tok `StateAnchor`.
  - **Online telemetry & protocol safety**: causal turn-lagged log-space EWMA tokenizer density `rho_hat` (with baseline invalidation on compaction, model switch, user input, and error/abort) and `ctx.model.compat` guard preventing historical thinking edits on signature/reasoning-required providers (e.g. DeepSeek, Anthropic, Google).
  - **Generalized NL recovery**: intercepts `stopReason === "length"` and empty `{}` required-arg tool calls (`max_recoveries = 1`); emits deadline wrap-up cues only when an explicit deadline is configured (using smooth `min(90s, 0.2 * deadline)` offset for short budgets).

- **Survival-Hazard Fail-Fast Watchdog (`src/extensions/fail_fast_plugin.ts`)**
  - Decorates Pi's native `createLocalBashOperations` via streaming `onData` without reimplementing shell spawn, inheriting `shellPath` and `shellCommandPrefix` from `pi.getSettings()` (or explicit `FailFastPluginOptions`).
  - Combines a bounded 64-slot Φ-accrual silence detector with an online tail-scale wall-hazard tracker per command family (`<= 32` families) and recent-progress protection (keeping active long builds alive while catching silent hangs; opt into legacy wall-only termination via `legacyWallKillWhileActive`).
  - Emits non-blocking `ctx.ui.setStatus` notices in TUI/RPC modes, structured `exit_code: 124` timeout receipts on actual timeout/watchdog termination (leaving normal `exit 124` untouched by default) with rolling tail capture (`tail <= 2048 B` post-UTF-8-decode + disk spill pointer + truncation metadata), and patches/summarizes `codemode` script timeouts (co-budgeted with body text within the active model window allowance; inline `completed_calls` previews stay compact while `calls_ptr` on disk preserves the lossless `details.calls` array).

## Install

```bash
# From npm (recommended for pi.dev/packages discovery & updates)
pi install npm:pi-adafastfailcpt

# Or directly from GitHub
pi install git:github.com/Ebotian/pi-adafastfailcpt@v0.4.1

# Try once without modifying settings
pi -e npm:pi-adafastfailcpt
```

### Selective Extension Loading

In `~/.pi/agent/settings.json`, load only one extension if desired:

```json
{
	"packages": [
		{
			"source": "npm:pi-adafastfailcpt",
			"extensions": ["src/extensions/ctx_snr_plugin.ts"]
		}
	]
}
```

## CLI Flags

| Extension          | Flag                         | Default                      | Description                                             |
| ------------------ | ---------------------------- | ---------------------------- | ------------------------------------------------------- |
| `ctx_snr_plugin`   | `--ctx-pressure <0..1>`      | `0.5`                        | Dimensionless context compression aggressiveness        |
| `ctx_snr_plugin`   | `--ctx-force-prune-thinking` | `false`                      | Override `model.compat` thinking-pruning guard          |
| `ctx_snr_plugin`   | `--ctx-spill-dir <path>`     | `<tmpdir>/pi-adafastfailcpt` | Directory for atomic pass-by-pointer spill files        |
| `fail_fast_plugin` | `--ff-strictness <0..1>`     | `0.3`                        | Dimensionless silence/hazard watchdog strictness        |
| `fail_fast_plugin` | `--ff-max-bash-sec <sec>`    | unset                        | Optional deterministic wall-clock cap for bash calls    |
| `fail_fast_plugin` | `--ff-max-codemode-ms <ms>`  | unset                        | Optional deterministic timeout cap for codemode scripts |

### Persistent User Configuration (`pi-adafastfailcpt.json`)

Standalone Pi sessions loading the package default entrypoints (`defaultCtxSnrPlugin` / `defaultFailFastPlugin`) also read optional declarative defaults from `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-adafastfailcpt.json` (or `PI_ADAFASTFAILCPT_CONFIG`, set to `"none"`/`"off"` to disable). Precedence is `built-in defaults < pi-adafastfailcpt.json < CLI flags`. Programmatic callers (`ctxSnrPlugin(pi, opts)` / `failFastPlugin(pi, opts)`) remain isolated from user files.

## Architecture (Strict 6-Layer DAG)

```text
L0  src/core/         config.ts, entropy.ts, spill.ts           (0 internal deps)
L1  src/estimators/   telemetry.ts, hazard.ts                   (-> L0 config)
L2  src/engines/      admission.ts, epoch.ts, process.ts        (-> L0/L1 only)
L3  src/engines/      watchdog.ts                               (-> L0/L2 only)
L4  src/extensions/   ctx_snr_plugin.ts, fail_fast_plugin.ts    (-> L0/L2/L3 only)
L5  src/index.ts                                                (public API barrel -> L2/L3/L4)
```

### Coexistence with `pi-cache-optimizer`

`ctx_snr_plugin` hooks only `session_start`, `session_compact`, `session_tree`, `model_select`, `input` (read-only baseline reset), `turn_start`, `tool_call`, `tool_result`, and `turn_end`. It does not touch `before_provider_request`, `before_provider_headers`, `before_agent_start`, or `cache_warming_decision`.

## Programmatic API

Compiled JavaScript (`dist/*.js`) and TypeScript declarations (`dist/*.d.ts`) are exported for native Node ESM, Bun, and TypeScript consumers (`"."`, `"./ctx-snr"`, `"./fail-fast"`), while `pi.extensions` continues to expose the TypeScript entrypoints for Pi's extension loader.

Downstream adapters (custom sandboxes, benchmark harnesses, containers) can import the core engines directly with custom `pressure`, `strictness`, `hardCaps`, `shellPath`, `commandPrefix`, `extraAnchorPatterns`, and `spillDir` / `displayDir`:

```ts
import {
	resolveRuntimeConfig,
	admitToolOutput,
	planTurnBoundary,
	wrapBashOperations,
	guardCodemodeCall,
} from "pi-adafastfailcpt";
```

## Development

```bash
bun run check        # Biome lint + strict 6-layer DAG + typecheck + tests + build + pack dry-run
bun run typecheck    # Verify src/ (node-only) and tests/scripts (node+bun) with tsc
bun run build        # Emit dist/*.js and dist/*.d.ts for native Node ESM consumers
bun test tests/      # Portable unit & subprocess integration tests
bun run check:dag    # Verifies acyclic layers, zero Bun globals in src/, zero host leaks
```

## License

MIT
