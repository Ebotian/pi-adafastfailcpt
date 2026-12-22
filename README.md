# pi-adafastfailcpt

**Ada**ptive **Fast-Fail** & **C**ontext-SNR Com**p**ac**t**ion extensions for [Pi](https://pi.dev) (`>= 1.10.0`).

Zero runtime dependencies · pure `node:*` APIs · compatible with Node/jiti and Bun · disjoint from `pi-cache-optimizer` mutating hooks.

## Features

- **Adaptive Context-SNR Compaction (`src/extensions/ctx_snr_plugin.ts`)**
  - **Fast-timescale admission (`tool_result`)**: continuous occupancy-entropy Pass-by-Pointer budget `B_admit(W, u, H, p)` with sub-linear `sqrt(W)` cap (`<= 64 KiB`), RLE/error-hoisting folding, UTF-8 safe head/tail slicing, crash-atomic spill (`rename(2)`), nested `codemode` bypass, and **0 KV re-prefill**.
  - **Slow-timescale hysteresis compaction (`turn_end`)**: `(s, S)`-inspired band `[u_low, u_high]` derived from `ctx.model.contextWindow`, `ctx.model.cost`, and one dimensionless knob `--ctx-pressure`, ACT-R-inspired retention utility ranking preserving 100% of user turns and `toolCall` action spine, plus deterministic `<= 400` tok `StateAnchor`.
  - **Online telemetry & protocol safety**: log-space EWMA tokenizer density `rho_hat` and `ctx.model.compat` guard preventing historical thinking edits on signature/reasoning-required providers (e.g. DeepSeek, Anthropic, Google).
  - **Generalized NL recovery**: intercepts `stopReason === "length"` and empty `{}` required-arg tool calls (`max_recoveries = 1`); emits deadline wrap-up cues only when an explicit deadline is configured.

- **Survival-Hazard Fail-Fast Watchdog (`src/extensions/fail_fast_plugin.ts`)**
  - Decorates Pi's native `createLocalBashOperations` via streaming `onData` without reimplementing shell spawn.
  - Combines a bounded 64-slot Φ-accrual silence detector with an online asymmetric pinball-loss Weibull wall hazard per command family (`<= 32` families), keeping active long builds alive while catching silent hangs.
  - Emits non-blocking `ctx.ui.setStatus` notices in TUI/RPC modes, structured `exit_code: 124` timeout receipts (`tail <= 2048 B` + disk spill pointer), and patches/summarizes `codemode` script timeouts.

## Install

```bash
# From npm (recommended for pi.dev/packages discovery & updates)
pi install npm:pi-adafastfailcpt

# Or directly from GitHub
pi install git:github.com/Ebotian/pi-adafastfailcpt@v0.1.0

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

## Architecture (Strict 4-Layer DAG)

```text
L0  src/core/         config.ts, entropy.ts, spill.ts           (0 internal deps)
L1  src/estimators/   telemetry.ts, hazard.ts                   (-> L0 config)
L2  src/engines/      admission.ts, epoch.ts, watchdog.ts       (-> L0/L1 only)
L3  src/extensions/   ctx_snr_plugin.ts, fail_fast_plugin.ts    (-> L0/L2 only)
    src/index.ts                                                (public API barrel)
```

### Coexistence with `pi-cache-optimizer`

`ctx_snr_plugin` hooks only `session_start`, `model_select`, `turn_start`, `tool_call`, `tool_result`, and `turn_end`. It does not touch `before_provider_request`, `before_provider_headers`, `before_agent_start`, or `cache_warming_decision`.

## Programmatic API

Downstream adapters (custom sandboxes, benchmark harnesses, containers) can import the core engines directly with custom `pressure`, `strictness`, `hardCaps`, `extraAnchorPatterns`, and `spillDir` / `displayDir`:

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
bun run check        # Biome lint + strict 4-layer DAG check + tests + npm pack dry-run
bun test tests/      # Portable unit & subprocess integration tests
bun run check:dag    # Verifies acyclic layers, zero Bun globals in src/, zero host leaks
```

## License

MIT
