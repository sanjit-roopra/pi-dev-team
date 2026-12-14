/**
 * Spend recorded by `pi-dynamic-workflows` run files under `<workflowRoot>/projects/<key>/runs/`.
 *
 * Reads both the v2 index-head + `.events.jsonl` delta format (`pi-workflow-run-v2`) and legacy
 * single-file JSON run records, turning each workflow agent's `tokenUsage` into a `SpendRun` on the
 * `"subagent"` thread so workflow spend shows up in `/spend session`, `/spend month` and the footer
 * GitHub Copilot AI credits status line.
 */
import { createReadStream, type Dirent, readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { costUsd, type PiUsage, positiveFiniteOrZero, type SpendRun, UNKNOWN_MODEL } from "./session-spend.ts";

/** Tools owned by `pi-dynamic-workflows` whose results may carry new workflow spend. */
export const WORKFLOW_TOOLS: ReadonlySet<string> = new Set(["workflow", "workflow_control"]);

const V2_FORMAT = "pi-workflow-run-v2";
const RUN_FILE_SUFFIX = ".json";
const EVENTS_SUFFIX = ".events.jsonl";
const MAX_CACHE_ENTRIES = 32;

const isNotFound = (err: unknown): boolean => (err as { code?: string } | undefined)?.code === "ENOENT";
const asRecord = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const asString = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const sortedByName = (dirents: readonly Dirent[]): Dirent[] => [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** The active `pi-dynamic-workflows` home directory, matching its own `workflowHomeDir()` layout. */
export function defaultWorkflowRoot(): string {
	if (process.env.PI_CODING_AGENT_DIR) return path.join(process.env.PI_CODING_AGENT_DIR, "workflows");
	return path.join(os.homedir(), ".pi", "workflows");
}

interface WorkflowRunMeta {
	runId: string;
	workflowName?: string;
	sessionId?: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	startedAt?: string;
	updatedAt?: string;
	completedAt?: string;
	tokenUsage?: PiUsage;
}

interface WorkflowAgent {
	callId?: string;
	model: string;
	usage: PiUsage;
	messages: number;
	startedAt?: string;
	endedAt?: string;
	sessionFile?: string;
}

interface ParsedRunHead {
	meta: WorkflowRunMeta;
	v2?: { generation: string; sequence: number };
	legacyAgents?: WorkflowAgent[];
}

export interface WorkflowSpendRecord {
	timestamp: string;
	run: SpendRun;
}

/** One workflow's display label in "By agent": groups its agents per model instead of flooding the chart. */
function workflowAgentLabel(workflowName: string | undefined): string {
	return workflowName ? `workflow:${workflowName}` : "workflow";
}

function hasPositiveUsage(usage: PiUsage | undefined): usage is PiUsage {
	if (!usage) return false;
	const tokens =
		positiveFiniteOrZero(usage.input) +
		positiveFiniteOrZero(usage.output) +
		positiveFiniteOrZero(usage.cacheRead) +
		positiveFiniteOrZero(usage.cacheWrite);
	return positiveFiniteOrZero(costUsd(usage)) > 0 || tokens > 0;
}

function parseUsage(raw: unknown): PiUsage | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	const usage: PiUsage = {
		input: typeof obj.input === "number" ? obj.input : undefined,
		output: typeof obj.output === "number" ? obj.output : undefined,
		cacheRead: typeof obj.cacheRead === "number" ? obj.cacheRead : undefined,
		cacheWrite: typeof obj.cacheWrite === "number" ? obj.cacheWrite : undefined,
		cost: typeof obj.cost === "number" ? obj.cost : asRecord(obj.cost) as { total?: number } | undefined,
	};
	return hasPositiveUsage(usage) ? usage : undefined;
}

function countAssistantTurns(history: unknown): number {
	if (!Array.isArray(history)) return 1;
	let count = 0;
	for (const entry of history) {
		if (asRecord(entry)?.role === "assistant") count++;
	}
	return count > 0 ? count : 1;
}

/** Projects a raw persisted agent row to the compact fields spend needs, dropping prompt/history text. */
function extractAgent(raw: unknown): WorkflowAgent | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	const usage = parseUsage(obj.tokenUsage);
	if (!usage) return undefined;
	return {
		callId: asString(obj.callId),
		model: asString(obj.model) ?? UNKNOWN_MODEL,
		usage,
		messages: countAssistantTurns(obj.history),
		startedAt: asString(obj.startedAt),
		endedAt: asString(obj.endedAt),
		sessionFile: asString(obj.sessionFile),
	};
}

function extractMeta(obj: Record<string, unknown>): WorkflowRunMeta | undefined {
	const runId = asString(obj.runId);
	if (!runId) return undefined;
	return {
		runId,
		workflowName: asString(obj.workflowName),
		sessionId: asString(obj.sessionId),
		parentSessionId: asString(obj.parentSessionId),
		parentSessionFile: asString(obj.parentSessionFile),
		startedAt: asString(obj.startedAt),
		updatedAt: asString(obj.updatedAt),
		completedAt: asString(obj.completedAt),
		tokenUsage: parseUsage(obj.tokenUsage),
	};
}

function parseV2Head(obj: Record<string, unknown>): ParsedRunHead | undefined {
	const index = asRecord(obj.index);
	const generation = asString(obj.generation);
	const sequence = typeof obj.sequence === "number" ? obj.sequence : 0;
	if (!index || !generation) return undefined;
	const meta = extractMeta(index);
	return meta ? { meta, v2: { generation, sequence } } : undefined;
}

function parseRunHead(text: string): ParsedRunHead | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return undefined;
	}
	const obj = asRecord(raw);
	if (!obj) return undefined;
	if (obj.format === V2_FORMAT) return parseV2Head(obj);
	if ("format" in obj) return undefined;
	const meta = extractMeta(obj);
	if (!meta) return undefined;
	const rawAgents = Array.isArray(obj.agents) ? obj.agents : [];
	return { meta, legacyAgents: rawAgents.map(extractAgent).filter((a): a is WorkflowAgent => a !== undefined) };
}

function applyAgentSetPairs(agents: (WorkflowAgent | undefined)[], setPairs: unknown): void {
	if (!Array.isArray(setPairs)) return;
	for (const pair of setPairs) {
		if (!Array.isArray(pair) || pair.length < 2) continue;
		const [idx, val] = pair;
		if (typeof idx === "number" && idx >= 0) agents[idx] = extractAgent(val);
	}
}

function applyAgentsDelta(agents: (WorkflowAgent | undefined)[], line: string, generation: string): void {
	if (!line.trim()) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return;
	}
	const ev = asRecord(parsed);
	if (!ev || ev.generation !== generation) return;
	const agentsDelta = asRecord(asRecord(asRecord(ev.delta)?.arrays)?.agents);
	if (!agentsDelta) return;
	if (typeof agentsDelta.length === "number" && agentsDelta.length >= 0) agents.length = agentsDelta.length;
	applyAgentSetPairs(agents, agentsDelta.set);
}

async function replayAgentsAsync(eventsFile: string, generation: string, signal: AbortSignal | undefined): Promise<WorkflowAgent[] | undefined> {
	const agents: (WorkflowAgent | undefined)[] = [];
	const input = createReadStream(eventsFile, { encoding: "utf8" });
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			if (signal?.aborted) return undefined;
			applyAgentsDelta(agents, line, generation);
		}
	} catch (err) {
		if (isNotFound(err)) return [];
		throw err;
	} finally {
		lines.close();
		input.destroy();
	}
	return agents.filter((a): a is WorkflowAgent => a !== undefined);
}

interface CachedV2Agents {
	generation: string;
	sequence: number;
	agents: WorkflowAgent[];
}

const syncAgentsCache = new Map<string, CachedV2Agents>();

function replayAgentsSyncCached(runFile: string, generation: string, sequence: number): WorkflowAgent[] {
	const cached = syncAgentsCache.get(runFile);
	if (cached && cached.generation === generation && cached.sequence === sequence) return cached.agents;
	let text: string;
	try {
		text = readFileSync(`${runFile}${EVENTS_SUFFIX}`, "utf8");
	} catch {
		return [];
	}
	const slots: (WorkflowAgent | undefined)[] = [];
	for (const line of text.split("\n")) applyAgentsDelta(slots, line, generation);
	const agents = slots.filter((a): a is WorkflowAgent => a !== undefined);
	if (syncAgentsCache.size >= MAX_CACHE_ENTRIES) {
		const oldest = syncAgentsCache.keys().next().value;
		if (oldest !== undefined) syncAgentsCache.delete(oldest);
	}
	syncAgentsCache.set(runFile, { generation, sequence, agents });
	return agents;
}

const agentKey = (agent: WorkflowAgent): string | undefined =>
	agent.callId ? `${agent.callId}|${agent.endedAt ?? agent.startedAt ?? ""}` : undefined;

const agentTimestamp = (agent: WorkflowAgent, meta: WorkflowRunMeta): string | undefined =>
	agent.endedAt ?? agent.startedAt ?? meta.completedAt ?? meta.updatedAt ?? meta.startedAt;

const runTimestamp = (meta: WorkflowRunMeta): string | undefined =>
	meta.completedAt ?? meta.updatedAt ?? meta.startedAt;

function toSpendRun(label: string, agent: WorkflowAgent): SpendRun {
	return { thread: "subagent", agent: label, model: agent.model, usage: agent.usage, messages: agent.messages };
}

function fallbackRun(meta: WorkflowRunMeta): SpendRun | undefined {
	if (!meta.tokenUsage) return undefined;
	return { thread: "subagent", agent: workflowAgentLabel(meta.workflowName), model: UNKNOWN_MODEL, usage: meta.tokenUsage, messages: 0 };
}

/** Lists every workflow run `.json` file under `<workflowRoot>/projects/<key>/runs/`. */
export async function listWorkflowRunFiles(workflowRoot: string): Promise<{ files: string[]; unlistable: number }> {
	const projectsDir = path.join(workflowRoot, "projects");
	const files: string[] = [];
	let unlistable = 0;
	let projectDirents: Dirent[];
	try {
		projectDirents = await readdir(projectsDir, { withFileTypes: true });
	} catch (err) {
		if (isNotFound(err)) return { files, unlistable };
		return { files, unlistable: 1 };
	}
	for (const project of sortedByName(projectDirents).filter((d) => d.isDirectory())) {
		const runsDir = path.join(projectsDir, project.name, "runs");
		try {
			const dirents = await readdir(runsDir, { withFileTypes: true });
			for (const entry of sortedByName(dirents)) {
				if (entry.isFile() && entry.name.endsWith(RUN_FILE_SUFFIX)) files.push(path.join(runsDir, entry.name));
			}
		} catch (err) {
			if (!isNotFound(err)) unlistable++;
		}
	}
	return { files, unlistable };
}

function listWorkflowRunFilesSync(workflowRoot: string): string[] {
	const projectsDir = path.join(workflowRoot, "projects");
	let projectDirents: Dirent[];
	try {
		projectDirents = readdirSync(projectsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const project of sortedByName(projectDirents).filter((d) => d.isDirectory())) {
		const runsDir = path.join(projectsDir, project.name, "runs");
		try {
			for (const entry of sortedByName(readdirSync(runsDir, { withFileTypes: true }))) {
				if (entry.isFile() && entry.name.endsWith(RUN_FILE_SUFFIX)) files.push(path.join(runsDir, entry.name));
			}
		} catch {
			// skip unreadable or missing runs dir
		}
	}
	return files;
}

function matchesSession(meta: WorkflowRunMeta, sessionId: string | undefined, resolvedSessionFile: string | undefined): boolean {
	if (sessionId && (meta.parentSessionId === sessionId || (!meta.parentSessionId && meta.sessionId === sessionId))) {
		return true;
	}
	if (resolvedSessionFile && meta.parentSessionFile && path.resolve(meta.parentSessionFile) === resolvedSessionFile) {
		return true;
	}
	return false;
}

function readHeadSync(file: string): ParsedRunHead | undefined {
	try {
		return parseRunHead(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function collectRunAgents(file: string, head: ParsedRunHead, seenKeys: Set<string>, runs: SpendRun[]): void {
	const agents = head.v2 ? replayAgentsSyncCached(file, head.v2.generation, head.v2.sequence) : (head.legacyAgents ?? []);
	const label = workflowAgentLabel(head.meta.workflowName);
	for (const agent of agents) {
		const key = agentKey(agent);
		if (key !== undefined && seenKeys.has(key)) continue;
		if (key !== undefined) seenKeys.add(key);
		runs.push(toSpendRun(label, agent));
	}
	if (agents.length === 0) {
		const fb = fallbackRun(head.meta);
		if (fb) runs.push(fb);
	}
}

/**
 * Workflow spend belonging to the current pi session, for `/spend session` and the live footer
 * status line. Returns `[]` without touching disk when the session manager exposes no identity.
 */
export function sessionWorkflowRuns(ctx: ExtensionContext, workflowRoot = defaultWorkflowRoot()): SpendRun[] {
	const sm = ctx.sessionManager as unknown as { getSessionId?: () => string | undefined; getSessionFile?: () => string | undefined } | undefined;
	const sessionId = asString(sm?.getSessionId?.());
	const rawSessionFile = asString(sm?.getSessionFile?.());
	if (!sessionId && !rawSessionFile) return [];
	const resolvedSessionFile = rawSessionFile ? path.resolve(rawSessionFile) : undefined;

	const runs: SpendRun[] = [];
	const seenKeys = new Set<string>();
	for (const file of listWorkflowRunFilesSync(workflowRoot)) {
		const head = readHeadSync(file);
		if (head && matchesSession(head.meta, sessionId, resolvedSessionFile)) {
			collectRunAgents(file, head, seenKeys, runs);
		}
	}
	return runs;
}

export interface ReadWorkflowFileOptions {
	file: string;
	since: Date;
	seenSessionFiles: ReadonlySet<string>;
	seenAgentKeys: ReadonlySet<string>;
	signal?: AbortSignal;
}

function isDuplicateKey(key: string | undefined, seen: ReadonlySet<string>, local: ReadonlySet<string>): boolean {
	return key !== undefined && (seen.has(key) || local.has(key));
}

function isAlreadyCounted(agent: WorkflowAgent, seenSessionFiles: ReadonlySet<string>): boolean {
	return Boolean(agent.sessionFile && seenSessionFiles.has(path.resolve(agent.sessionFile)));
}

function appendFallbackRecord(meta: WorkflowRunMeta, sinceMs: number, records: WorkflowSpendRecord[]): void {
	const fb = fallbackRun(meta);
	const timestamp = runTimestamp(meta);
	if (fb && timestamp && Date.parse(timestamp) >= sinceMs) records.push({ timestamp, run: fb });
}

function collectWorkflowRecords(
	meta: WorkflowRunMeta,
	agents: readonly WorkflowAgent[],
	sinceMs: number,
	seenSessionFiles: ReadonlySet<string>,
	seenAgentKeys: ReadonlySet<string>,
): { records: WorkflowSpendRecord[]; agentKeys: string[] } {
	const label = workflowAgentLabel(meta.workflowName);
	const records: WorkflowSpendRecord[] = [];
	const fileKeys = new Set<string>();
	for (const agent of agents) {
		if (isAlreadyCounted(agent, seenSessionFiles)) continue;
		const timestamp = agentTimestamp(agent, meta);
		if (!timestamp || !(Date.parse(timestamp) >= sinceMs)) continue;
		const key = agentKey(agent);
		if (isDuplicateKey(key, seenAgentKeys, fileKeys)) continue;
		if (key !== undefined) fileKeys.add(key);
		records.push({ timestamp, run: toSpendRun(label, agent) });
	}
	if (agents.length === 0) appendFallbackRecord(meta, sinceMs, records);
	return { records, agentKeys: [...fileKeys] };
}

/**
 * Reads one workflow run file's spend records since `since`, skipping agents whose persisted child
 * session file was already counted in `seenSessionFiles` or whose `callId` key is in `seenAgentKeys`.
 * Returns `undefined` when aborted via `signal`.
 */
export async function readWorkflowRunRecords({
	file,
	since,
	seenSessionFiles,
	seenAgentKeys,
	signal,
}: ReadWorkflowFileOptions): Promise<{ records: WorkflowSpendRecord[]; agentKeys: string[] } | undefined> {
	if (signal?.aborted) return undefined;
	const text = await readFile(file, "utf8");
	if (signal?.aborted) return undefined;
	const head = parseRunHead(text);
	if (!head) throw new Error(`Invalid workflow run record: ${file}`);

	const agents = head.v2 ? await replayAgentsAsync(`${file}${EVENTS_SUFFIX}`, head.v2.generation, signal) : (head.legacyAgents ?? []);
	if (!agents) return undefined;
	return collectWorkflowRecords(head.meta, agents, since.getTime(), seenSessionFiles, seenAgentKeys);
}
