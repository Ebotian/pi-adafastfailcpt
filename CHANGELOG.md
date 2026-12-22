# Changelog

## [0.1.0] - 2026-12-22

### Added

- Standalone Pi package (`pi-adafastfailcpt`) with zero runtime dependencies and pure `node:*` APIs.
- `ctx_snr_plugin.ts`: model-adaptive Context-SNR compression extension combining:
  - Fast-timescale Pass-by-Pointer admission (`tool_result`, 0 KV re-prefill, crash-atomic spill to `os.tmpdir()/pi-adafastfailcpt`).
  - Slow-timescale `(s, S)` hysteresis Epoch compaction with ACT-R-inspired retention utility ranking and deterministic `<= 400` tok `StateAnchor`.
  - Online log-space EWMA tokenizer density estimation and `ctx.model.compat` thinking-pruning safety gate.
  - Opt-in generalized NL wrap-up recovery (`stopReason === "length"`, empty `{}` required-arg tool calls, explicit deadline cues only).
  - Live `model_select` adaptation and persisted session state (`pi-adafastfailcpt:ctx-state`).
- `fail_fast_plugin.ts`: streaming survival-hazard fail-fast extension combining:
  - Thin `onData` decoration over Pi's built-in `createLocalBashOperations`.
  - Bounded 64-slot Φ-accrual silence detector fused with asymmetric pinball-loss Weibull wall hazard per command family (`F <= 32`).
  - Graduated `ok -> warn -> terminate` liveness control with non-blocking `ctx.ui.setStatus` TUI notices and structured `exit_code: 124` spill receipts.
  - `codemode` script `timeout_ms` patching and timeout summary formatting.
- Programmatic barrel export (`src/index.ts`) and self-contained 4-layer DAG / compatibility verifier (`scripts/check_dag.ts`).
