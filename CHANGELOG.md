# Changelog

## [Unreleased]

### Fixed

- Unified monetary and wall-clock KV-cache switching cost (`effectiveKappa`) in `config.ts`, `telemetry.ts`, and `ctx_snr_plugin.ts` so zero-cost local models (`cost.input = 0`, e.g., `llama.cpp`) with observed steady KV-cache reuse and non-trivial prefill latency automatically lift `uHigh`/`triggerTok` and `targetLowTok` instead of remaining pinned at static `kappa = 0`.
- Enforced relative `minReclaimRatio` (`[0.15, 0.30]`, scaling with `effectiveKappa`) in `selectEpochActions()` (`epoch.ts`) for non-emergency compactions while bypassing the ratio gate at emergency occupancy (`>= 0.90`).
- Removed dead telemetry/plugin fields (`TelemetryState.prevPromptTok`, `TelemetryState.accChars`, `TelemetryState.switchingCostFactor`, `CtxPluginState.accChars`), eliminated duplicated band floor/cap math in `telemetry.ts`, and deduplicated skipped-epoch return literals in `epoch.ts`.
- Classified plain `openai-completions` reasoning field-name `thinkingSignature` markers (`"reasoning_content"`, `"reasoning"`, `"reasoning_text"`) as unencrypted in `epoch.ts` (while strictly preserving cryptographic/opaque signatures and restricted providers), and pruned all eligible historical thinking blocks in a single cache-invalidation epoch instead of stopping early on partial `targetLowTok`.
- Wired real post-compaction TTFT (`turn_start` -> first `message_update` token) into `updatePrefillCostEwma` with outlier bounds `[0.005, 25.0] ms/tok`, and added a prefill-ROI check in `planTurnBoundary` / `selectEpochActions` to skip non-emergency late compactions when `remainingSec <= actualReprefillSec * 2.5`.
- Extended comment-spill line scanning in `ctx_snr_plugin.ts` (`countCodeCommentMetrics` + `message_update`) to split escaped `\n` / `\\n` segments inside string arguments across `codemode` and `bash`.
- Separated `commentSpillHintEmitted` from `repeatHintEmitted` in `incident.ts` so `comment_spill` hints no longer mute subsequent identical-output loops, and blocked `highCommentSpill` turns from clearing `commentSpillHintEmitted` on changing outputs.
- Rebalanced `pruneAnchorToCharLimit` in `epoch.ts` to shed `mentioned_addrs_urls` and excess `compacted_ptrs` before dropping `failed_cmds` or `verified_addrs_urls`.
- Compacted `pi-adafastfailcpt:incident-state` payloads, reserved `1,024 B` out of the `12 KiB` cap for critical `SOFT_CONCLUDE` / `HARD_STOP` transitions, and cleared `lastIncidentStep` on `aborted` / `error` turns to prevent duplicate persistence.
- Enforced `sessionDeadlineSec` expiry in `ctx_snr_plugin.ts` `tool_call` (blocking cleanly at `remainingSec <= 0` after wrap-up cue, terminating on repeat or `remainingSec <= -15`) and clamped late `bash` / `codemode` timeouts to remaining budget in `fail_fast_plugin.ts`.
- Propagated inner `codemode` `"timed_out":true` and all-failed `details.calls` in `collectTurnFacts`, normalizing volatile timeout receipt fields so repeated silent timeouts cannot clear progress streaks as `trustedSuccess`.

### Added

- Declarative user plugin config support (`pi-adafastfailcpt.json`) and deferred degraded telemetry reporting to `session_start` in `fail_fast_plugin.ts` and `config.ts` (`foldTruncatedThinking`).

## [0.4.1] - 2026-12-24

### Fixed

- Disambiguated partial execution causes (`timeout`, `truncated`, `blocked`, `error`) in `incident.ts`, `hint.ts`, and `ctx_snr_plugin.ts`, and restricted `savedCallIndex` hints to strictly verified non-error, non-empty observations.
- Trusted authoritative `reportedCtxTok` over hex-inflated character reconstruction in `epoch.ts`, and guarded non-emergency compaction inside the deadline window (only emergency pressure `>= 0.90` compacts near deadline).
- Added normalized digest unchanged-output loop detection (`repeatKind: "unchanged"`) and `reasoning_budget=0` comment-spill stagnation detection (`repeatKind: "comment_spill"`, max streak 2) in `incident.ts`, `hint.ts`, and `ctx_snr_plugin.ts`.
- Bounded `pi-adafastfailcpt:incident-state` persistence (`<= 12 KiB` hard cap, change-driven snapshots, `seenEventIds` capped to 4) while preserving reload fidelity including `commentSpillStreak`.
- Extended `admission.ts` and `ctx_snr_plugin.ts` for Pi 1.10 empty `codemode` envelopes (`singleReadOnlyPassthrough`), `assist`-only `autoDetectErrorRange` mid-log error extraction, inner `timed_out` / `exit_code: 124` and `details.calls` error propagation, and double-spill prevention for existing `ctx_ptr` outputs.

## [0.4.0] - 2026-12-24

### Added

- Added L0 single-line control-safe wire hint encoder (`src/core/hint.ts`: `encodeFields`, `fitHint`, `formatHint`, `HINT_MAX_BYTES = 128`, 11 fixed templates `<= 96 B`) with control-character and lone-surrogate rejection.
- Added L1 truncation incident receipt/progress/action state machine (`src/estimators/incident.ts`: `matchBatch`, `classifyResult`, `resolveReceipt`, `updateProgress`, `chooseAction`, `stepIncident`) separating recovery hint emission from single extra continuation (`max_recoveries = 1`).
- Added opt-in runtime modes and flags (`AssistMode = "legacy" | "shadow" | "assist"`, default `"legacy"`; `experimentalFoldTruncatedThinking = false`; `streamObserve = false`) plus opt-in `planFailedTurnEdit` for failed-turn history protection (skipping `forcePruneThinking`, signed/encrypted/protected thinking, and ambiguous IDs).
- Added expanded formal verification (`qa/fv/{receipt,incident,wire,progress}.mjs`) and live acceptance cases (`qa/live/{receipt,incident,wire,progress,facts,projection2,adapter,paired,compat,observe}.mjs`) and traceability ledger under `todo/20261224T024148Z-todo/`.

### Changed

- Extended `admitToolOutput` and `admitMixedToolBlocks` (`src/engines/admission.ts`) with bounded mid-log UTF-8 snippet extraction around `errorByteRange` (`<= 384 B`) and single read-only `codemode` empty-result passthrough forwarding in `ctx_snr_plugin.ts`.
- Extended `ctx_snr_plugin.ts` with non-exported `collectTurnFacts` (strict trailing standalone `reasoning_budget=0` check and Pi 1.10 empty `details: {}` cut-call recognition), branch `incident-state` persistence/restoration, and zero-raw-persistence streaming delta metrics (`message_update` under `streamObserve`).
- Preserved byte-for-byte 0.3.0 model-visible parity in default `legacy` and `shadow` modes (`93` root exports, `0` runtime dependencies, strict 6-layer `14`-module / `178`-function AST DAG).

## [0.3.0] - 2026-12-23

### Added

- Separated `src/engines/process.ts` (`L2`) from `src/engines/watchdog.ts` (`L3`) with bounded circular capture buffers (`captureRing` / `tailRing`), monotonic `performance.now()` timing, single-settlement termination state (`term.state`), and isolated `try/catch` UI status notices.
- Rewrote `scripts/check_dag.ts` using the TypeScript Compiler API with Kosaraju SCC analysis over module, function, and augmented indirect-call graphs across the strict 6-layer DAG (`L0`–`L5`).
- Added formal verification (`Z3` / exhaustive state exploration) and live real-tool acceptance suite (`qa/run`, `qa/manifest.json`, `qa/fv/*`, `qa/live/*`) and traceable engineering closure ledger (`todo/`).

### Changed

- Hardened `spill.ts` with `0o700`/`0o600` exclusive temp files, non-downgrading `publishExclusive`, session quota reserve/commit/release tracking, append-only ownership manifests under `os.tmpdir()`, `O_NOFOLLOW | O_NONBLOCK` handle validation, and literal-safe `encodeRestore`.
- Unified UTF-8/entropy/view accounting (`clipScalar`, `measureTextView`, `allocateRuns`) and mixed text+image co-budgeting across `ctx_snr_plugin` and `fail_fast_plugin`.
- Updated `epoch.ts` & `ctx_snr_plugin` with `session_compact` / `session_tree` hooks, branch token reconstruction, image turn accounting, model-scoped telemetry isolation, provenance-aware thinking protection (retaining unknown/restricted provenance by default), single-pass `toolCall` correlation, strict non-compound URL probing checks, and credential scrubbing.
- Replaced wall-only active process killing with recent-progress protection (opt into legacy behavior via `legacyWallKillWhileActive`) and strict Pi `codemode` script-header parsing + explicit invalid-config `RangeError` errors.
- Tightened `peerDependencies["@earendil-works/pi-coding-agent"]` from `"*"` to `">=1.10.0"` and updated CI/publish workflows to verify and publish the exact packed tarball.

## [0.2.0] - 2026-12-23

### Added

- Non-recursive spill-dereference protection (`B_DEREF = 32,768`, `isSpillDerefCommand`, `sliceDerefView`) preventing nested spill files when reading or filtering existing spill pointers; added `modified: boolean` to `AdmitToolOutput` and `AdmitMixedToolOutput`.
- Intra-turn occupancy state machine (`lastPromptTok`, `turnAddedTok`, `turnStartUsageTok`) and `reconstructBranchTokens` in `ctx_snr_plugin.ts` for accurate mid-turn admission and `session_start` resume/fork/reload initialization.
- `extractConfirmedWrites` (Definition-A `delete`-then-`add` recency over both direct paired `write`/`edit` tool results and `nestedCalls.calls`), `isBoilerplateOrMalformedUrl`, `pruneAnchorToCharLimit`, and `NL_LENGTH_CUE` (exported `isTruncatedOrEmptyToolCall`) in `epoch.ts`.
- Optional `flat` and `sessionStartMs` fields on `RuntimeConfigInput` / `RuntimeConfig`.

### Changed

- Calibrated `B_0` from `16,384` to `26,624` bytes (`26 KiB`) so low-pressure deployments preserve `>= 16,384 B` worst-case inline disassembly budgets at `(u=0.35, h=0.35, W=131,072, p=0.35)`.
- Updated `evaluateNlWrapup` to emit `NL_LENGTH_CUE` when `stopReason === "length"` truncates a tool call (keeping `NL_BUDGET_CUE` for non-length empty tool calls).
- Updated `pruneAnchorToCharLimit` drop order to `mentioned_addrs_urls -> verified_addrs_urls -> failed_cmds -> compacted_ptrs -> files_written` down to `0` items.

### Fixed

- Classify `codemode` errors by the authoritative final `Script error:\n<cause>` block (requiring `<cause>` to start with `Script timed out`) before falling back to standalone diagnostic lines, so ordinary script exceptions whose stdout quotes `"Script timed out"` are never mislabeled as timeouts (Audit5 S1).
- Inspect `details.fullOutputPath` via bounded tail reading (`readTailTextIfReadable`) when host Pi `codemode` (`max_output_tokens`) truncates output before extension `tool_result` hooks run, preserving timeout detection and `timeout_note` recovery (Audit5 S2).
- Measure actual minimal `CtxPtrRecord` header byte length for the active `spillDir`/`displayDir` in `admitMixedToolBlocks` and demote kept runs on header-fit retry, keeping mixed text+image blocks within budget across long directory paths (Audit5 S3).
- Co-budget `codemode` body text and timeout summaries (`fitContentAndCodemodeSummary`) against the active model window's admission allowance (`ctx.bMax` / occupancy-adjusted cap, updating live on `model_select`), spilling unspilled body text as a lossless `CtxPtrRecord` when needed so small-window (`8k`) messages remain `<= 4,096 B` while large windows scale up to `<= 64 KiB` (Audit5 S4a).
- Enforce explicit `maxBytes` strictly in `formatCodemodeSummary` even when `0` call entries and a long `calls_ptr` path exceed `maxBytes` (e.g. `maxBytes = 256`), unlinking unused spill files and falling back to compact valid JSON (Audit5 S4b).
- Persist `details.calls` verbatim and losslessly in `calls_ptr` JSON files (`args`, `error`, unrounded `durationMs`, and all host fields intact) while keeping inline `completed_calls` previews compact (Audit5 S5).
- Respect explicit boolean `false` overrides on `ctx-force-prune-thinking` via Pi's `setFlagValue` SDK even when `initialConfig.forcePruneThinking` was `true`, refreshing live flag values across turn hooks (Audit5 S6).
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
