import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runsAiCreditsStatus } from "../../extensions/spend/lib/ai-credits.ts";
import { usageBreakdown } from "../../extensions/spend/lib/usage-breakdown.ts";
import { loadSpendHistory } from "../../extensions/spend/lib/usage-history.ts";
import { defaultWorkflowRoot, listWorkflowRunFiles, readWorkflowRunRecords, sessionWorkflowRuns } from "../../extensions/spend/lib/workflow-spend.ts";

const SINCE = new Date("2026-12-01T00:00:00Z");
const RECENT = new Date("2026-12-14T12:00:00Z");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-spend-"));
	try {
		return await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function writeFileAt(file: string, content: string, mtime = RECENT): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content, "utf8");
	await fs.utimes(file, mtime, mtime);
}

function v2Head(overrides: Record<string, unknown> = {}, indexOverrides: Record<string, unknown> = {}) {
	return {
		format: "pi-workflow-run-v2",
		generation: "gen-1",
		sequence: 2,
		bytes: 128,
		hash: "abc",
		keys: ["runId", "agents"],
		summary: { total: 2, done: 2 },
		index: {
			runId: "run-1",
			workflowName: "pr61_audit",
			sessionId: "sess-1",
			parentSessionId: "sess-1",
			parentSessionFile: "/tmp/sessions/--proj--/sess-1.jsonl",
			status: "completed",
			startedAt: "2026-12-14T11:00:00.000Z",
			completedAt: "2026-12-14T11:10:00.000Z",
			tokenUsage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 10, cost: 0.75 },
			...indexOverrides,
		},
		...overrides,
	};
}

function v2Event(generation: string, sequence: number, length: number, set: [number, unknown][]) {
	return JSON.stringify({ generation, sequence, delta: { arrays: { agents: { length, set } } } });
}

function fakeCtx(sessionId?: string, sessionFile?: string) {
	return {
		sessionManager: {
			getEntries: () => [],
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
		},
	} as never;
}

let savedAgentDir: string | undefined;
beforeEach(() => {
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	delete process.env.PI_CODING_AGENT_DIR;
});
afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});

test("defaultWorkflowRoot follows PI_CODING_AGENT_DIR when set, otherwise ~/.pi/workflows", () => {
	assert.equal(defaultWorkflowRoot(), path.join(os.homedir(), ".pi", "workflows"));
	process.env.PI_CODING_AGENT_DIR = "/custom/pi-agent";
	assert.equal(defaultWorkflowRoot(), path.join("/custom/pi-agent", "workflows"));
});

test("listWorkflowRunFiles ignores backups, logs and event logs, and returns empty when missing", async () => {
	await withTempDir(async (wfRoot) => {
		assert.deepEqual(await listWorkflowRunFiles(path.join(wfRoot, "missing")), { files: [], unlistable: 0 });
		const runsDir = path.join(wfRoot, "projects", "demo-1234", "runs");
		await writeFileAt(path.join(runsDir, "a.json"), "{}");
		await writeFileAt(path.join(runsDir, "a.json.bak"), "{}");
		await writeFileAt(path.join(runsDir, "a.json.events.jsonl"), "");
		await writeFileAt(path.join(runsDir, "a.log"), "");
		await writeFileAt(path.join(runsDir, "a.json.result-deadbeef"), "");
		const listed = await listWorkflowRunFiles(wfRoot);
		assert.deepEqual(listed, { files: [path.join(runsDir, "a.json")], unlistable: 0 });
	});
});

test("v2 delta replay reconstructs per-agent model spend, ignores foreign generations, and counts threaded calls distinctly", async () => {
	await withTempDir(async (wfRoot) => {
		const runFile = path.join(wfRoot, "projects", "p1", "runs", "run-1.json");
		await writeFileAt(runFile, JSON.stringify(v2Head()));
		const lines = [
			// Foreign generation must be ignored.
			v2Event("stale-gen", 1, 1, [[0, { callId: "run-1:0", model: "openai/bad", tokenUsage: { cost: 99 } }]]),
			// Initial in-progress write, later overwritten with final usage.
			v2Event("gen-1", 1, 1, [[0, { callId: "run-1:0", model: "github-copilot/gpt-6.1-sol", tokenUsage: { input: 1, cost: 0.01 } }]]),
			// Final agents: two threaded calls sharing sessionId with distinct callIds + one gemini synthesis call + one truncated slot.
			v2Event("gen-1", 2, 4, [
				[0, { callId: "run-1:0", sessionId: "thread-s1", model: "github-copilot/gpt-6.1-sol", tokenUsage: { input: 40, output: 20, cost: 0.25 }, endedAt: "2026-12-14T11:02:00.000Z", history: [{ role: "user" }, { role: "assistant" }, { role: "assistant" }] }],
				[1, { callId: "run-1:1", sessionId: "thread-s1", model: "github-copilot/gpt-6.1-sol", tokenUsage: { input: 30, output: 10, cost: 0.15 }, endedAt: "2026-12-14T11:04:00.000Z" }],
				[2, { callId: "run-1:2", sessionId: "synth-s2", model: "github-copilot/gemini-4-neon", tokenUsage: { input: 30, output: 20, cacheRead: 200, cost: 0.35 }, endedAt: "2026-12-14T11:08:00.000Z" }],
				[3, { callId: "run-1:3", model: "github-copilot/gpt-6.1-sol", tokenUsage: { cost: 5 } }],
			]),
			// Truncate length to 3 so slot 3 is dropped.
			v2Event("gen-1", 3, 3, []),
		];
		await writeFileAt(`${runFile}.events.jsonl`, `${lines.join("\n")}\n`);

		const runs = sessionWorkflowRuns(fakeCtx("sess-1"), wfRoot);
		assert.equal(runs.length, 3);
		assert.equal(runs[0].messages, 2);
		const breakdown = usageBreakdown(runs);
		assert.ok(Math.abs(breakdown.total.usd - 0.75) < 1e-9);
		assert.ok(Math.abs(breakdown.total.credits - 75) < 1e-9);
		assert.deepEqual(
			breakdown.byAgent.map((r) => [r.label, r.model, Number(r.usd.toFixed(2))]),
			[
				["workflow:pr61_audit", "github-copilot/gpt-6.1-sol", 0.4],
				["workflow:pr61_audit", "github-copilot/gemini-4-neon", 0.35],
			],
		);
		assert.equal(runsAiCreditsStatus(runs), "GitHub Copilot: 75.0 AI credits");
	});
});

test("sessionWorkflowRuns matches parentSessionFile, legacy sessionId, and skips other sessions or missing identity", async () => {
	await withTempDir(async (wfRoot) => {
		const runsDir = path.join(wfRoot, "projects", "p1", "runs");
		const legacyRun = {
			runId: "legacy-1",
			workflowName: "legacy_wf",
			sessionId: "legacy-sess",
			startedAt: "2026-12-14T11:00:00.000Z",
			agents: [{ callId: "legacy-1:0", model: "github-copilot/gemini-4-neon", tokenUsage: { input: 10, output: 5, cost: 0.2 } }],
		};
		await writeFileAt(path.join(runsDir, "legacy-1.json"), JSON.stringify(legacyRun));

		const otherRun = v2Head({}, { runId: "other-1", parentSessionId: "other-sess", sessionId: "other-sess", parentSessionFile: "/tmp/other.jsonl" });
		await writeFileAt(path.join(runsDir, "other-1.json"), JSON.stringify(otherRun));

		// No session identity returns empty without error.
		assert.deepEqual(sessionWorkflowRuns(fakeCtx(undefined, undefined), wfRoot), []);
		// Matches legacy sessionId.
		const legacyRuns = sessionWorkflowRuns(fakeCtx("legacy-sess"), wfRoot);
		assert.equal(legacyRuns.length, 1);
		assert.equal(legacyRuns[0].agent, "workflow:legacy_wf");
		// Matches parentSessionFile even when sessionId differs; falls back to index.tokenUsage when .events.jsonl is absent.
		const byFile = sessionWorkflowRuns(fakeCtx("different-id", "/tmp/other.jsonl"), wfRoot);
		assert.equal(byFile.length, 1);
		assert.equal(byFile[0].usage.cost, 0.75);
	});
});

test("loadSpendHistory merges workflow runs, deduplicates replayed callIds, and skips persisted child session files already read", async () => {
	await withTempDir(async (tmp) => {
		const sessionRoot = path.join(tmp, "sessions");
		const wfRoot = path.join(tmp, "workflows");
		const persistedChild = path.join(sessionRoot, "--proj--", "child-1.jsonl");
		const mainSession = path.join(sessionRoot, "--proj--", "main.jsonl");

		await writeFileAt(
			mainSession,
			`${JSON.stringify({ type: "message", id: "m1", timestamp: "2026-12-14T11:00:00.000Z", message: { role: "assistant", provider: "github-copilot", model: "gemini-4-neon", usage: { input: 10, cost: { total: 0.1 } } } })}\n`,
		);
		await writeFileAt(
			persistedChild,
			`${JSON.stringify({ type: "message", id: "c1", timestamp: "2026-12-14T11:01:00.000Z", message: { role: "assistant", provider: "github-copilot", model: "gpt-6.1-sol", usage: { input: 20, cost: { total: 0.2 } } } })}\n`,
		);

		const run1 = path.join(wfRoot, "projects", "p1", "runs", "run-1.json");
		await writeFileAt(run1, JSON.stringify(v2Head()));
		await writeFileAt(
			`${run1}.events.jsonl`,
			`${v2Event("gen-1", 1, 2, [
				// Persisted child session already under sessionRoot -> must be skipped to avoid double-counting.
				[0, { callId: "run-1:0", model: "github-copilot/gpt-6.1-sol", sessionFile: persistedChild, tokenUsage: { input: 20, cost: 0.2 }, endedAt: "2026-12-14T11:01:00.000Z" }],
				// In-memory subagent -> must be counted.
				[1, { callId: "run-1:1", model: "github-copilot/gemini-4-neon", tokenUsage: { input: 50, cost: 0.5 }, endedAt: "2026-12-14T11:02:00.000Z" }],
			])}\n`,
		);

		// Resumed run replaying run-1:1 -> must be deduplicated by callId|endedAt.
		const run2 = path.join(wfRoot, "projects", "p1", "runs", "run-2.json");
		await writeFileAt(run2, JSON.stringify(v2Head({ generation: "gen-2" }, { runId: "run-2" })));
		await writeFileAt(
			`${run2}.events.jsonl`,
			`${v2Event("gen-2", 1, 2, [
				[0, { callId: "run-1:1", model: "github-copilot/gemini-4-neon", tokenUsage: { input: 50, cost: 0.5 }, endedAt: "2026-12-14T11:02:00.000Z" }],
				[1, { callId: "run-2:1", model: "github-copilot/gemini-4-neon", tokenUsage: { input: 30, cost: 0.3 }, endedAt: "2026-12-14T11:05:00.000Z" }],
			])}\n`,
		);

		const progress: [number, number][] = [];
		const history = await loadSpendHistory({
			root: sessionRoot,
			workflowRoot: wfRoot,
			since: SINCE,
			onProgress: (done, total) => void progress.push([done, total]),
		});
		assert.equal(history.aborted, false);
		assert.equal(history.unreadable, 0);
		assert.deepEqual(progress, [
			[1, 4],
			[2, 4],
			[3, 4],
			[4, 4],
		]);
		const breakdown = usageBreakdown(history.records.map((r) => r.run));
		// 0.10 (main) + 0.20 (persistedChild, counted once) + 0.50 (run-1:1, counted once) + 0.30 (run-2:1) = 1.10
		assert.ok(Math.abs(breakdown.total.usd - 1.1) < 1e-9, `expected 1.10, got ${breakdown.total.usd}`);
		assert.ok(Math.abs(breakdown.total.credits - 110) < 1e-9);
	});
});

test("readWorkflowRunRecords respects AbortSignal and filters out records older than since", async () => {
	await withTempDir(async (wfRoot) => {
		const runFile = path.join(wfRoot, "projects", "p1", "runs", "old.json");
		await writeFileAt(runFile, JSON.stringify({ runId: "old", workflowName: "old_wf", agents: [{ callId: "old:0", model: "github-copilot/m", tokenUsage: { cost: 1 }, endedAt: "2026-11-30T23:59:59.000Z" }] }));
		const res = await readWorkflowRunRecords({ file: runFile, since: SINCE, seenSessionFiles: new Set(), seenAgentKeys: new Set() });
		assert.deepEqual(res, { records: [], agentKeys: [] });

		const ac = new AbortController();
		ac.abort();
		const aborted = await readWorkflowRunRecords({ file: runFile, since: SINCE, seenSessionFiles: new Set(), seenAgentKeys: new Set(), signal: ac.signal });
		assert.equal(aborted, undefined);
	});
});
