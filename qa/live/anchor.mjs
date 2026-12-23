import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

export async function run({ root, workDir }) {
	const epochMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "epoch.js")).href
	);
	const makeEntry = (id, message) => ({
		sourceEntry: { id, type: "message", message },
		messages: [message],
	});
	let samples = 0;

	// 1. Real Bash short-circuit: printf succeeds so curl never runs -> URL ONLY in mentioned, NEVER verified.
	const cmd =
		"printf 'https://example.org/test' || curl https://example.org/test";
	let stdout = "";
	await createLocalBashOperations().exec(cmd, process.cwd(), {
		onData: (b) => {
			stdout += b.toString();
		},
	});
	const shortCircuitAnchor = epochMod.buildStateAnchor({
		entries: [
			makeEntry("a0", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "bash",
						id: "k1",
						arguments: { command: cmd },
					},
				],
			}),
			makeEntry("r0", {
				role: "toolResult",
				toolCallId: "k1",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: stdout }],
			}),
		],
		epoch: 1,
		compactedPtrs: [],
		rhoHat: 0.42,
	});
	assert.ok(
		!shortCircuitAnchor.verified_addrs_urls.includes(
			"https://example.org/test",
		),
	);
	assert.ok(
		shortCircuitAnchor.mentioned_addrs_urls?.includes(
			"https://example.org/test",
		),
	);
	samples += 1;

	// 2. Direct single probe puts URL ONLY in verified (strictly mutually exclusive).
	const directAnchor = epochMod.buildStateAnchor({
		entries: [
			makeEntry("a0", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "bash",
						id: "k2",
						arguments: { command: "curl -sS https://example.org/ok" },
					},
				],
			}),
			makeEntry("r0", {
				role: "toolResult",
				toolCallId: "k2",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "fetched https://example.org/ok" }],
			}),
		],
		epoch: 1,
		compactedPtrs: [],
		rhoHat: 0.42,
	});
	assert.ok(
		directAnchor.verified_addrs_urls.includes("https://example.org/ok"),
	);
	assert.ok(
		!(directAnchor.mentioned_addrs_urls ?? []).includes(
			"https://example.org/ok",
		),
	);
	samples += 1;

	// 3. URL prefix must NOT match verified.
	const prefixAnchor = epochMod.buildStateAnchor({
		entries: [
			makeEntry("a0", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "bash",
						id: "k3",
						arguments: { command: "curl https://example.org/full/path" },
					},
				],
			}),
			makeEntry("r0", {
				role: "toolResult",
				toolCallId: "k3",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "see https://example.org/full" }],
			}),
		],
		epoch: 1,
		compactedPtrs: [],
		rhoHat: 0.42,
	});
	assert.ok(
		!prefixAnchor.verified_addrs_urls.includes("https://example.org/full"),
	);
	samples += 1;

	// 4. Incomplete nestedCalls must NOT confirm writes.
	const nestedAnchor = epochMod.extractConfirmedWrites([
		makeEntry("n0", {
			role: "toolResult",
			toolCallId: "cm1",
			toolName: "codemode",
			isError: false,
			content: [{ type: "text", text: "ok" }],
			nestedCalls: {
				complete: false,
				calls: [
					{
						name: "write",
						status: "ok",
						arguments: { path: "untrusted.ts" },
					},
				],
			},
		}),
	]);
	assert.deepEqual(nestedAnchor.filesWritten, []);
	samples += 1;

	// 5. Sensitive credentials redacted in failed_cmds.
	const fakeBearer = ["SECRET", "TOKEN", "1234"].join("_");
	const authHeader = ["Authorization", `Bearer ${fakeBearer}`].join(": ");
	const secretCmd = `curl -H '${authHeader}' https://u:p@api.test?token=mysecret`;
	const secretAnchor = epochMod.buildStateAnchor({
		entries: [
			makeEntry("s0", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "bash",
						id: "k4",
						arguments: {
							command: secretCmd,
						},
					},
				],
			}),
			makeEntry("s1", {
				role: "toolResult",
				toolCallId: "k4",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "401" }],
			}),
		],
		epoch: 1,
		compactedPtrs: [],
		rhoHat: 0.42,
	});
	const serialized = JSON.stringify(secretAnchor);
	assert.ok(!serialized.includes("SECRET_TOKEN_1234"));
	assert.ok(!serialized.includes("mysecret"));
	assert.ok(!serialized.includes("u:p@"));
	samples += 1;

	// 6. Unauthenticated/unreadable spill pointer excluded from compacted_ptrs.
	const fakeFile = path.join(workDir, "unauth.log");
	fs.writeFileSync(fakeFile, "x".repeat(100));
	const ptrHeader = JSON.stringify({
		ctx_ptr: true,
		ptr: fakeFile,
		bytes: 100,
		est_tok: 40,
		gz_ratio: 0.2,
		uniq_line_ratio: 0.2,
		entropy: 0.2,
		exit_code: 0,
		cmd_sig: "",
		anchors: [],
		restore: "",
	});
	const unauthAnchor = epochMod.buildStateAnchor({
		entries: [
			makeEntry("p0", {
				role: "toolResult",
				toolCallId: "kp",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: ptrHeader }],
			}),
		],
		epoch: 1,
		compactedPtrs: [],
		rhoHat: 0.42,
		spillDir: workDir,
	});
	assert.ok(!unauthAnchor.compacted_ptrs.includes(fakeFile));
	samples += 1;

	return {
		samples,
		metrics: {
			short_circuit_not_verified: true,
			mutually_exclusive_sets: true,
			prefix_rejected: true,
			incomplete_nested_rejected: true,
			secrets_redacted: true,
			unauth_ptr_excluded: true,
		},
	};
}
