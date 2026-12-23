import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root }) {
	const hazMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "hazard.js")).href
	);
	const cfgMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "config.js")).href
	);
	let samples = 0;

	// Exact replay.mjs repro: 64 slots of 100ms, predict 7400ms, then record 6500ms.
	let st = hazMod.createHazardStreamState(0);
	for (let i = 0; i <= 64; i += 1) {
		st = hazMod.recordChunkInterval(st, i * 100);
	}
	const snapBefore = Array.from(st.intervalsMs);
	const phiPred = hazMod.computePhiSuspicion(
		st,
		7400,
		cfgMod.deriveFailFastPolicy({}),
		7400,
	);
	assert.ok(Number.isFinite(phiPred));
	assert.deepEqual(
		Array.from(st.intervalsMs),
		snapBefore,
		"prediction mutated caller ring buffer",
	);
	const next = hazMod.recordChunkInterval(st, 6500);
	const actualSum = next.intervalsMs.reduce((s, v) => s + v, 0);
	assert.equal(next.sum, actualSum, `sum ${next.sum} !== actual ${actualSum}`);
	assert.equal(next.count, 64);
	samples += 2;

	// Repeated predictions, same timestamp, rollback, NaN/Infinity safety.
	const phiAgain = hazMod.computePhiSuspicion(
		st,
		9000,
		cfgMod.deriveFailFastPolicy({}),
		9000,
	);
	assert.ok(Number.isFinite(phiAgain));
	assert.deepEqual(Array.from(st.intervalsMs), snapBefore);
	const rb = hazMod.recordChunkInterval(next, 100);
	assert.equal(rb.lastChunkMs, next.lastChunkMs);
	const nanSt = hazMod.recordChunkInterval(next, Number.NaN);
	assert.equal(nanSt.lastChunkMs, next.lastChunkMs);
	assert.equal(
		nanSt.sum,
		nanSt.intervalsMs.reduce((s, v) => s + v, 0),
	);
	samples += 3;

	return {
		samples,
		metrics: {
			ring_sum: next.sum,
			ring_actual: actualSum,
			prediction_pure: true,
		},
	};
}
