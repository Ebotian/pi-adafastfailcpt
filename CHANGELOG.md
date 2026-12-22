# Changelog

## [Unreleased]

### Fixed

- Detect `Script timed out` in spilled `codemode` outputs via `readSpillTextIfReadable`/`detectCodemodeTimeoutText` and hoist timeout lines in `DEFAULT_ERROR_LINE_RX` (Audit4 R1a).
- Bound oversized `codemode` timeout summaries under `B_CAP` / `MAX_CODEMODE_SUMMARY_BYTES` by spilling full `details.calls` to a JSON pointer (`calls_ptr`) and binary-searching a head+tail subset (Audit4 R1b).
- Share `estimateMessageTokens` between `ctx_snr_plugin` turn-end accounting and `epoch.ts` so new image `toolResult`s contribute `IMAGE_BLOCK_EST_TOK` to compaction triggering (Audit4 R2).
- Register programmatic constructor options (`pressure`, `strictness`, `forcePruneThinking`, `spillDir`, `maxBashSec`, `maxCodemodeMs`) as Pi flag defaults so explicit CLI flags override while omitted flags preserve caller configuration; persist `pi-adafastfailcpt:ff-state` on `session_start` (Audit4 R3).
- Use a two-pass spill-reserve-aware allocator in `admitMixedToolBlocks` so affordable image-adjacent short captions stay standalone even when `n >= 10` (Audit4 R4).
- Reset and consume `toolCallId` maps on reuse and completion in `buildStateAnchor` and verify tool names so failed writes cannot leak onto later reads (Audit4 R5).
- Preserve trailing slashes on non-root URL paths in `normalizeUrlForMatch` (Audit4 R6).
- Fix path-length sensitivity in Audit3 J regression test by pinning explicit short/long `displayDir` fixtures (Audit4 J).
- Compact multi-block `toolResult` messages containing embedded `CtxPtrRecord` blocks in-place so appended sibling text (e.g. `fail_fast_plugin` `codemode` timeout summaries) is never dropped during epoch compaction (Audit3 I).
- Unify token estimation via `estimateMsgTokens`/`estimateBlocksTokens` across multi-block `toolResult` candidate screening, threshold gating, and net-reclaim accounting, preventing synthetic newline inflation and empty-block sign flips (Audit3 J).
- Keep image-adjacent short text captions standalone during `admitMixedToolBlocks` run grouping so `[image, caption, longText]` survives both fast admission and slow epoch compaction (Audit3 K).
- Canonicalize `spillDir` via `path.resolve` in `resolveSpillPaths` and avoid doubling relative paths in `verifyExistingSpillReadable` (Audit3 L).
- Restrict `StateAnchor.compacted_ptrs` to readable/trusted pointers so stale deleted spill files are never re-added by the anchor scan (Audit3 M).
- Parse shell command segments outside quotes and require explicit probe binaries (`curl`/`wget`/etc.) matching the target URL (or matching `webfetch`/`fetch` `args.url`) before promoting URLs to `verified_addrs_urls`; exclude `printf`/`echo`/`cat` literals from execution inspection (Audit3 N).
- Track per-call effective `codemode` `timeout_ms` across `tool_call -> tool_result` (via `extractCodemodeTimeoutMs`) so `script_timeout_ms` reports the applied timeout instead of always printing the global ceiling (Audit3 O).
- Estimate image blocks independently via `IMAGE_BLOCK_EST_TOK` and skip text-density EWMA learning on turns containing non-text (`image`/`audio`) content (Audit3 P).
- Preserve explicit caller `timeout` verbatim in `wrapBashOperations` (fractional seconds intact, invalid `<= 0` passed through to host validation) while still filling `defaultBashSec` when omitted and clamping positive finite values to `maxBashSec` (Re-audit A).
- Enforce a whole-message UTF-8 text budget across mixed text+image `toolResult` blocks via `admitMixedToolBlocks`, preserving short captions verbatim, image order/bytes intact, and rolling back created spill files on failure (Re-audit B).
- Verify existing spill files remain readable and size-matched via `verifyExistingSpillReadable` (mapping `displayDir -> spillDir` with containment checks) before tombstoning inline slices (Re-audit C).
- Recompute exact net token savings in `selectEpochActions` including actual tombstone lengths and `StateAnchor` overhead; reject net-expansion epochs and roll back newly written spill files (Re-audit D).
- Track in-turn queued `input` (`steer`/`followUp`), other extensions' `event.entries` drafts, and external context shrinkage so contaminated prompt deltas never pollute EWMA density estimation (Re-audit E).
- Require explicit network-probe/execution tool correlation before promoting URLs/addresses to `verified_addrs_urls`, and preserve full uncorrupted `write`/`edit` paths in `StateAnchor` (Re-audit F).
- Remove spread `sections.push(...bodyLines)` in `foldLowEntropyText` so 150k+ line logs fold without stack overflow (Re-audit G).
- Fit line-1 `CtxPtrRecord` headers inside allocated budgets via `fitCtxPtrHeader` before slicing only the body digest, failing closed with spill cleanup if even a minimal header cannot fit (Re-audit H).
- Fail closed when spill persistence fails or `spillDir` is omitted without `skipDiskWrite: true`; preserve original output and skip history edits/reclaim credits on failure (#01).
- Isolate spill files by `sessionId`, call-ID SHA-256 hash, and exclusive unique suffix so distinct sessions, normalized IDs (`a:b` vs `a/b`), and repeated spills never overwrite prior pointers (#02).
- Preserve mixed text+image `toolResult` blocks, order, image bytes, and captions in-place during both fast admission and slow epoch compaction (#03).
- Fix causal timing in `observeTurnTelemetry` by pairing `deltaTok` with turn `k-1`'s post-admission final chars, and invalidate baseline on compaction, `model_select`, `input`, and `aborted`/`error` (#04).
- Correlate `StateAnchor` `toolCall` IDs with non-error `toolResult`s for `files_written` and `verified_addrs_urls`, moving unverified mentions to `mentioned_addrs_urls` (#05).
- Scale `minReclaimTok` floor proportionally to short context windows and report `skipReason` on `EpochSelectionResult` (#06).
- Allow `StateAnchor` trimming loop to shrink arrays down to empty so serialized output strictly obeys its character budget (#07).
- Pass through normal `exitCode === 124` from bash commands without appending timeout receipts unless watchdog terminated, backend threw `timeout:`, or opt-in `treatExitCode124AsTimeout` is enabled (#08).
- Maintain independent rolling tail buffers in `wrapBashOperations`, enforce `tailMaxBytes` after UTF-8 decoding, and report `output_truncated`/`captured_bytes`/`total_bytes`/`truncated_head_bytes` (#09).
- Inherit `shellPath` and `shellCommandPrefix` from `pi.getSettings()` (and explicit `FailFastPluginOptions`) when decorating built-in `bash`, avoiding double-prefix in `user_bash` (#10).
- Apply `hardCaps.defaultBashSec` independently of `maxBashSec`, and smooth `evaluateNlWrapup` short-budget deadline offset via `min(90s, 0.2 * deadline)` (#11).
- Skip storing nested `parentToolCallId` entries in `cmdSigByCallId`, always delete on `tool_result` entry before early returns, and bound map size to 256 (#12).
- Emit `dist/*.js` and `dist/*.d.ts` via `tsconfig.build.json` for native Node ESM / TypeScript consumers while keeping `pi.extensions` TS entrypoints (#13).
- Add `devDependencies`, `typecheck` script, portable `fileURLToPath(import.meta.url)` paths, narrowed `AssistantContentBlockLike[]` test helper, and CI tarball import smoke tests (#14).

### Changed

- Clarified in `README.md` that `kv_reprefill_tok: 0` reflects structural append-only filtering rather than an on-wire provider cache measurement.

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
