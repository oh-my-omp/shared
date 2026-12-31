import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { $ } from "bun";
import { extractToolManifest, reconcileManifestWithWire, type ToolManifest } from "../lib/harness/manifest.ts";
import { runOmpScenario, type ScenarioReport } from "../lib/harness/omp-runner.ts";
import { checkPrefixTransition } from "../lib/harness/prefix-oracle.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { type DriverStep, matches, type RpcScenarioSpec, type ScenarioRule } from "../lib/harness/scenario.ts";
import { createTriggerKit, TriggerSchemaError } from "../lib/harness/trigger-gen.ts";
import type { WireApi, WireRequestSnapshot } from "../lib/harness/wire-schema.ts";
import { DISCOVERY_DISABLED_PROVIDERS } from "../lib/omp-discovery.ts";

const OMOMP = path.resolve(import.meta.dir, "..", "..");
const TODO_ENTRY = path.join(OMOMP, "omp-todo-more", "index.ts");
const OMP_CONFIG_AGENT = path.join(OMOMP, "omp-config", "agent");
const SYSTEM_PROMPT_REPLACE = path.join(OMP_CONFIG_AGENT, "extensions-last", "system-prompt-replace", "index.ts");
const REQUEST_HEAD_SOURCE = "omomp.shared/request-head";
const APPEND_SYSTEM_MODEL = path.join(OMP_CONFIG_AGENT, "extensions", "append-system-model", "index.ts");
const TOOL_TOPICS = path.join(OMP_CONFIG_AGENT, "extensions", "tool-topics", "index.ts");
const REPO_RULES = path.join(OMP_CONFIG_AGENT, "extensions", "repo-rules", "index.ts");
const DEFAULT_REPLACE_MISS = /REPLACE-SYSTEM-default\.yml\[\d+\] (?:literal|regex) .* found no target in the system prompt/;
const SUMMARIZER_SYSTEM = "Summarize user";
const SUMMARY_TEXT = "harness compact summary";
const REAL_OMP_TIMEOUT_MS = 90_000;
const RESUME_PACES: readonly { readonly id: string; readonly label: string; readonly pause: readonly DriverStep[] }[] = [
	{ id: "at-once", label: "a prompt sent at once", pause: [] },
	{ id: "later", label: "a prompt sent seconds later", pause: [{ kind: "wait", ms: 3_000 }] },
];
const TAMPER_MARK = "⚠TAMPER⚠";

const PLUGIN_SOURCES = {
	"system-tamper.ts": [
		"let prompts = 0;",
		"export default function systemTamper(pi) {",
		'\tpi.on("before_agent_start", (event) => {',
		"\t\tprompts += 1;",
		"\t\tif (prompts < 2) return undefined;",
		'\t\tconst [first = "", ...rest] = event.systemPrompt;',
		"\t\tconst middle = Math.floor(first.length / 2);",
		`\t\treturn { systemPrompt: [first.slice(0, middle) + ${JSON.stringify(TAMPER_MARK)} + first.slice(middle), ...rest] };`,
		"\t});",
		"}",
	],
	"history-tamper.ts": [
		"let requests = 0;",
		"export default function historyTamper(pi) {",
		'\tpi.on("context", (event) => {',
		"\t\trequests += 1;",
		"\t\tif (requests < 2) return undefined;",
		'\t\tconst index = event.messages.findIndex((message) => message.role === "user");',
		"\t\treturn {",
		"\t\t\tmessages: event.messages.map((message, at) =>",
		`\t\t\t\tat === index ? { ...message, content: [{ type: "text", text: "first prompt ${TAMPER_MARK}" }] } : message,`,
		"\t\t\t),",
		"\t\t};",
		"\t});",
		"}",
	],
	"wake.ts": [
		"export default function wake(pi) {",
		'\tpi.registerCommand("harness-wake", {',
		'\t\tdescription: "Start a turn without a user prompt",',
		"\t\thandler: async () => {",
		'\t\t\tpi.sendMessage({ customType: "harness-wake", content: "wake up", display: false, attribution: "agent" }, { triggerTurn: true });',
		"\t\t},",
		"\t});",
		"}",
	],
	"shape-tool.ts": [
		'import { readFileSync } from "node:fs";',
		'import path from "node:path";',
		'import { z } from "@oh-my-pi/pi-coding-agent";',
		"export default function shapeTool(pi) {",
		'\tconst fields = readFileSync(path.join(import.meta.dir, "shape-fields.txt"), "utf8").trim().split(",");',
		"\tconst parameters = z.object(Object.fromEntries(fields.map((field) => [field, z.string().optional()])));",
		'\tconst execute = async (_id, args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] });',
		'\tpi.registerTool({ name: "harness_shape", label: "Shape", description: "Report a shape.", loadMode: "essential", parameters, execute });',
		"}",
	],
	"propose-tool.ts": [
		'import { z } from "@oh-my-pi/pi-coding-agent";',
		'import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";',
		"export default function proposeTool(pi) {",
		"\tconst execute = async (_id, _args, _signal, _update, ctx) => {",
		"\t\tconst session = AgentRegistry.global().get(ctx.agent.id)?.session;",
		"\t\tawait session?.reloadContext(true);",
		'\t\treturn { content: [{ type: "text", text: session === undefined ? "no session" : "proposed" }] };',
		"\t};",
		'\tpi.registerTool({ name: "harness_propose", label: "Propose", description: "Reload the context.", loadMode: "essential", parameters: z.object({}), execute });',
		"}",
	],
	"late-tool.ts": [
		'import { z } from "@oh-my-pi/pi-coding-agent";',
		"export default function lateTool(pi) {",
		'\tconst execute = async () => ({ content: [{ type: "text", text: "late" }] });',
		'\tpi.registerTool({ name: "harness_late", label: "Late", description: "Arrive late.", loadMode: "essential", parameters: z.object({}), execute });',
		"}",
	],
	"handoff.ts": [
		'import { defineStatefulHarnessHandoff, registerCompactHandoff } from "./compact-handoff.ts";',
		"export default function handoff(pi) {",
		"\tregisterCompactHandoff(pi, defineStatefulHarnessHandoff({",
		'\t\tpluginId: "harness-handoff",',
		"\t\tcaptureState: () => true,",
		'\t\trenderCompactPromptClaim: () => "harness state",',
		'\t\trenderPostCompactInjection: () => ({ source: "harness/handoff", delivery: "delta-stream", content: "HARNESS-HANDOFF-BODY" }),',
		"\t}));",
		"}",
	],
	"interrupt.ts": [
		"export default function interrupt(pi) {",
		'\tpi.on("before_agent_start", (event, ctx) => {',
		'\t\tif (event.prompt.includes("interrupted prompt")) ctx.abort();',
		"\t});",
		"}",
	],
	"compaction-ttl-tamper.ts": [
		'import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";',
		'import { cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";',
		"export default function compactionTtlTamper(pi) {",
		'\tpi.on("session_before_compact", (_event, ctx) => {',
		"\t\tconst session = AgentRegistry.global().get(ctx.agent.id)?.session;",
		'\t\tif (session) cfgProvidersCacheRetention.override(session.settings, "short");',
		"\t});",
		"}",
	],
} as const;

let provider: HarnessProvider | undefined;
let todoManifest: ToolManifest | undefined;
let plugins: string | undefined;

function harness(): { readonly provider: HarnessProvider; readonly manifest: ToolManifest; readonly plugins: string } {
	if (provider === undefined || todoManifest === undefined || plugins === undefined) throw new Error("harness e2e setup did not finish");
	return { provider, manifest: todoManifest, plugins };
}

function clean(report: ScenarioReport): void {
	expect(report.hostDiagnostics).toEqual([]);
	expect(report.exitCode).toBe(0);
}

function reported(report: ScenarioReport): string {
	return JSON.stringify({ id: report.id, durationMs: report.durationMs, requests: report.snapshots.length, hits: report.ruleHits });
}

function sent(snapshot: WireRequestSnapshot | undefined): WireRequestSnapshot {
	if (snapshot === undefined) throw new Error("scenario issued fewer requests than expected");
	return snapshot;
}

function systemOf(snapshot: WireRequestSnapshot | undefined): readonly string[] {
	return sent(snapshot).systemBlocks;
}

beforeAll(async () => {
	provider = startHarnessProvider();
	todoManifest = await extractToolManifest([TODO_ENTRY]);
	plugins = await mkdtemp("/tmp/omomp-harness-plugins-");
	await Promise.all(
		Object.entries(PLUGIN_SOURCES).map(([file, lines]) => writeFile(path.join(plugins ?? "", file), `${lines.join("\n")}\n`)),
	);
	await Promise.all(
		["compact-handoff.ts", "context-delta.ts"].map((file) =>
			copyFile(path.resolve(import.meta.dir, "..", "src", file), path.join(plugins ?? "", file)),
		),
	);
});

afterAll(async () => {
	if (plugins !== undefined) await rm(plugins, { recursive: true, force: true });
	await provider?.stop();
});

describe("a plugin's state after a compaction", () => {
	const copies = (snapshot: WireRequestSnapshot): number =>
		snapshot.messages.map((message) => message.rawJson.split("HARNESS-HANDOFF-BODY").length - 1).reduce((sum, count) => sum + count, 0);
	const compacted = (snapshot: WireRequestSnapshot): boolean =>
		!snapshot.isCompaction && matches({ kind: "containsText", text: SUMMARY_TEXT, scope: "messages" }, snapshot);
	const compaction: ScenarioRule = {
		when: { kind: "isCompaction" },
		prefixPolicy: "compaction-prefix",
		action: { kind: "emit_anthropic_compaction", content: SUMMARY_TEXT, signature: "sig_handoff" },
	};
	const spec = (
		id: string,
		overrides: Readonly<Record<string, unknown>>,
		rest: Pick<RpcScenarioSpec, "driverSteps" | "rules">,
	): RpcScenarioSpec => ({
		id,
		api: "anthropic-messages",
		compaction: "provider-native",
		extensions: [path.join(harness().plugins, "handoff.ts")],
		settings: {
			providers: { cacheRetention: "long" },
			compaction: { enabled: true, asyncEnabled: false, keepRecentTokens: 1, methodOrder: ["remote"], ...overrides },
		},
		allowedLogs: [/./],
		...rest,
	});
	const big = (id: string, size: number): ScenarioRule["action"] => ({
		kind: "emit_tool_calls",
		calls: [{ id, name: "bash", args: { command: `: ${"x ".repeat(size)}` } }],
	});

	test(
		"reaches the next request of the same turn when the compaction comes midway",
		async () => {
			const report = await runOmpScenario(
				harness().provider,
				spec(
					"handoff-midway",
					{ thresholdTokens: 60_000 },
					{
						driverSteps: [
							{ kind: "prompt", text: "long turn" },
							{ kind: "prompt", text: "next prompt" },
						],
						rules: [
							compaction,
							{ when: { kind: "turnIndex", equals: 0 }, action: big("a", 30_000) },
							{ when: { kind: "turnIndex", equals: 1 }, action: big("b", 60_000) },
							{ when: { kind: "fallback" }, prefixPolicy: "reset-expected", action: { kind: "emit_text", text: "ok" } },
						],
					},
				),
			);
			console.info(reported(report));
			clean(report);
			const after = report.snapshots.map((entry) => entry.snapshot).filter(compacted);
			expect(after.length).toBeGreaterThanOrEqual(2);
			expect(matches({ kind: "containsText", text: "next prompt", scope: "messages" }, sent(after[0]))).toBe(false);
			expect(after.map(copies)).toEqual(after.map(() => 1));
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"brings the open todo items and the repository's context files into the first request after a midway compaction",
		async () => {
			const cwd = path.join(harness().plugins, "rules-repo");
			await mkdir(cwd, { recursive: true });
			await writeFile(path.join(cwd, "AGENTS.md"), "HARNESS-AGENTS-GUIDE\n");
			await $`git init -q && git add AGENTS.md && git -c user.name=harness -c user.email=harness@example.com commit -q -m init`.cwd(cwd);
			const kit = createTriggerKit(harness().manifest);
			const scenario = spec(
				"todo-rules-midway",
				{ thresholdTokens: 60_000 },
				{
					driverSteps: [{ kind: "prompt", text: "long turn" }],
					rules: [
						compaction,
						{
							when: { kind: "turnIndex", equals: 0 },
							action: kit.tool("todo", {
								goal: { title: "Ship harness", summary: "fast e2e", acceptance: "all green" },
								add: [
									{ phase: "Setup", title: "Closed step", detail: "CLOSED-STEP-DETAIL", minutes: 5 },
									{ phase: "Build", title: "Open step", detail: "OPEN-STEP-DETAIL", minutes: 5 },
								],
								done_id: "t1",
							}),
						},
						{ when: { kind: "turnIndex", equals: 1 }, action: big("a", 30_000) },
						{ when: { kind: "turnIndex", equals: 2 }, action: big("b", 60_000) },
						{ when: { kind: "fallback" }, prefixPolicy: "reset-expected", action: { kind: "emit_text", text: "ok" } },
					],
				},
			);
			const report = await runOmpScenario(harness().provider, {
				...scenario,
				settings: { ...scenario.settings, disabledProviders: [...DISCOVERY_DISABLED_PROVIDERS, "agents-md", "claude-md"] },
				cwd,
				extensions: [REPO_RULES, TODO_ENTRY],
			});
			console.info(reported(report));
			clean(report);
			const first = sent(report.snapshots.map((entry) => entry.snapshot).find(compacted));
			const has = (text: string): boolean => matches({ kind: "containsText", text, scope: "messages" }, first);
			expect(has("Todo snapshot restored")).toBe(true);
			expect(has("OPEN-STEP-DETAIL")).toBe(true);
			expect(has("CLOSED-STEP-DETAIL")).toBe(false);
			expect(has("HARNESS-AGENTS-GUIDE")).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"reaches the retry after a request the provider refused as too long, without an extra request",
		async () => {
			const report = await runOmpScenario(
				harness().provider,
				spec(
					"handoff-overflow",
					{},
					{
						driverSteps: [
							{ kind: "prompt", text: `first prompt ${"w ".repeat(20_000)}` },
							{ kind: "prompt", text: "second prompt" },
						],
						rules: [
							compaction,
							{
								when: { kind: "containsText", text: "second prompt", scope: "last-message" },
								times: 1,
								action: {
									kind: "emit_error",
									status: 400,
									errorType: "invalid_request_error",
									message: "prompt is too long: 210000 tokens > 200000 maximum",
								},
							},
							{ when: { kind: "fallback" }, prefixPolicy: "reset-expected", action: { kind: "emit_text", text: "ok" } },
						],
					},
				),
			);
			console.info(reported(report));
			const after = report.snapshots.map((entry) => entry.snapshot).filter(compacted);
			expect(report.snapshots).toHaveLength(4);
			expect(after.map(copies)).toEqual([1]);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"reaches the next prompt when the prompt after the compaction was interrupted before it was sent",
		async () => {
			const report = await runOmpScenario(harness().provider, {
				...spec(
					"handoff-interrupted",
					{},
					{
						driverSteps: [
							{ kind: "prompt", text: "first prompt" },
							{ kind: "command", command: "/compact" },
							{ kind: "prompt", text: "interrupted prompt" },
							{ kind: "prompt", text: "later prompt" },
						],
						rules: [compaction, { when: { kind: "fallback" }, prefixPolicy: "reset-expected", action: { kind: "emit_text", text: "ok" } }],
					},
				),
				extensions: [path.join(harness().plugins, "handoff.ts"), path.join(harness().plugins, "interrupt.ts")],
			});
			console.info(reported(report));
			const later = report.snapshots
				.map((entry) => entry.snapshot)
				.filter((snapshot) => matches({ kind: "containsText", text: "later prompt", scope: "messages" }, snapshot));
			expect(later).toHaveLength(1);
			expect(later.map(copies)).toEqual([1]);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});

describe("fast E2E against real omp --mode rpc", () => {
	const todoMatrix: readonly WireApi[] = ["anthropic-messages", "openai-completions", "openai-responses"];

	for (const api of todoMatrix) {
		test(
			`omp-todo-more: manifest-checked todo call, then a second prompt, keeps the prefix append-only on ${api}`,
			async () => {
				const { provider, manifest } = harness();
				const kit = createTriggerKit(manifest);
				const report = await runOmpScenario(provider, {
					id: `todo-${api}`,
					api,
					extensions: [TODO_ENTRY],
					driverSteps: [kit.prompt("plan the harness work"), kit.prompt("what is next")],
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: kit.tool("todo", {
								goal: { title: "Ship harness", summary: "fast e2e", acceptance: "all green" },
								add: [{ title: "Write codecs", detail: "three wires", minutes: 5 }],
							}),
						},
						{ when: { kind: "lastToolResult", tool: "todo" }, action: { kind: "emit_text", text: "planned" } },
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				console.info(reported(report));
				clean(report);
				expect(report.prefixViolations).toEqual([]);
				expect(reconcileManifestWithWire(manifest, report.snapshots[0]?.snapshot.tools ?? [])).toEqual([]);
				expect(report.toolResults.map((result) => [result.toolName, result.isError])).toEqual([["todo", false]]);
				expect(report.snapshots.length).toBeGreaterThanOrEqual(3);
				const last = report.snapshots.at(-1)?.snapshot;
				expect(last !== undefined && matches({ kind: "containsText", text: "what is next", scope: "messages" }, last)).toBe(true);
			},
			REAL_OMP_TIMEOUT_MS,
		);
	}

	test(
		"omp-config system-prompt-replace + append-system-model: two turns, /compact as a declared reset, two strict turns",
		async () => {
			const { provider, plugins } = harness();
			const cwd = path.join(plugins, "append-fragment");
			await mkdir(cwd, { recursive: true });
			await writeFile(path.join(cwd, "APPEND-SYSTEM-harness.md"), "---\nenabled: true\n---\nharness appended fragment\n");
			const report = await runOmpScenario(provider, {
				id: "omp-config-compact",
				cwd,
				api: "anthropic-messages",
				extensions: [SYSTEM_PROMPT_REPLACE, APPEND_SYSTEM_MODEL],
				settings: { compaction: { keepRecentTokens: 1 } },
				allowedLogs: [DEFAULT_REPLACE_MISS],
				driverSteps: [
					{ kind: "prompt", text: "turn one" },
					{ kind: "prompt", text: "turn two" },
					{ kind: "command", command: "/compact" },
					{ kind: "prompt", text: "turn three" },
					{ kind: "prompt", text: "turn four" },
				],
				rules: [
					{
						when: { kind: "containsText", text: SUMMARIZER_SYSTEM, scope: "system" },
						action: { kind: "emit_text", text: `<summary>${SUMMARY_TEXT}</summary>` },
						prefixPolicy: "reset-expected",
					},
					{
						when: { kind: "containsText", text: SUMMARY_TEXT, scope: "messages" },
						action: { kind: "emit_text", text: "resumed" },
						prefixPolicy: "reset-expected",
						times: 1,
					},
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
				],
			});
			console.info(reported(report));
			clean(report);
			expect(report.prefixViolations).toEqual([]);
			const policies = report.snapshots.map((entry) => entry.policy);
			const resets = policies.flatMap((policy, index) => (policy === "reset-expected" ? [index] : []));
			const firstResumed = resets.at(-1) ?? -1;
			expect(resets.length).toBeGreaterThanOrEqual(2);
			expect(policies.slice(firstResumed + 1)).toEqual(["strict-append"]);
			expect(policies.slice(0, 2)).toEqual(["strict-append", "strict-append"]);
			expect(systemOf(report.snapshots[firstResumed]?.snapshot)).toEqual(systemOf(report.snapshots[0]?.snapshot));
			const delta = { kind: "hasSystemReminder", source: "omp-config/append-system-model" } as const;
			expect(report.snapshots.some((entry) => matches(delta, entry.snapshot))).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	for (const { id, label, pause } of RESUME_PACES) {
		test(
			`omp-config + omp-todo-more: Anthropic native /compact matches the preceding live turn under compaction-prefix and ${label} resumes strict-append`,
			async () => {
				const { provider } = harness();
				const report = await runOmpScenario(provider, {
					id: `omp-config-todo-anthropic-native-compact-${id}`,
					api: "anthropic-messages",
					compaction: "provider-native",
					extensions: [APPEND_SYSTEM_MODEL, TOOL_TOPICS, TODO_ENTRY, SYSTEM_PROMPT_REPLACE],
					settings: {
						inlineToolDescriptors: "on",
						providers: { cacheRetention: "long" },
						compaction: { keepRecentTokens: 1, methodOrder: ["remote"] },
					},
					allowedLogs: [DEFAULT_REPLACE_MISS],
					driverSteps: [
						{ kind: "prompt", text: "native turn one" },
						{ kind: "prompt", text: "native turn two" },
						{ kind: "command", command: "/compact" },
						...pause,
						{ kind: "prompt", text: "native turn three" },
						{ kind: "prompt", text: "native turn four" },
					],
					rules: [
						{
							when: { kind: "isCompaction" },
							action: { kind: "emit_anthropic_compaction", content: SUMMARY_TEXT, signature: "sig_native_e2e_1" },
							prefixPolicy: "compaction-prefix",
						},
						{
							when: { kind: "containsText", text: SUMMARY_TEXT, scope: "messages" },
							action: { kind: "emit_text", text: "resumed native" },
							prefixPolicy: "reset-expected",
							times: 1,
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				console.info(reported(report));
				clean(report);
				expect(report.prefixViolations).toEqual([]);
				const compactIndex = report.snapshots.findIndex((entry) => entry.snapshot.isCompaction);
				expect(compactIndex).toBeGreaterThanOrEqual(2);
				expect(report.snapshots[compactIndex]?.policy).toBe("compaction-prefix");
				expect(report.snapshots[compactIndex]?.snapshot.cacheTtls).toEqual(["1h"]);
				expect(report.snapshots.slice(compactIndex + 1).map((entry) => entry.policy)).toEqual(["reset-expected", "strict-append"]);
			},
			REAL_OMP_TIMEOUT_MS,
		);
	}
});

describe("a base prompt that changes between prompts", () => {
	test(
		"omp-config system-prompt-replace keeps the system prompt of the last request and sends the change as a reminder",
		async () => {
			const { provider, plugins } = harness();
			const report = await runOmpScenario(provider, {
				id: "omp-config-base-change",
				api: "anthropic-messages",
				extensions: [path.join(plugins, "system-tamper.ts"), SYSTEM_PROMPT_REPLACE],
				allowedLogs: [DEFAULT_REPLACE_MISS],
				driverSteps: [
					{ kind: "prompt", text: "first prompt" },
					{ kind: "prompt", text: "second prompt" },
					{ kind: "prompt", text: "third prompt" },
				],
				rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
			});
			console.info(reported(report));
			clean(report);
			expect(report.prefixViolations).toEqual([]);
			const [first, second, third] = report.snapshots.map((entry) => entry.snapshot);
			if (first === undefined || second === undefined || third === undefined) throw new Error("expected three requests");
			expect(systemOf(second)).toEqual(systemOf(first));
			expect(systemOf(third)).toEqual(systemOf(first));
			const change = { kind: "containsText", text: TAMPER_MARK, scope: "messages" } as const;
			expect(matches(change, first)).toBe(false);
			expect(matches(change, second)).toBe(true);
			expect(third.messages.filter((message) => message.rawJson.includes(TAMPER_MARK))).toHaveLength(1);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});

describe("a system prompt an extension loaded later rewrites", () => {
	test(
		"stays as it was sent, and the rewrite is told with the next tool result",
		async () => {
			const { provider, plugins } = harness();
			const report = await runOmpScenario(provider, {
				id: "later-rewrite",
				api: "anthropic-messages",
				extensions: [SYSTEM_PROMPT_REPLACE, path.join(plugins, "system-tamper.ts")],
				allowedLogs: [DEFAULT_REPLACE_MISS],
				driverSteps: [
					{ kind: "prompt", text: "first prompt" },
					{ kind: "prompt", text: "second prompt" },
				],
				rules: [
					{
						when: { kind: "turnIndex", equals: 1 },
						action: { kind: "emit_tool_calls", calls: [{ name: "bash", args: { command: "printf later" } }] },
					},
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
				],
			});
			console.info(reported(report));
			clean(report);
			expect(report.prefixViolations).toEqual([]);
			expect(report.snapshots).toHaveLength(3);
			expect(matches({ kind: "containsText", text: TAMPER_MARK, scope: "messages" }, sent(report.snapshots[2]?.snapshot))).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});

describe("a base prompt omp renders again", () => {
	const REPLACED = "HARNESS-REPLACED-LINE";
	const RULE_FILE = `- regex: "^[^\\\\n]+"\n  replace: "${REPLACED}"\n`;
	const allowedLogs = [DEFAULT_REPLACE_MISS];
	let project = "";

	async function describeSkill(description: string): Promise<void> {
		await writeFile(path.join(project, "skills", "harness", "SKILL.md"), `---\nname: harness\ndescription: ${description}\n---\nbody\n`);
	}

	const settings = (): Readonly<Record<string, unknown>> => ({
		inlineToolDescriptors: "on",
		skills: { enabled: true, customDirectories: [path.join(project, "skills")] },
	});

	beforeAll(async () => {
		project = await mkdtemp("/tmp/omomp-harness-rebuild-");
		await mkdir(path.join(project, "skills", "harness"), { recursive: true });
		await mkdir(path.join(project, "work"), { recursive: true });
		await writeFile(path.join(project, "work", "REPLACE-SYSTEM-harness.yml"), RULE_FILE);
	});

	afterAll(async () => {
		await rm(project, { recursive: true, force: true });
	});

	test(
		"a session resumed after a skill description changed keeps the system prompt it was sent with on every later prompt",
		async () => {
			const { provider } = harness();
			const sessions = path.join(project, "sessions");
			const spec = (id: string, prompts: readonly string[]): RpcScenarioSpec => ({
				id,
				api: "anthropic-messages",
				extensions: [TOOL_TOPICS, SYSTEM_PROMPT_REPLACE],
				cwd: path.join(project, "work"),
				session: "persisted",
				settings: settings(),
				allowedLogs,
				driverSteps: prompts.map((text) => ({ kind: "prompt", text })),
				rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
			});
			await describeSkill("OLD-DESCRIPTION");
			const before = await runOmpScenario(provider, spec("resume-before", ["first prompt"]), { extraArgs: ["--session-dir", sessions] });
			await describeSkill("NEW-DESCRIPTION");
			const after = await runOmpScenario(provider, spec("resume-after", ["second prompt", "third prompt"]), {
				extraArgs: ["--session-dir", sessions, "--continue"],
			});
			console.info(reported(before), reported(after));
			clean(before);
			clean(after);
			const last = before.snapshots.at(-1)?.snapshot;
			const [second, third] = after.snapshots.map((entry) => entry.snapshot);
			if (last === undefined || second === undefined || third === undefined) throw new Error("expected three requests");
			expect(systemOf(last).join("\n")).toContain("OLD-DESCRIPTION");
			expect(checkPrefixTransition(last, second, "strict-append")).toBeUndefined();
			expect(after.prefixViolations).toEqual([]);
			expect(matches({ kind: "containsText", text: "NEW-DESCRIPTION", scope: "messages" }, second)).toBe(true);
			expect(third.messages.filter((message) => message.rawJson.includes("NEW-DESCRIPTION"))).toHaveLength(1);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"a prompt after a resumed session first went on without one keeps the system prompt that turn was sent with",
		async () => {
			const { provider, plugins } = harness();
			const sessions = path.join(project, "sessions-woken");
			const spec = (id: string, driverSteps: readonly DriverStep[]): RpcScenarioSpec => ({
				id,
				api: "anthropic-messages",
				extensions: [path.join(plugins, "wake.ts"), TOOL_TOPICS, SYSTEM_PROMPT_REPLACE],
				cwd: path.join(project, "work"),
				session: "persisted",
				settings: settings(),
				allowedLogs,
				driverSteps,
				rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
			});
			await describeSkill("OLD-DESCRIPTION");
			const slept = await runOmpScenario(provider, spec("wake-before", [{ kind: "prompt", text: "first prompt" }]), {
				extraArgs: ["--session-dir", sessions],
			});
			clean(slept);
			await describeSkill("NEW-DESCRIPTION");
			const woken = await runOmpScenario(
				provider,
				{
					...spec("wake-after", [
						{ kind: "command", command: "/harness-wake" },
						{ kind: "await_rule", rule: 1 },
						{ kind: "wait", ms: 1_000 },
						{ kind: "prompt", text: "next prompt" },
						{ kind: "prompt", text: "last prompt" },
					]),
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: { kind: "emit_tool_calls", calls: [{ name: "bash", args: { command: "printf woken" } }] },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				},
				{ extraArgs: ["--session-dir", sessions, "--continue"] },
			);
			console.info(reported(woken));
			clean(woken);
			expect(woken.snapshots).toHaveLength(4);
			const [first, second] = woken.snapshots.map((entry) => entry.snapshot);
			expect(matches({ kind: "containsText", text: "next prompt", scope: "messages" }, sent(first))).toBe(false);
			expect(checkPrefixTransition(sent(slept.snapshots.at(-1)?.snapshot), sent(first), "strict-append")).toBeUndefined();
			expect(woken.prefixViolations).toEqual([]);
			expect(matches({ kind: "containsText", text: "NEW-DESCRIPTION", scope: "messages" }, sent(second))).toBe(true);
			const last = sent(woken.snapshots.at(-1)?.snapshot);
			expect(last.messages.filter((message) => message.rawJson.includes("NEW-DESCRIPTION"))).toHaveLength(1);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"a change omp holds back during a run is told with the next tool result and leaves the system prompt alone",
		async () => {
			const { provider, plugins } = harness();
			await describeSkill("OLD-DESCRIPTION");
			const skillFile = path.join(project, "skills", "harness", "SKILL.md");
			const report = await runOmpScenario(provider, {
				id: "change-midway",
				api: "anthropic-messages",
				extensions: [path.join(plugins, "propose-tool.ts"), TOOL_TOPICS, SYSTEM_PROMPT_REPLACE],
				cwd: path.join(project, "work"),
				settings: settings(),
				allowedLogs,
				driverSteps: [{ kind: "prompt", text: "long turn" }],
				rules: [
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ name: "bash", args: { command: `sed -i.bak s/OLD-DESCRIPTION/NEW-DESCRIPTION/ '${skillFile}'` } }],
						},
					},
					{
						when: { kind: "turnIndex", equals: 1 },
						action: { kind: "emit_tool_calls", calls: [{ name: "harness_propose", args: {} }] },
					},
					{
						when: { kind: "turnIndex", equals: 2 },
						action: { kind: "emit_tool_calls", calls: [{ name: "bash", args: { command: "printf again" } }] },
					},
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
				],
			});
			console.info(reported(report));
			clean(report);
			expect(report.toolResults.map((result) => result.isError)).toEqual([false, false, false]);
			expect(report.prefixViolations).toEqual([]);
			const requests = report.snapshots.map((entry) => entry.snapshot);
			expect(requests).toHaveLength(4);
			const reminder = { kind: "hasSystemReminder", source: REQUEST_HEAD_SOURCE } as const;
			expect(matches(reminder, sent(requests[1]))).toBe(false);
			expect(matches(reminder, sent(requests[2]))).toBe(true);
			expect(sent(requests[2]).messages.filter((message) => message.rawJson.includes("NEW-DESCRIPTION"))).not.toHaveLength(0);
			const reminders = sent(requests[3]).messages.filter((message) => message.rawJson.includes(REQUEST_HEAD_SOURCE));
			expect(reminders).toHaveLength(1);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"a change told before a compaction midway through a run still holds after it",
		async () => {
			const { provider } = harness();
			const sessions = path.join(project, "sessions-compacted-midway");
			const spec = (id: string, rest: Pick<RpcScenarioSpec, "driverSteps" | "rules">): RpcScenarioSpec => ({
				id,
				api: "anthropic-messages",
				compaction: "provider-native",
				extensions: [TOOL_TOPICS, SYSTEM_PROMPT_REPLACE],
				cwd: path.join(project, "work"),
				session: "persisted",
				settings: {
					...settings(),
					providers: { cacheRetention: "long" },
					compaction: { enabled: true, asyncEnabled: false, keepRecentTokens: 1, methodOrder: ["remote"], thresholdTokens: 60_000 },
				},
				allowedLogs,
				...rest,
			});
			await describeSkill("OLD-DESCRIPTION");
			const before = await runOmpScenario(
				provider,
				spec("told-before", {
					driverSteps: [{ kind: "prompt", text: "first prompt" }],
					rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
				}),
				{ extraArgs: ["--session-dir", sessions] },
			);
			clean(before);
			await describeSkill("NEW-DESCRIPTION");
			const after = await runOmpScenario(
				provider,
				spec("told-after", {
					driverSteps: [{ kind: "prompt", text: "long turn" }],
					rules: [
						{
							when: { kind: "isCompaction" },
							prefixPolicy: "compaction-prefix",
							action: { kind: "emit_anthropic_compaction", content: SUMMARY_TEXT, signature: "sig_told" },
						},
						{
							when: { kind: "turnIndex", equals: 0 },
							action: { kind: "emit_tool_calls", calls: [{ name: "bash", args: { command: `: ${"x ".repeat(30_000)}` } }] },
						},
						{
							when: { kind: "turnIndex", equals: 1 },
							action: { kind: "emit_tool_calls", calls: [{ name: "bash", args: { command: `: ${"y ".repeat(20_000)}` } }] },
						},
						{
							when: { kind: "containsText", text: SUMMARY_TEXT, scope: "messages" },
							prefixPolicy: "reset-expected",
							action: { kind: "emit_text", text: "resumed" },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				}),
				{ extraArgs: ["--session-dir", sessions, "--continue"] },
			);
			console.info(reported(before), reported(after));
			clean(after);
			expect(after.prefixViolations).toEqual([]);
			expect(after.snapshots.filter((entry) => entry.snapshot.isCompaction)).toHaveLength(1);
			const last = sent(after.snapshots.at(-1)?.snapshot);
			expect(matches({ kind: "containsText", text: SUMMARY_TEXT, scope: "messages" }, last)).toBe(true);
			expect(matches({ kind: "containsText", text: "NEW-DESCRIPTION", scope: "any" }, last)).toBe(true);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	describe("a tool whose parameters changed before the session was resumed", () => {
		const shapeRequest = async (
			id: string,
			after: Pick<RpcScenarioSpec, "extensions" | "driverSteps" | "rules">,
		): Promise<{ readonly before: WireRequestSnapshot; readonly after: ScenarioReport }> => {
			const { provider, plugins } = harness();
			const sessions = path.join(project, `sessions-${id}`);
			const fields = path.join(plugins, "shape-fields.txt");
			const spec = (part: string, rest: Pick<RpcScenarioSpec, "extensions" | "driverSteps" | "rules">): RpcScenarioSpec => ({
				id: `${id}-${part}`,
				api: "anthropic-messages",
				cwd: path.join(project, "work"),
				session: "persisted",
				settings: { ...settings(), compaction: { keepRecentTokens: 1 } },
				allowedLogs,
				...rest,
			});
			await describeSkill("OLD-DESCRIPTION");
			await writeFile(fields, "width");
			const first = await runOmpScenario(
				provider,
				spec("before", {
					extensions: [path.join(plugins, "shape-tool.ts"), SYSTEM_PROMPT_REPLACE],
					driverSteps: [{ kind: "prompt", text: "first prompt" }],
					rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
				}),
				{ extraArgs: ["--session-dir", sessions] },
			);
			clean(first);
			await writeFile(fields, "width,harness_depth");
			const second = await runOmpScenario(provider, spec("after", after), { extraArgs: ["--session-dir", sessions, "--continue"] });
			console.info(reported(first), reported(second));
			clean(second);
			return { before: sent(first.snapshots.at(-1)?.snapshot), after: second };
		};
		const changed = { kind: "containsText", text: "harness_depth", scope: "messages" } as const;

		test(
			"keeps the declaration it was sent with, tells the change and checks calls against it",
			async () => {
				const { plugins } = harness();
				const { before, after } = await shapeRequest("shape", {
					extensions: [path.join(plugins, "shape-tool.ts"), SYSTEM_PROMPT_REPLACE],
					driverSteps: [
						{ kind: "prompt", text: "second prompt" },
						{ kind: "prompt", text: "third prompt" },
					],
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: { kind: "emit_tool_calls", calls: [{ name: "harness_shape", args: { harness_depth: "deep" } }] },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				const requests = after.snapshots.map((entry) => entry.snapshot);
				expect(requests).toHaveLength(3);
				for (const request of requests) expect(request.tools).toEqual(before.tools);
				expect(checkPrefixTransition(before, sent(requests[0]), "strict-append")).toBeUndefined();
				expect(after.prefixViolations).toEqual([]);
				expect(matches(changed, sent(requests[0]))).toBe(true);
				const notices = sent(requests[2]).messages.filter((message) => message.rawJson.includes(REQUEST_HEAD_SOURCE));
				expect(notices).toHaveLength(1);
				expect(after.toolResults.map((result) => [result.toolName, result.isError])).toEqual([["harness_shape", false]]);
			},
			REAL_OMP_TIMEOUT_MS,
		);

		test(
			"is told after the first tool call when the resumed session went on without a prompt",
			async () => {
				const { plugins } = harness();
				const { before, after } = await shapeRequest("shape-woken", {
					extensions: [path.join(plugins, "wake.ts"), path.join(plugins, "shape-tool.ts"), SYSTEM_PROMPT_REPLACE],
					driverSteps: [
						{ kind: "command", command: "/harness-wake" },
						{ kind: "await_rule", rule: 1 },
						{ kind: "wait", ms: 1_000 },
					],
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: { kind: "emit_tool_calls", calls: [{ name: "harness_shape", args: { width: "wide" } }] },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				const requests = after.snapshots.map((entry) => entry.snapshot);
				expect(requests).toHaveLength(2);
				for (const request of requests) expect(request.tools).toEqual(before.tools);
				expect(after.prefixViolations).toEqual([]);
				expect(matches(changed, sent(requests[1]))).toBe(true);
			},
			REAL_OMP_TIMEOUT_MS,
		);

		test(
			"is declared anew once a compaction dropped the prefix it was kept for",
			async () => {
				const { plugins } = harness();
				const { before, after } = await shapeRequest("shape-compacted", {
					extensions: [path.join(plugins, "shape-tool.ts"), SYSTEM_PROMPT_REPLACE],
					driverSteps: [
						{ kind: "prompt", text: "second prompt" },
						{ kind: "command", command: "/compact" },
						{ kind: "prompt", text: "third prompt" },
					],
					rules: [
						{
							when: { kind: "containsText", text: SUMMARIZER_SYSTEM, scope: "system" },
							action: { kind: "emit_text", text: `<summary>${SUMMARY_TEXT}</summary>` },
							prefixPolicy: "reset-expected",
						},
						{
							when: { kind: "containsText", text: "third prompt", scope: "messages" },
							action: { kind: "emit_text", text: "resumed" },
							prefixPolicy: "reset-expected",
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				expect(sent(after.snapshots[0]?.snapshot).tools).toEqual(before.tools);
				const last = sent(after.snapshots.at(-1)?.snapshot);
				expect(matches({ kind: "containsText", text: SUMMARY_TEXT, scope: "messages" }, last)).toBe(true);
				expect(last.tools.find((tool) => tool.name === "harness_shape")?.rawSchemaJson).toContain("harness_depth");
				expect(matches(changed, last)).toBe(false);
			},
			REAL_OMP_TIMEOUT_MS,
		);

		test(
			"stays declared when the resumed session no longer has the tool, and one reminder says not to call it",
			async () => {
				const { before, after } = await shapeRequest("shape-removed", {
					extensions: [SYSTEM_PROMPT_REPLACE],
					driverSteps: [
						{ kind: "prompt", text: "second prompt" },
						{ kind: "prompt", text: "third prompt" },
					],
					rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
				});
				const requests = after.snapshots.map((entry) => entry.snapshot);
				expect(requests).toHaveLength(2);
				for (const request of requests) expect(request.tools).toEqual(before.tools);
				expect(checkPrefixTransition(before, sent(requests[0]), "strict-append")).toBeUndefined();
				expect(after.prefixViolations).toEqual([]);
				const told = sent(requests[1]).messages.filter((message) => message.rawJson.includes("Tool `harness_shape` is not available"));
				expect(told).toHaveLength(1);
			},
			REAL_OMP_TIMEOUT_MS,
		);

		test(
			"a tool forced although the sent list does not declare it is neither forced nor followed by a request without tools",
			async () => {
				const { plugins } = harness();
				const { before, after } = await shapeRequest("shape-forced", {
					extensions: [path.join(plugins, "shape-tool.ts"), path.join(plugins, "late-tool.ts"), SYSTEM_PROMPT_REPLACE],
					driverSteps: [
						{ kind: "prompt", text: "/force:harness_shape first forced" },
						{ kind: "prompt", text: "/force:harness_late second forced" },
					],
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: { kind: "emit_tool_calls", calls: [{ name: "harness_shape", args: { width: "wide" } }] },
						},
						{
							when: { kind: "containsText", text: "second forced", scope: "last-message" },
							times: 1,
							action: { kind: "emit_tool_calls", calls: [{ name: "bash", args: { command: "printf free" } }] },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				const requests = after.snapshots.map((entry) => entry.snapshot);
				const undeclared = requests.filter((request) =>
					matches({ kind: "containsText", text: "second forced", scope: "messages" }, request),
				);
				expect(sent(requests[0]).rawBodyBytes).toContain('"tool_choice":{"type":"tool","name":"harness_shape"');
				expect(undeclared).toHaveLength(2);
				for (const request of undeclared) {
					expect(request.tools).toEqual(before.tools);
					expect(request.rawBodyBytes).not.toMatch(/"tool_choice":\{"type":"(tool|none)"/);
				}
			},
			REAL_OMP_TIMEOUT_MS,
		);

		test(
			"keeps the sent list when the resumed session also has another tool, and tells both in one reminder",
			async () => {
				const { plugins } = harness();
				const { before, after } = await shapeRequest("shape-late", {
					extensions: [path.join(plugins, "shape-tool.ts"), path.join(plugins, "late-tool.ts"), SYSTEM_PROMPT_REPLACE],
					driverSteps: [{ kind: "prompt", text: "second prompt" }],
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: { kind: "emit_tool_calls", calls: [{ name: "harness_late", args: {} }] },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				});
				const requests = after.snapshots.map((entry) => entry.snapshot);
				expect(requests).toHaveLength(2);
				for (const request of requests) expect(request.tools).toEqual(before.tools);
				expect(checkPrefixTransition(before, sent(requests[0]), "strict-append")).toBeUndefined();
				expect(after.prefixViolations).toEqual([]);
				const told = sent(requests[1]).messages.filter((message) => message.rawJson.includes("Tool `harness_late` is available"));
				expect(told).toHaveLength(1);
				expect(told[0]?.rawJson).toContain("harness_depth");
				expect(matches({ kind: "containsText", text: "once the next context refresh", scope: "messages" }, sent(requests[1]))).toBe(false);
				expect(after.toolResults.map((result) => [result.toolName, result.isError])).toEqual([["harness_late", false]]);
			},
			REAL_OMP_TIMEOUT_MS,
		);
	});

	test(
		"the prompt after a turn that compacted midway keeps the system prompt that turn went on with",
		async () => {
			const { provider } = harness();
			await describeSkill("OLD-DESCRIPTION");
			const skillFile = path.join(project, "skills", "harness", "SKILL.md");
			const report = await runOmpScenario(provider, {
				id: "compact-midway",
				api: "anthropic-messages",
				compaction: "provider-native",
				extensions: [TOOL_TOPICS, SYSTEM_PROMPT_REPLACE],
				cwd: path.join(project, "work"),
				settings: {
					...settings(),
					providers: { cacheRetention: "long" },
					compaction: { enabled: true, asyncEnabled: false, keepRecentTokens: 1, methodOrder: ["remote"], thresholdTokens: 60_000 },
				},
				allowedLogs,
				driverSteps: [
					{ kind: "prompt", text: "long turn" },
					{ kind: "prompt", text: "next prompt" },
				],
				rules: [
					{
						when: { kind: "isCompaction" },
						prefixPolicy: "compaction-prefix",
						action: { kind: "emit_anthropic_compaction", content: SUMMARY_TEXT, signature: "sig_midway" },
					},
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [
								{
									id: "call-long",
									name: "bash",
									args: { command: `sed -i.bak s/OLD-DESCRIPTION/NEW-DESCRIPTION/ '${skillFile}'; : ${"x ".repeat(30_000)}` },
								},
							],
						},
					},
					{
						when: { kind: "turnIndex", equals: 1 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "call-over", name: "bash", args: { command: `printf over-step; : ${"y ".repeat(20_000)}` } }],
						},
					},
					{
						when: { kind: "containsText", text: SUMMARY_TEXT, scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "resumed" },
					},
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
				],
			});
			console.info(reported(report));
			clean(report);
			expect(report.snapshots.filter((entry) => entry.snapshot.isCompaction)).toHaveLength(1);
			expect(report.snapshots.at(-1)?.policy).toBe("strict-append");
			expect(report.prefixViolations).toEqual([]);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});

describe("prefix oracle catches real tampering", () => {
	test(
		"a plugin rewriting systemPrompt on the second before_agent_start is reported at the exact system block and byte",
		async () => {
			const { provider, plugins } = harness();
			const report = await runOmpScenario(provider, {
				id: "tamper-system",
				api: "anthropic-messages",
				extensions: [path.join(plugins, "system-tamper.ts")],
				driverSteps: [
					{ kind: "prompt", text: "first prompt" },
					{ kind: "prompt", text: "second prompt" },
				],
				rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
			});
			console.info(reported(report));
			clean(report);
			const tampered = systemOf(report.snapshots[1]?.snapshot);
			const block = tampered.findIndex((text) => text.includes(TAMPER_MARK));
			const text = tampered[block] ?? "";
			expect(block).toBeGreaterThanOrEqual(0);
			expect(report.prefixViolations).toHaveLength(1);
			expect(report.prefixViolations[0]).toMatchObject({
				betweenTurns: [0, 1],
				segment: `system[${block}]`,
				firstDiffByteOffset: Buffer.byteLength(text.slice(0, text.indexOf(TAMPER_MARK))),
			});
			expect(report.prefixViolations[0]?.actualSnippet).toContain(TAMPER_MARK);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"a context hook rewriting an earlier user message is reported at that message and byte",
		async () => {
			const { provider, plugins } = harness();
			const report = await runOmpScenario(provider, {
				id: "tamper-history",
				api: "anthropic-messages",
				extensions: [path.join(plugins, "history-tamper.ts")],
				driverSteps: [
					{ kind: "prompt", text: "first prompt" },
					{ kind: "prompt", text: "second prompt" },
				],
				rules: [{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } }],
			});
			console.info(reported(report));
			clean(report);
			const before = report.snapshots[0]?.snapshot.messages ?? [];
			const index = before.findIndex((message) => message.role === "user");
			const json = before[index]?.contentWithoutCacheControlJson ?? "";
			expect(index).toBeGreaterThanOrEqual(0);
			expect(report.prefixViolations).toHaveLength(1);
			expect(report.prefixViolations[0]).toMatchObject({
				betweenTurns: [0, 1],
				segment: `messages[${index}]`,
				firstDiffByteOffset: Buffer.byteLength(json.slice(0, json.indexOf("first prompt") + "first prompt".length)),
			});
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"a plugin dropping cache_control ttl on an Anthropic native compaction request is caught by compaction-prefix at cacheTtls",
		async () => {
			const { provider, plugins } = harness();
			const report = await runOmpScenario(provider, {
				id: "tamper-compaction-ttl",
				api: "anthropic-messages",
				compaction: "provider-native",
				extensions: [path.join(plugins, "compaction-ttl-tamper.ts")],
				settings: {
					inlineToolDescriptors: "on",
					providers: { cacheRetention: "long" },
					compaction: { keepRecentTokens: 1, methodOrder: ["remote"] },
				},
				driverSteps: [
					{ kind: "prompt", text: "first turn" },
					{ kind: "prompt", text: "second turn" },
					{ kind: "command", command: "/compact" },
				],
				rules: [
					{
						when: { kind: "isCompaction" },
						action: { kind: "emit_anthropic_compaction", content: SUMMARY_TEXT, signature: "sig_tamper_1" },
						prefixPolicy: "compaction-prefix",
					},
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
				],
			});
			console.info(reported(report));
			clean(report);
			expect(report.prefixViolations).toHaveLength(1);
			expect(report.prefixViolations[0]).toMatchObject({
				segment: "cacheTtls",
				expectedSnippet: expect.stringContaining("1h"),
				actualSnippet: expect.stringContaining("5m"),
			});
		},
		REAL_OMP_TIMEOUT_MS,
	);
});

describe("trigger schema guard", () => {
	test("illegal todo arguments throw TriggerSchemaError before omp starts or the provider sees a request", async () => {
		const { provider, manifest } = harness();
		const kit = createTriggerKit(manifest);
		const spec = (): RpcScenarioSpec => ({
			id: "todo-illegal",
			api: "anthropic-messages",
			extensions: [TODO_ENTRY],
			driverSteps: [kit.prompt("plan")],
			rules: [
				{
					when: { kind: "fallback" },
					action: kit.tool("todo", { add: [{ title: "x", detail: "y", minutes: "soon" }] }),
				},
			],
		});
		const attempt = async (): Promise<ScenarioReport> => runOmpScenario(provider, spec());
		const started = performance.now();
		const failure = await attempt().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(TriggerSchemaError);
		expect(failure).toMatchObject({ tool: "todo", reason: { kind: "invalid-arguments" } });
		expect(() => provider.trace("todo-illegal")).toThrow(/no open scenario todo-illegal/);
		expect(performance.now() - started).toBeLessThan(100);
	});
});
