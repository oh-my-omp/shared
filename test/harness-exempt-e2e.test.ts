import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { HARNESS_PROVIDER, runOmpScenario, type ScenarioReport } from "../lib/harness/omp-runner.ts";
import { checkPrefixTransition, type PolicedSnapshot } from "../lib/harness/prefix-oracle.ts";
import { HARNESS_MODEL_ID, type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { matches, type Predicate, type RpcScenarioSpec, type ScenarioRule } from "../lib/harness/scenario.ts";

const OMOMP = path.resolve(import.meta.dir, "..", "..");
const OMP_CONFIG = path.join(OMOMP, "omp-config", "agent");
const SUBAGENT_MORE = path.join(OMOMP, "omp-subagent-more");
const SYSTEM_PROMPT_REPLACE = path.join(OMP_CONFIG, "extensions-last", "system-prompt-replace", "index.ts");
const TOOL_TOPICS = path.join(OMP_CONFIG, "extensions", "tool-topics", "index.ts");
const ASK_MORE = path.join(OMOMP, "omp-ask-more", "index.ts");
const TODO_MORE = path.join(OMOMP, "omp-todo-more", "index.ts");
const UNGATED_PLUGINS = [
	{ file: "fork-task.ts", module: "fork-task", install: "registerForkTask" },
	{ file: "user-prompt-inject.ts", module: "user-prompt-inject", install: "installUserPromptInject" },
] as const;
const REAL_OMP_TIMEOUT_MS = 90_000;
const CALLS_UNDECLARED_TOOLS = "claude-opus-5-6";
const SUMMARY_TEXT = "harness compact summary";
const DEFAULT_REPLACE_MISS = /REPLACE-SYSTEM-default\.yml\[\d+\] (?:literal|regex) .* found no target in the system prompt/;
const NO_TITLE_MODEL = /title-generator: no title model found/;
const EXIT_WITH_RUNNING_CHILD = /Session exit recorded/;
const DROP_TOOL_LATE = [
	'import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";',
	"const guarded = new WeakSet();",
	"export default function dropToolLate(pi) {",
	'\tpi.on("before_agent_start", (_event, ctx) => {',
	'\t\tif (ctx.agent.kind !== "sub") return;',
	"\t\tconst session = AgentRegistry.global().get(ctx.agent.id)?.session;",
	"\t\tif (!session || guarded.has(session)) return;",
	"\t\tguarded.add(session);",
	"\t\tsession.agent.addBeforeModelCallHook(async () => {",
	"\t\t\tconst enabled = session.getEnabledToolNames();",
	'\t\t\tif (enabled.includes("glob")) await session.setActiveToolsByName(enabled.filter((name) => name !== "glob"));',
	"\t\t});",
	"\t});",
	"}",
	"",
].join("\n");

let provider: HarnessProvider | undefined;
let forkTask = "";
let userPromptInject = "";
const owned: string[] = [];

function harness(): HarnessProvider {
	if (provider === undefined) throw new Error("exempt e2e setup did not finish");
	return provider;
}

async function ownedCwd(files: Readonly<Record<string, string>>): Promise<string> {
	const cwd = await mkdtemp("/tmp/omomp-exempt-e2e-");
	owned.push(cwd);
	for (const [relative, content] of Object.entries(files)) {
		const target = path.join(cwd, relative);
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, content);
	}
	return cwd;
}

function subagentModelSettings(modelId: string): Readonly<Record<string, unknown>> {
	const model = `${HARNESS_PROVIDER}/${modelId}`;
	return { modelRoles: { default: model }, task: { perCallModel: "on", perCallModelAllow: [model] } };
}

function bash(id: string, command: string): ScenarioRule["action"] {
	return { kind: "emit_tool_calls", calls: [{ id, name: "bash", args: { command } }] };
}

function text(reply: string): ScenarioRule["action"] {
	return { kind: "emit_text", text: reply };
}

async function run(spec: RpcScenarioSpec): Promise<ScenarioReport> {
	const report = await runOmpScenario(harness(), spec);
	console.info(JSON.stringify({ id: report.id, durationMs: report.durationMs, requests: report.snapshots.length, hits: report.ruleHits }));
	expect(report.hostDiagnostics).toEqual([]);
	expect(report.exitCode).toBe(0);
	expect(report.prefixViolations).toEqual([]);
	return report;
}

function lane(report: ScenarioReport, name: string): readonly PolicedSnapshot[] {
	return report.snapshots.filter((entry) => entry.lane === name);
}

function everyCarries(entries: readonly PolicedSnapshot[], predicate: Predicate): boolean {
	return entries.length > 0 && entries.every((entry) => matches(predicate, entry.snapshot));
}

function headReminders({ messages }: PolicedSnapshot["snapshot"]): string[] {
	return messages.filter((message) => message.rawJson.includes("omomp.shared/request-head")).map((message) => message.rawJson);
}

function strictAfterFirst(entries: readonly PolicedSnapshot[]): void {
	expect(entries.length).toBeGreaterThanOrEqual(2);
	expect(entries.slice(1).map((entry) => entry.policy)).toEqual(entries.slice(1).map(() => "strict-append"));
}

beforeAll(async () => {
	provider = startHarnessProvider();
	const dir = await ownedCwd(
		Object.fromEntries(
			UNGATED_PLUGINS.map(({ file, module, install }) => {
				const source = path.join(SUBAGENT_MORE, "extensions", module, "index.ts");
				return [file, `import { ${install} } from ${JSON.stringify(source)};\nexport default (pi) => ${install}(pi);\n`];
			}),
		),
	);
	forkTask = path.join(dir, "fork-task.ts");
	userPromptInject = path.join(dir, "user-prompt-inject.ts");
});

afterAll(async () => {
	await Promise.all(owned.map((dir) => rm(dir, { recursive: true, force: true })));
	await provider?.stop();
});

describe("CACHE-PREFIX-EXEMPT fast E2E against real omp --mode rpc", () => {
	test(
		"omp-config system-prompt-replace: a matched rule file rewrites the base prompt identically on every turn",
		async () => {
			const marker = "HARNESS-REPLACED-LINE";
			const cwd = await ownedCwd({ "REPLACE-SYSTEM-harness.yml": `- regex: "^[^\\\\n]+"\n  replace: "${marker}"\n` });
			const report = await run({
				id: "exempt-system-prompt-replace",
				api: "anthropic-messages",
				extensions: [SYSTEM_PROMPT_REPLACE],
				cwd,
				allowedLogs: [DEFAULT_REPLACE_MISS],
				driverSteps: [
					{ kind: "prompt", text: "turn one" },
					{ kind: "prompt", text: "turn two" },
				],
				rules: [
					{ when: { kind: "turnIndex", equals: 0 }, action: bash("call-replace", "printf replace-step") },
					{ when: { kind: "fallback" }, action: text("ok") },
				],
			});
			const main = lane(report, "main");
			strictAfterFirst(main);
			expect(main.length).toBeGreaterThanOrEqual(3);
			expect(main.every((entry) => entry.snapshot.systemBlocks[0]?.startsWith(marker) === true)).toBe(true);
			expect(main.some((entry) => matches({ kind: "hasSystemReminder", source: "omomp.shared/request-head" }, entry.snapshot))).toBe(false);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"omp-config tool-topics: rewritten tool descriptions stay byte-identical across turns",
		async () => {
			const report = await run({
				id: "exempt-tool-topics",
				api: "anthropic-messages",
				extensions: [TOOL_TOPICS],
				settings: { inlineToolDescriptors: "on" },
				driverSteps: [
					{ kind: "prompt", text: "turn one" },
					{ kind: "prompt", text: "turn two" },
				],
				rules: [
					{ when: { kind: "turnIndex", equals: 0 }, action: bash("call-topics", "printf topics-step") },
					{ when: { kind: "fallback" }, action: text("ok") },
				],
			});
			const main = lane(report, "main");
			strictAfterFirst(main);
			expect(everyCarries(main, { kind: "containsText", text: "`help://read/archives`", scope: "system" })).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"omp-ask-more: the ask rule appended to a user skill prompt stays byte-identical across turns",
		async () => {
			const cwd = await ownedCwd({
				".omp/skills/harness-ask/SKILL.md":
					"---\nname: harness-ask\ndescription: Harness skill that asks the user\n---\nAsk the user which harness to run.\n",
			});
			const report = await run({
				id: "exempt-ask-skill",
				api: "anthropic-messages",
				extensions: [ASK_MORE],
				cwd,
				settings: { skills: { customDirectories: [path.join(cwd, ".omp", "skills")] } },
				driverSteps: [
					{ kind: "prompt", text: "/skill:harness-ask now" },
					{ kind: "prompt", text: "follow up" },
				],
				rules: [
					{ when: { kind: "turnIndex", equals: 0 }, action: bash("call-skill", "printf skill-step") },
					{ when: { kind: "fallback" }, action: text("ok") },
				],
			});
			const main = lane(report, "main");
			strictAfterFirst(main);
			expect(main.length).toBeGreaterThanOrEqual(3);
			expect(everyCarries(main, { kind: "containsText", text: "MUST go through the `ask` tool", scope: "messages" })).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"omp-todo-more: the rewritten eager todo prelude stays byte-identical across turns",
		async () => {
			const report = await run({
				id: "exempt-todo-eager",
				api: "anthropic-messages",
				extensions: [TODO_MORE],
				settings: { todo: { eager: "preferred" } },
				driverSteps: [
					{ kind: "prompt", text: "plan the harness work" },
					{ kind: "prompt", text: "what is next" },
				],
				rules: [
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [
								{
									id: "call-todo",
									name: "todo",
									args: {
										goal: { title: "Ship harness", summary: "fast e2e", acceptance: "all green" },
										add: [{ title: "Write codecs", detail: "three wires", minutes: 5 }],
									},
								},
							],
						},
					},
					{ when: { kind: "fallback" }, action: text("ok") },
				],
			});
			const main = lane(report, "main");
			strictAfterFirst(main);
			expect(main.length).toBeGreaterThanOrEqual(3);
			expect(
				everyCarries(main, {
					kind: "containsText",
					text: "discussion, investigation, explanation and questions need no todo",
					scope: "messages",
				}),
			).toBe(true);
			expect(report.toolResults.map((result) => [result.toolName, result.isError])).toEqual([["todo", false]]);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"omp-subagent-more user-prompt-inject: the root-prompt block prepended to a subagent stays byte-identical across its turns",
		async () => {
			const cwd = await ownedCwd({ "PROMPT-INJECT-harness.md": '---\ntarget: "*"\n---\nharness inject {{user_prompt[0]}}\n' });
			const injected = { kind: "containsText", text: '<user-prompt-inject name="harness">', scope: "messages" } as const;
			const report = await run({
				id: "exempt-user-prompt-inject",
				api: "anthropic-messages",
				extensions: [userPromptInject],
				cwd,
				allowedLogs: [NO_TITLE_MODEL],
				driverSteps: [{ kind: "prompt", text: "spawn child please" }],
				rules: [
					{
						when: { kind: "all", of: [injected, { kind: "lastToolResult", contains: "inject-step" }] },
						lane: "child",
						action: text("child done"),
					},
					{ when: injected, lane: "child", action: bash("call-inject-step", "printf inject-step") },
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-task", name: "task", args: { agent: "task", task: "inject child marker", solutionSpace: "none" } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "task" },
						action: { kind: "emit_tool_calls", calls: [{ id: "call-wait", name: "wait", args: {} }] },
					},
					{ when: { kind: "fallback" }, action: text("main ok") },
				],
			});
			const child = lane(report, "child");
			strictAfterFirst(child);
			expect(
				child.every((entry) => entry.snapshot.messages[0]?.contentWithoutCacheControlJson.includes("harness inject spawn child please")),
			).toBe(true);
			expect(lane(report, "main").some((entry) => matches(injected, entry.snapshot))).toBe(false);
			expect(report.toolResults.map((result) => [result.toolName, result.isError])).toEqual([
				["task", false],
				["wait", false],
			]);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"omp-subagent-more fork-task: the fork child keeps the parent's system prompt byte for byte across its turns",
		async () => {
			const cwd = await ownedCwd({
				"PROMPT-INJECT-harness.md": '---\ntarget: "*"\n---\nharness fork inject {{user_prompt[0]}}\n',
				".omp/config.yml": [
					"task:",
					"  agentCompactionThresholdOverrides:",
					'    "fork:self": 45000',
					"  agentCacheRetentionOverrides:",
					'    "fork:self": short',
					"",
				].join("\n"),
			});
			await mkdir(path.join(cwd, ".omp", "agents"), { recursive: true });
			await copyFile(path.join(SUBAGENT_MORE, "internal", "agents", "fork-self.md"), path.join(cwd, ".omp", "agents", "fork-self.md"));
			const forkChild = { kind: "containsText", text: 'cause="fork_task"', scope: "messages" } as const;
			const forkCompactSummary1 = "harness fork child compact summary 1";
			const forkCompactSummary2 = "harness fork child compact summary 2";
			const afterFirstCompact = { kind: "containsText", text: forkCompactSummary1, scope: "messages" } as const;
			const afterSecondCompact = { kind: "containsText", text: forkCompactSummary2, scope: "messages" } as const;
			const yieldReport: ScenarioRule["action"] = {
				kind: "emit_tool_calls",
				calls: [{ id: "call-yield", name: "yield", args: { data: { report: "fork done" } } }],
			};
			const bulk = "x".repeat(20_000);
			let compactSeq = 0;
			const report = await run({
				id: "exempt-fork-replica",
				modelId: CALLS_UNDECLARED_TOOLS,
				api: "anthropic-messages",
				compaction: "provider-native",
				extensions: [forkTask, userPromptInject],
				cwd,
				session: "persisted",
				settings: {
					...subagentModelSettings(CALLS_UNDECLARED_TOOLS),
					providers: { cacheRetention: "long" },
					compaction: { enabled: true, asyncEnabled: false, keepRecentTokens: 1, methodOrder: ["remote"] },
				},
				allowedLogs: [NO_TITLE_MODEL],
				driverSteps: [
					{ kind: "prompt", text: "warm parent turn" },
					{ kind: "prompt", text: "fork please" },
				],
				rules: [
					{
						when: { kind: "containsText", text: "You check one dispatch", scope: "system" },
						lane: "judge",
						prefixPolicy: "reset-expected",
						action: text("report-limit: false"),
					},
					{
						when: { kind: "isCompaction" },
						lane: "child",
						prefixPolicy: "compaction-prefix",
						action: () => {
							compactSeq += 1;
							return {
								kind: "emit_anthropic_compaction",
								content: compactSeq === 1 ? forkCompactSummary1 : forkCompactSummary2,
								signature: `sig_fork_child_${compactSeq}`,
							};
						},
					},
					{
						when: { kind: "all", of: [afterSecondCompact, { kind: "lastToolResult", contains: "post-compact-step-2" }] },
						lane: "child",
						action: yieldReport,
					},
					{
						when: afterSecondCompact,
						lane: "child",
						prefixPolicy: "reset-expected",
						times: 1,
						action: bash("call-post-compact-2", "printf post-compact-step-2"),
					},
					{
						when: afterFirstCompact,
						lane: "child",
						prefixPolicy: "reset-expected",
						times: 1,
						action: bash("call-post-compact-1", `printf post-compact-step-1; : ${bulk}`),
					},
					{
						when: forkChild,
						lane: "child",
						times: 1,
						action: bash("call-fork-step-1", `printf fork-step-one; : ${bulk}`),
					},
					{
						when: forkChild,
						lane: "child",
						times: 1,
						action: bash("call-fork-step-2", `printf fork-step-two; : ${bulk}`),
					},
					{ when: forkChild, lane: "child", action: yieldReport },
					{
						when: { kind: "containsText", text: "fork please", scope: "last-message" },
						times: 1,
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-fork", name: "fork_task", args: { context: "fork ctx", tasks: [{ task: "fork child marker" }] } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "fork_task" },
						action: { kind: "emit_tool_calls", calls: [{ id: "call-wait", name: "wait", args: {} }] },
					},
					{ when: { kind: "fallback" }, action: text("main ok") },
				],
			});
			const main = lane(report, "main");
			const child = lane(report, "child");
			const parentForkRequest = main[1]?.snapshot;
			const childFirst = child[0]?.snapshot;
			const childCompactions = child.filter((entry) => entry.snapshot.isCompaction);
			expect(parentForkRequest).toBeDefined();
			expect(childFirst).toBeDefined();
			expect(childCompactions).toHaveLength(2);
			for (const entry of childCompactions) {
				expect(entry.policy).toBe("compaction-prefix");
				expect(entry.snapshot.cacheTtls).toEqual(["1h"]);
			}
			if (parentForkRequest && childFirst) {
				expect(checkPrefixTransition(parentForkRequest, childFirst, "strict-append")).toBeUndefined();
			}
			for (const { snapshot } of child.filter((entry) => !entry.snapshot.isCompaction)) {
				expect(snapshot.systemBlocks).toEqual(parentForkRequest?.systemBlocks ?? []);
				expect(snapshot.tools).toEqual(parentForkRequest?.tools ?? []);
				expect(headReminders(snapshot)).toHaveLength(1);
			}
			const lastCompactAt = child.findLastIndex((entry) => entry.snapshot.isCompaction);
			expect(lastCompactAt).toBeGreaterThanOrEqual(2);
			expect(child.slice(lastCompactAt + 1).map((entry) => entry.policy)).toEqual(["reset-expected", "strict-append"]);
			const waited = report.toolResults.find((result) => result.toolName === "wait");
			expect(JSON.stringify(waited?.result)).toContain("fork done");
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"fork-task beside both prompt rewriters: the child keeps the parent's system prompt and tools, and is told its differences once",
		async () => {
			const cwd = await ownedCwd({ "REPLACE-SYSTEM-harness.yml": '- regex: "^[^\\\\n]+"\n  replace: "HARNESS-REPLACED-LINE"\n' });
			await mkdir(path.join(cwd, ".omp", "agents"), { recursive: true });
			await copyFile(path.join(SUBAGENT_MORE, "internal", "agents", "fork-self.md"), path.join(cwd, ".omp", "agents", "fork-self.md"));
			const forkChild = { kind: "containsText", text: 'cause="fork_task"', scope: "messages" } as const;
			const report = await run({
				id: "exempt-fork-beside-rewriters",
				modelId: CALLS_UNDECLARED_TOOLS,
				api: "anthropic-messages",
				extensions: [TOOL_TOPICS, forkTask, SYSTEM_PROMPT_REPLACE],
				cwd,
				session: "persisted",
				settings: { ...subagentModelSettings(CALLS_UNDECLARED_TOOLS), inlineToolDescriptors: "on" },
				allowedLogs: [NO_TITLE_MODEL, DEFAULT_REPLACE_MISS],
				driverSteps: [
					{ kind: "prompt", text: "warm parent turn" },
					{ kind: "prompt", text: "fork please" },
				],
				rules: [
					{
						when: { kind: "containsText", text: "You check one dispatch", scope: "system" },
						lane: "judge",
						prefixPolicy: "reset-expected",
						action: text("report-limit: false"),
					},
					{ when: forkChild, lane: "child", times: 1, action: bash("call-beside-1", "printf step-one") },
					{
						when: forkChild,
						lane: "child",
						action: { kind: "emit_tool_calls", calls: [{ id: "call-yield", name: "yield", args: { data: { report: "fork done" } } }] },
					},
					{
						when: { kind: "containsText", text: "fork please", scope: "last-message" },
						times: 1,
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-fork", name: "fork_task", args: { context: "fork ctx", tasks: [{ task: "fork child marker" }] } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "fork_task" },
						action: { kind: "emit_tool_calls", calls: [{ id: "call-wait", name: "wait", args: {} }] },
					},
					{ when: { kind: "fallback" }, action: text("main ok") },
				],
			});
			const parent = lane(report, "main")[1]?.snapshot;
			const child = lane(report, "child").map((entry) => entry.snapshot);
			const [first] = child;
			if (parent === undefined || first === undefined) throw new Error("expected a parent request and a child request");
			expect(child.length).toBeGreaterThanOrEqual(2);
			expect(checkPrefixTransition(parent, first, "strict-append")).toBeUndefined();
			for (const snapshot of child) {
				expect(snapshot.systemBlocks).toEqual(parent.systemBlocks);
				expect(snapshot.tools).toEqual(parent.tools);
				expect(headReminders(snapshot)).toHaveLength(1);
			}
			expect(headReminders(first)[0]).toContain("Tool `yield` is available although the list does not declare it");
			expect(headReminders(first)[0]).not.toContain("You are a fork of the agent");
			const waited = report.toolResults.find((result) => result.toolName === "wait");
			expect(JSON.stringify(waited?.result)).toContain("fork done");
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"fork-task beside a plugin that changes the child's tools right before a request: every request still sends the parent's prompt and tools",
		async () => {
			const cwd = await ownedCwd({ "drop-tool-late.ts": DROP_TOOL_LATE });
			await mkdir(path.join(cwd, ".omp", "agents"), { recursive: true });
			await copyFile(path.join(SUBAGENT_MORE, "internal", "agents", "fork-self.md"), path.join(cwd, ".omp", "agents", "fork-self.md"));
			const forkChild = { kind: "containsText", text: 'cause="fork_task"', scope: "messages" } as const;
			const report = await run({
				id: "exempt-fork-late-tools",
				modelId: CALLS_UNDECLARED_TOOLS,
				api: "anthropic-messages",
				extensions: [forkTask, path.join(cwd, "drop-tool-late.ts")],
				settings: subagentModelSettings(CALLS_UNDECLARED_TOOLS),
				cwd,
				session: "persisted",
				allowedLogs: [NO_TITLE_MODEL],
				driverSteps: [
					{ kind: "prompt", text: "warm parent turn" },
					{ kind: "prompt", text: "fork please" },
				],
				rules: [
					{
						when: { kind: "containsText", text: "You check one dispatch", scope: "system" },
						lane: "judge",
						prefixPolicy: "reset-expected",
						action: text("report-limit: false"),
					},
					{ when: forkChild, lane: "child", times: 1, action: bash("call-late-1", "printf step-one") },
					{
						when: forkChild,
						lane: "child",
						action: { kind: "emit_tool_calls", calls: [{ id: "call-yield", name: "yield", args: { data: { report: "fork done" } } }] },
					},
					{
						when: { kind: "containsText", text: "fork please", scope: "last-message" },
						times: 1,
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-fork", name: "fork_task", args: { context: "fork ctx", tasks: [{ task: "fork child marker" }] } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "fork_task" },
						action: { kind: "emit_tool_calls", calls: [{ id: "call-wait", name: "wait", args: {} }] },
					},
					{ when: { kind: "fallback" }, action: text("main ok") },
				],
			});
			const parent = lane(report, "main")[1]?.snapshot;
			const child = lane(report, "child").map((entry) => entry.snapshot);
			const [first] = child;
			const last = child.at(-1);
			if (parent === undefined || first === undefined || last === undefined)
				throw new Error("expected a parent request and a child request");
			expect(child.length).toBeGreaterThanOrEqual(2);
			for (const snapshot of child) {
				expect(snapshot.systemBlocks).toEqual(parent.systemBlocks);
				expect(snapshot.tools).toEqual(parent.tools);
			}
			expect(checkPrefixTransition(parent, first, "strict-append")).toBeUndefined();
			expect(headReminders(last).at(-1)).toContain("Tool `glob` is not available");
			expect(headReminders(last).at(-1)).toContain("Tool `yield` is available although the list does not declare it");
			const waited = report.toolResults.find((result) => result.toolName === "wait");
			expect(JSON.stringify(waited?.result)).toContain("fork done");
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"fork-task on a model not known to call a tool its list does not declare: refused with a pointer to task",
		async () => {
			const cwd = await ownedCwd({});
			const report = await run({
				id: "exempt-fork-refused",
				api: "anthropic-messages",
				extensions: [forkTask],
				cwd,
				session: "persisted",
				settings: subagentModelSettings(HARNESS_MODEL_ID),
				allowedLogs: [NO_TITLE_MODEL, /fork_task: executing the conversation fork failed/],
				driverSteps: [{ kind: "prompt", text: "fork please" }],
				rules: [
					{
						when: { kind: "containsText", text: "You check one dispatch", scope: "system" },
						lane: "judge",
						prefixPolicy: "reset-expected",
						action: text("report-limit: false"),
					},
					{
						when: { kind: "containsText", text: "fork please", scope: "last-message" },
						times: 1,
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-fork", name: "fork_task", args: { context: "fork ctx", tasks: [{ task: "fork child marker" }] } }],
						},
					},
					{ when: { kind: "fallback" }, action: text("main ok") },
				],
			});
			const [refused] = report.toolResults;
			const forked = { kind: "containsText", text: 'cause="fork_task"', scope: "messages" } as const;
			expect(refused?.isError).toBe(true);
			expect(JSON.stringify(refused?.result)).toContain("dispatch it with `task` instead");
			expect(report.snapshots.some((entry) => matches(forked, entry.snapshot))).toBe(false);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"omp-subagent-more subagent-progress: the progress block spliced after a compaction stays byte-identical across turns",
		async () => {
			const progress = { kind: "containsText", text: "<subagent-progress>", scope: "messages" } as const;
			const report = await run({
				id: "exempt-subagent-progress",
				api: "anthropic-messages",
				extensions: [forkTask],
				session: "persisted",
				settings: { ...subagentModelSettings(HARNESS_MODEL_ID), compaction: { keepRecentTokens: 1 } },
				allowedLogs: [NO_TITLE_MODEL, EXIT_WITH_RUNNING_CHILD],
				driverSteps: [
					{ kind: "prompt", text: "start background child" },
					{ kind: "await_rule", rule: 2 },
					{ kind: "command", command: "/compact" },
					{ kind: "prompt", text: "after compact one" },
					{ kind: "prompt", text: "after compact two" },
				],
				rules: [
					{
						when: { kind: "containsText", text: "Ephemeral side question", scope: "last-message" },
						lane: "btw",
						prefixPolicy: "reset-expected",
						action: text("I sleep for the harness."),
					},
					{
						when: { kind: "containsText", text: "Summarize user", scope: "system" },
						lane: "summary",
						prefixPolicy: "reset-expected",
						action: text(`<summary>${SUMMARY_TEXT}</summary>`),
					},
					{
						when: { kind: "containsText", text: "Complete assignment thoroughly", scope: "last-message" },
						lane: "child",
						times: 1,
						action: bash("call-sleep", "sleep 20"),
					},
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-task", name: "task", args: { agent: "task", task: "progress child marker", solutionSpace: "none" } }],
						},
					},
					{
						when: { kind: "containsText", text: SUMMARY_TEXT, scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: text("resumed"),
					},
					{ when: { kind: "fallback" }, action: text("main ok") },
				],
			});
			expect(lane(report, "btw").length).toBe(1);
			const resumed = lane(report, "main").filter((entry) =>
				matches({ kind: "containsText", text: SUMMARY_TEXT, scope: "messages" }, entry.snapshot),
			);
			strictAfterFirst(resumed);
			expect(everyCarries(resumed, progress)).toBe(true);
			expect(everyCarries(resumed, { kind: "containsText", text: "I sleep for the harness.", scope: "messages" })).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});
