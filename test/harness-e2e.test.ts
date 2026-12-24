import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractToolManifest, reconcileManifestWithWire, type ToolManifest } from "../lib/harness/manifest.ts";
import { runOmpScenario, type ScenarioReport } from "../lib/harness/omp-runner.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { type DriverStep, matches, type RpcScenarioSpec } from "../lib/harness/scenario.ts";
import { createTriggerKit, TriggerSchemaError } from "../lib/harness/trigger-gen.ts";
import type { WireApi, WireRequestSnapshot } from "../lib/harness/wire-schema.ts";

const OMOMP = path.resolve(import.meta.dir, "..", "..");
const TODO_ENTRY = path.join(OMOMP, "omp-todo-more", "index.ts");
const OMP_CONFIG_AGENT = path.join(OMOMP, "omp-config", "agent");
const SYSTEM_PROMPT_REPLACE = path.join(OMP_CONFIG_AGENT, "extensions-last", "system-prompt-replace", "index.ts");
const APPEND_SYSTEM_MODEL = path.join(OMP_CONFIG_AGENT, "extensions", "append-system-model", "index.ts");
const TOOL_TOPICS = path.join(OMP_CONFIG_AGENT, "extensions", "tool-topics", "index.ts");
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

function systemOf(snapshot: WireRequestSnapshot | undefined): readonly string[] {
	if (snapshot === undefined) throw new Error("scenario issued fewer requests than expected");
	return snapshot.systemBlocks;
}

beforeAll(async () => {
	provider = startHarnessProvider();
	todoManifest = await extractToolManifest([TODO_ENTRY]);
	plugins = await mkdtemp("/tmp/omomp-harness-plugins-");
	await Promise.all(
		Object.entries(PLUGIN_SOURCES).map(([file, lines]) => writeFile(path.join(plugins ?? "", file), `${lines.join("\n")}\n`)),
	);
});

afterAll(async () => {
	if (plugins !== undefined) await rm(plugins, { recursive: true, force: true });
	await provider?.stop();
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
			const { provider } = harness();
			const report = await runOmpScenario(provider, {
				id: "omp-config-compact",
				api: "anthropic-messages",
				extensions: [SYSTEM_PROMPT_REPLACE, APPEND_SYSTEM_MODEL],
				settings: { compaction: { keepRecentTokens: 1 } },
				allowedLogs: [/REPLACE-SYSTEM-default\.yml\[\d+\] literal .* found no target in the system prompt/],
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
					extensions: [SYSTEM_PROMPT_REPLACE, APPEND_SYSTEM_MODEL, TOOL_TOPICS, TODO_ENTRY],
					settings: {
						inlineToolDescriptors: "on",
						providers: { cacheRetention: "long" },
						compaction: { keepRecentTokens: 1, methodOrder: ["remote"] },
					},
					allowedLogs: [/REPLACE-SYSTEM-default\.yml\[\d+\] literal .* found no target in the system prompt/],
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
