import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	type AgentSession,
	type AskToolDetails,
	AuthStorage,
	type CustomTool,
	createAgentSession,
	ModelRegistry,
	type OptionNote,
	SessionManager,
	Settings,
	z,
} from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { MAIN_LANE } from "../lib/harness/prefix-oracle.ts";
import { HARNESS_MODEL_ID, type HarnessProvider, type ScenarioTrace, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { matches, type ScenarioRule, type ScenarioSpec } from "../lib/harness/scenario.ts";
import type { ModelAction, WireRequestSnapshot } from "../lib/harness/wire-schema.ts";
import { COMPACT_REGISTRY_SYMBOL } from "../src/compact-handoff.ts";
import { omompTool } from "../src/tool-entry.ts";
import {
	attachUserIntent,
	USER_INTENT_SOURCE,
	USER_INTENT_SYMBOL,
	type UserIntentGroup,
	type UserIntentReconcileConfig,
	type UserIntentRuling,
	type UserIntentSnapshot,
} from "../src/user-intent.ts";

const E2E_TIMEOUT_MS = 60_000;
const SUMMARIZER_SYSTEM = "Summarize user";

const emitPayloadParams = z.object({
	payload: z.string(),
});

const askParams = z.object({
	question: z.string(),
});

const emitPayloadTool = omompTool({
	name: "emit_payload",
	label: "Emit Payload",
	description: "Emit a synthetic payload in-process.",
	loadMode: "essential",
	parameters: emitPayloadParams,
	async execute(_toolCallId: string, params: { payload: string }) {
		return {
			content: [{ type: "text" as const, text: `emitted:${params.payload.length}` }],
		};
	},
} satisfies CustomTool<typeof emitPayloadParams>);

const mockAskTool = omompTool({
	name: "ask",
	label: "Ask",
	description: "Mock ask tool returning human answers and option notes.",
	loadMode: "essential",
	parameters: askParams,
	async execute(_toolCallId: string, params: { question: string }) {
		const note: OptionNote = {
			name: "q1",
			question: params.question,
			option: "Use strict mode",
			value: "Use strict mode",
			text: "Never bypass cache prefix",
		};
		const details: AskToolDetails = {
			answers: [{ name: "q1", question: params.question, answer: "Use strict mode" }],
			notes: [note],
		};
		return {
			content: [{ type: "text" as const, text: "Use strict mode [note: Use strict mode — Never bypass cache prefix]" }],
			details,
		};
	},
} satisfies CustomTool<typeof askParams, AskToolDetails>);

type ReconcileTurn =
	| { readonly entryId: string; readonly kind: "user"; readonly text: string }
	| { readonly entryId: string; readonly kind: "ask"; readonly answers: readonly { readonly question: string; readonly answer: string }[] };

type ReconcileInputPayload = {
	readonly previousSnapshot: UserIntentSnapshot | null;
	readonly incrementalTurns: readonly ReconcileTurn[];
};

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractMessageText(rawJson: string): string {
	const parsed: unknown = JSON.parse(rawJson);
	if (!isRecordValue(parsed)) return "";
	const content = parsed.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecordValue(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

function parseReconcilerInput(snapshot: WireRequestSnapshot): ReconcileInputPayload {
	const first = snapshot.messages[0];
	if (first === undefined) return { previousSnapshot: null, incrementalTurns: [] };
	const text = extractMessageText(first.rawJson);
	const match = /```json\n([\s\S]*?)\n```/.exec(text);
	if (match?.[1] === undefined) return { previousSnapshot: null, incrementalTurns: [] };
	return JSON.parse(match[1]) as ReconcileInputPayload;
}

function commitFromReconcilerRequest(snapshot: WireRequestSnapshot): ModelAction {
	const payload = parseReconcilerInput(snapshot);
	const groups: UserIntentGroup[] = [...(payload.previousSnapshot?.groups ?? [])];
	const rulings: UserIntentRuling[] = [...(payload.previousSnapshot?.rulings ?? [])];
	for (const turn of payload.incrementalTurns) {
		if (turn.kind === "user") {
			const clip = turn.text.slice(0, 140);
			groups.push({
				id: `g-${turn.entryId}`,
				topic: "User Request",
				status: "active",
				summary: clip,
				anchors: [{ entryId: turn.entryId, quote: clip }],
			});
			if (/(?:ruling|constraint|require|keep)/i.test(turn.text)) {
				rulings.push({
					id: `r-${turn.entryId}`,
					summary: clip,
					anchors: [{ entryId: turn.entryId, quote: clip }],
				});
			}
		} else {
			const summary = turn.answers.map((item) => `${item.question} -> ${item.answer}`).join("; ");
			const quote = turn.answers[0]?.answer ?? "answered";
			rulings.push({
				id: `r-${turn.entryId}`,
				summary,
				anchors: [{ entryId: turn.entryId, quote }],
			});
		}
	}
	return {
		kind: "emit_tool_calls",
		calls: [
			{
				id: `toolu_reconcile_${snapshot.turnIndex}`,
				name: "commit_user_intent",
				args: {
					groups,
					rulings,
					openQuestions: [],
				},
			},
		],
	};
}

function reconcilerRule(): ScenarioRule {
	return {
		when: { kind: "containsText", text: "user-intent reconciler", scope: "system" },
		lane: "user-intent",
		prefixPolicy: "reset-expected",
		action: commitFromReconcilerRequest,
	};
}

function modelsYaml(baseUrl: string): string {
	return `${JSON.stringify(
		{
			providers: {
				harness: {
					baseUrl,
					api: "anthropic-messages",
					auth: "none",
					authHeader: false,
					models: [
						{
							id: HARNESS_MODEL_ID,
							name: "Harness Scenario Model",
							reasoning: true,
							input: ["text"],
							contextWindow: 200_000,
							maxTokens: 8_192,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							thinking: {
								mode: "anthropic-adaptive",
								efforts: ["low", "medium", "high", "xhigh"],
								supportsDisplay: true,
							},
							compat: {
								supportsServerCompaction: true,
								supportsMidConversationToolChanges: true,
								supportsPerMessageEffort: true,
								supportsOutputEffort: true,
								supportsLongCacheRetention: true,
								supportsMidConversationSystem: true,
							},
							remoteCompaction: { api: "anthropic-messages", enabled: true },
						},
					],
				},
			},
		},
		null,
		2,
	)}\n`;
}

function mainSnapshots(trace: ScenarioTrace): readonly WireRequestSnapshot[] {
	return trace.timeline.filter((entry) => entry.lane === MAIN_LANE).map((entry) => entry.snapshot);
}

function messageTexts(snapshot: WireRequestSnapshot): readonly string[] {
	return snapshot.messages.map((message) => extractMessageText(message.rawJson));
}

function findReferenceMessage(snapshot: WireRequestSnapshot): { readonly index: number; readonly role: string; readonly text: string } {
	for (const message of snapshot.messages) {
		const text = extractMessageText(message.rawJson);
		if (text.includes("<user-intent-reference>")) {
			return { index: message.index, role: message.role, text };
		}
	}
	throw new Error(`expected <user-intent-reference> in turn ${snapshot.turnIndex}`);
}

let provider: HarnessProvider | undefined;

function activeProvider(): HarnessProvider {
	if (provider === undefined) throw new Error("harness provider not started");
	return provider;
}

async function runInProcessSession(options: {
	readonly id: string;
	readonly rules: readonly ScenarioRule[];
	readonly settingsOverrides?: Readonly<Record<string, unknown>>;
	readonly uiConfig?: UserIntentReconcileConfig;
	readonly run: (session: AgentSession, harnessProvider: HarnessProvider, scenarioId: string) => Promise<void>;
}): Promise<ScenarioTrace> {
	const harnessProvider = activeProvider();
	const dir = await mkdtemp(path.join(os.tmpdir(), `compact-ui-e2e-${options.id}-`));
	const cwd = path.join(dir, "cwd");
	const spec: ScenarioSpec = {
		id: options.id,
		api: "anthropic-messages",
		compaction: "provider-native",
		extensions: [],
		driverSteps: [],
		rules: options.rules,
	};
	harnessProvider.open(spec);
	let closed = false;
	let session: AgentSession | undefined;
	let modelRegistry: ModelRegistry | undefined;
	let auth: AuthStorage | undefined;
	try {
		await writeFile(path.join(dir, "models.yml"), modelsYaml(harnessProvider.baseUrl(spec.id, "anthropic-messages")));
		await writeFile(path.join(dir, ".keep"), "");
		await import("node:fs/promises").then((fs) => fs.mkdir(cwd, { recursive: true }));
		const settings = Settings.isolated({
			"providers.cacheRetention": "long",
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": ["remote"],
			"modelRoles.default": `harness/${HARNESS_MODEL_ID}`,
			...options.settingsOverrides,
		});
		auth = await AuthStorage.create(path.join(dir, "auth.db"));
		modelRegistry = new ModelRegistry(auth, path.join(dir, "models.yml"), {
			settings,
			cacheDbPath: path.join(dir, "cache.db"),
		});
		const model = modelRegistry.find("harness", HARNESS_MODEL_ID);
		if (model === undefined) throw new Error("harness/scenario-model missing from ModelRegistry");
		const created = await createAgentSession({
			cwd,
			agentDir: dir,
			settings,
			authStorage: auth,
			modelRegistry,
			model,
			sessionManager: SessionManager.inMemory(cwd),
			taskDepth: 0,
			bindProcessState: false,
			cacheWarming: "off",
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			noContextFiles: true,
			skipPythonPreflight: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: ["emit_payload", "ask"],
			restrictToolNames: true,
			allowRestrictedCustomTools: true,
			customTools: [emitPayloadTool, mockAskTool],
			preloadedPreparedExtensions: [
				{
					path: "<inline-ui>",
					resolvedPath: "<inline-ui>",
					factory: (pi) => {
						attachUserIntent(pi, options.uiConfig);
					},
					error: null,
				},
			],
		});
		session = created.session;
		await initializeExtensions(session, {
			mode: "rpc",
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: (error) => {
				throw new Error(error.error);
			},
		});
		await options.run(session, harnessProvider, spec.id);
		closed = true;
		return harnessProvider.close(spec.id);
	} finally {
		await session?.dispose();
		modelRegistry?.dispose();
		auth?.close();
		AgentRegistry.resetGlobalForTests();
		Reflect.deleteProperty(globalThis, USER_INTENT_SYMBOL);
		Reflect.deleteProperty(globalThis, COMPACT_REGISTRY_SYMBOL);
		if (!closed) harnessProvider.close(spec.id);
		await rm(dir, { recursive: true, force: true });
	}
}

beforeAll(() => {
	provider = startHarnessProvider();
});

afterAll(async () => {
	await provider?.stop();
});

describe("in-process real AgentSession wire E2E for #68 user-intent compaction handoff", () => {
	test(
		"1) manual compact + idle wait (0 autonomous requests) + two prompt turns with ask OptionNote",
		async () => {
			let requestsAfterCompact = -1;
			const trace = await runInProcessSession({
				id: "inproc-manual-compact",
				rules: [
					reconcilerRule(),
					{
						when: { kind: "isCompaction" },
						prefixPolicy: "compaction-prefix",
						action: { kind: "emit_anthropic_compaction", content: "manual summary 1", signature: "sig_manual_1" },
					},
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "ask_1", name: "ask", args: { question: "Which mode should apply?" } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "ask" },
						action: { kind: "emit_text", text: "Understood, strict mode enabled." },
					},
					{
						when: { kind: "containsText", text: "manual summary 1", scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "resumed turn 1" },
					},
					{
						when: { kind: "fallback" },
						action: { kind: "emit_text", text: "ok" },
					},
				],
				async run(session, harnessProvider, scenarioId) {
					await session.prompt("Build strict cache prefix support and keep zero regressions.");
					await session.compact();
					requestsAfterCompact = harnessProvider.trace(scenarioId).timeline.length;
					await Bun.sleep(300);
					expect(harnessProvider.trace(scenarioId).timeline.length).toBe(requestsAfterCompact);
					await session.prompt("Continue with step two.");
					await session.prompt("Continue with step three.");
				},
			});

			expect(trace.diagnostics).toEqual([]);
			expect(trace.prefixViolations).toEqual([]);
			expect(trace.timeline.some((entry) => entry.lane === "user-intent")).toBe(true);
			expect(trace.timeline.some((entry) => entry.policy === "compaction-prefix")).toBe(true);

			const main = mainSnapshots(trace);
			const firstPostCompactIndex = main.findIndex((snapshot) =>
				matches({ kind: "containsText", text: "Continue with step two.", scope: "messages" }, snapshot),
			);
			expect(firstPostCompactIndex).toBeGreaterThanOrEqual(2);
			expect(trace.timeline.filter((entry) => entry.lane === MAIN_LANE)[firstPostCompactIndex]?.policy).toBe("reset-expected");
			expect(trace.timeline.filter((entry) => entry.lane === MAIN_LANE)[firstPostCompactIndex + 1]?.policy).toBe("strict-append");

			const postCompact = main[firstPostCompactIndex]!;
			const ref = findReferenceMessage(postCompact);
			const promptIndex = postCompact.messages.findIndex((message) =>
				extractMessageText(message.rawJson).includes("Continue with step two."),
			);
			expect(ref.role).toBe("user");
			expect(ref.role).not.toBe("system");
			expect(ref.index).toBeLessThan(promptIndex);
			expect(ref.text).toContain("binding user directive in full force");
			expect(ref.text).toContain("### Active User Goals & Requests");
			expect(ref.text).toContain("### Standing Rulings & Constraints");
			expect(ref.text).toContain("Never bypass cache prefix");

			const secondPostCompact = main[firstPostCompactIndex + 1]!;
			expect(messageTexts(secondPostCompact).filter((text) => text.includes("<user-intent-reference>"))).toHaveLength(1);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"2) pre-prompt threshold compaction inside session.prompt(...) after before_agent_start",
		async () => {
			const triggeringPrompt = `Trigger pre-prompt compaction ${"p ".repeat(40_000)}`;
			const trace = await runInProcessSession({
				id: "inproc-preprompt-threshold",
				settingsOverrides: {
					"compaction.thresholdTokens": 35_000,
				},
				rules: [
					reconcilerRule(),
					{
						when: { kind: "isCompaction" },
						prefixPolicy: "compaction-prefix",
						action: { kind: "emit_anthropic_compaction", content: "preprompt summary", signature: "sig_preprompt" },
					},
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "emit_pre_1", name: "emit_payload", args: { payload: "x ".repeat(40_000) } }],
						},
					},
					{
						when: { kind: "containsText", text: "preprompt summary", scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "preprompt resumed" },
					},
					{
						when: { kind: "fallback" },
						action: { kind: "emit_text", text: "ok" },
					},
				],
				async run(session) {
					await session.prompt("Initial goal: preserve strict invariants across pre-prompt compaction.");
					await session.prompt(triggeringPrompt);
					await session.prompt("Follow-up after pre-prompt compaction.");
				},
			});

			expect(trace.diagnostics).toEqual([]);
			expect(trace.prefixViolations).toEqual([]);
			const main = mainSnapshots(trace);
			const postCompact = main.find((snapshot) =>
				matches({ kind: "containsText", text: "preprompt summary", scope: "messages" }, snapshot),
			);
			expect(postCompact).toBeDefined();
			const ref = findReferenceMessage(postCompact!);
			const promptIndex = postCompact!.messages.findIndex((message) =>
				extractMessageText(message.rawJson).includes("Trigger pre-prompt compaction"),
			);
			expect(ref.role).toBe("user");
			expect(ref.index).toBeLessThan(promptIndex);
			expect(ref.text).toContain("Initial goal: preserve strict invariants across pre-prompt compaction.");
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"3) mid-turn threshold compaction via emit_payload ~60k tokens triggering maintainContextMidRun",
		async () => {
			const trace = await runInProcessSession({
				id: "inproc-midturn-threshold",
				settingsOverrides: {
					"compaction.thresholdTokens": 60_000,
				},
				rules: [
					reconcilerRule(),
					{
						when: { kind: "isCompaction" },
						prefixPolicy: "compaction-prefix",
						action: { kind: "emit_anthropic_compaction", content: "midway summary", signature: "sig_midway" },
					},
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "emit_a", name: "emit_payload", args: { payload: "x ".repeat(35_000) } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "emit_payload" },
						times: 1,
						action: {
							kind: "emit_tool_calls",
							calls: [{ id: "emit_b", name: "emit_payload", args: { payload: "x ".repeat(110_000) } }],
						},
					},
					{
						when: { kind: "containsText", text: "midway summary", scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "midway turn finished" },
					},
					{
						when: { kind: "fallback" },
						action: { kind: "emit_text", text: "ok" },
					},
				],
				async run(session) {
					await session.prompt("Long turn requiring mid-run compaction with strict intent preservation.");
					await session.prompt("Subsequent turn after mid-run compaction.");
				},
			});

			expect(trace.diagnostics).toEqual([]);
			expect(trace.prefixViolations).toEqual([]);
			const main = mainSnapshots(trace);
			const compacted = main.filter(
				(snapshot) => !snapshot.isCompaction && matches({ kind: "containsText", text: "midway summary", scope: "messages" }, snapshot),
			);
			expect(compacted.length).toBeGreaterThanOrEqual(2);
			const sameTurnNextRequest = compacted[0]!;
			expect(
				matches({ kind: "containsText", text: "Subsequent turn after mid-run compaction.", scope: "messages" }, sameTurnNextRequest),
			).toBe(false);
			const ref = findReferenceMessage(sameTurnNextRequest);
			expect(ref.role).toBe("system");
			expect(ref.text).toContain("Long turn requiring mid-run compaction with strict intent preservation.");
			expect(messageTexts(compacted[1]!).filter((text) => text.includes("<user-intent-reference>"))).toHaveLength(1);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"4) provider 400 prompt is too long overflow + agent.continue() retry delivers reference with no extra request",
		async () => {
			const trace = await runInProcessSession({
				id: "inproc-overflow-retry",
				rules: [
					reconcilerRule(),
					{
						when: { kind: "isCompaction" },
						prefixPolicy: "compaction-prefix",
						action: { kind: "emit_anthropic_compaction", content: "overflow summary", signature: "sig_overflow" },
					},
					{
						when: { kind: "containsText", text: "Second prompt triggering 400 overflow.", scope: "last-message" },
						times: 1,
						action: {
							kind: "emit_error",
							status: 400,
							errorType: "invalid_request_error",
							message: "prompt is too long: 210000 tokens > 200000 maximum",
						},
					},
					{
						when: { kind: "containsText", text: "overflow summary", scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "recovered after overflow" },
					},
					{
						when: { kind: "fallback" },
						action: { kind: "emit_text", text: "ok" },
					},
				],
				async run(session) {
					await session.prompt(`First prompt goal: keep overflow recovery exact. ${"w ".repeat(20_000)}`);
					await session.prompt("Second prompt triggering 400 overflow.");
				},
			});

			expect(trace.diagnostics).toEqual([]);
			expect(trace.prefixViolations).toEqual([]);
			const main = mainSnapshots(trace);
			expect(main).toHaveLength(4);
			const retryRequest = main[3]!;
			const ref = findReferenceMessage(retryRequest);
			expect(ref.role).toBe("system");
			expect(ref.text).toContain("First prompt goal: keep overflow recovery exact.");
			expect(matches({ kind: "containsText", text: "Second prompt triggering 400 overflow.", scope: "messages" }, retryRequest)).toBe(true);
		},
		E2E_TIMEOUT_MS,
	);

	test(
		"5) 2nd multi-compaction superseding update when v1 handoff is kept in tail",
		async () => {
			let compactionRun = 0;
			const trace = await runInProcessSession({
				id: "inproc-multi-compaction-supersede",
				settingsOverrides: {
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 3_000,
				},
				rules: [
					reconcilerRule(),
					{
						when: {
							kind: "all",
							of: [
								{ kind: "containsText", text: SUMMARIZER_SYSTEM, scope: "system" },
								{ kind: "containsText", text: "Summarize conversation changes as a pull request description", scope: "messages" },
							],
						},
						lane: "compaction",
						prefixPolicy: "reset-expected",
						action: { kind: "emit_text", text: "short summary" },
					},
					{
						when: {
							kind: "all",
							of: [
								{ kind: "containsText", text: SUMMARIZER_SYSTEM, scope: "system" },
								{ kind: "containsText", text: "Turn prefix too large", scope: "messages" },
							],
						},
						lane: "compaction",
						prefixPolicy: "reset-expected",
						action: { kind: "emit_text", text: "turn prefix summary" },
					},
					{
						when: { kind: "containsText", text: SUMMARIZER_SYSTEM, scope: "system" },
						lane: "compaction",
						prefixPolicy: "reset-expected",
						action: () => {
							compactionRun += 1;
							return { kind: "emit_text", text: `<summary>soft summary ${compactionRun}</summary>` };
						},
					},
					{
						when: { kind: "turnIndex", equals: 0 },
						action: { kind: "emit_text", text: Array.from({ length: 4_000 }, (_, index) => `a${index}`).join(" ") },
					},
					{
						when: { kind: "containsText", text: "Mid filler prompt", scope: "last-message" },
						action: { kind: "emit_text", text: Array.from({ length: 1_200 }, (_, index) => `b${index}`).join(" ") },
					},
					{
						when: { kind: "containsText", text: "soft summary 2", scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "v2 resumed" },
					},
					{
						when: { kind: "containsText", text: "soft summary 1", scope: "messages" },
						prefixPolicy: "reset-expected",
						times: 1,
						action: { kind: "emit_text", text: "v1 resumed" },
					},
					{
						when: { kind: "fallback" },
						action: { kind: "emit_text", text: "ok" },
					},
				],
				async run(session) {
					await session.prompt("Initial goal v1: ship user-intent handoff.");
					await session.prompt("Mid filler prompt");
					await session.prompt("v1 constraint: keep legacy flag off.");
					await session.compact();
					await session.prompt("New human ruling v2: require strict token budget everywhere.");
					await session.compact();
					await session.prompt("Confirm active rulings after second compaction.");
				},
			});

			expect(trace.diagnostics).toEqual([]);
			expect(trace.prefixViolations).toEqual([]);
			expect(compactionRun).toBe(2);

			const main = mainSnapshots(trace);
			const finalRequest = main.at(-1)!;
			const texts = messageTexts(finalRequest);
			const superseding = texts.find(
				(text) =>
					text.includes(`This reminder supersedes every earlier reminder from ${USER_INTENT_SOURCE}; only this one applies.`) &&
					text.includes("New human ruling v2: require strict token budget everywhere."),
			);
			expect(superseding).toBeDefined();
			expect(texts.filter((text) => text.includes("<user-intent-reference>")).length).toBe(2);
		},
		E2E_TIMEOUT_MS,
	);
});
