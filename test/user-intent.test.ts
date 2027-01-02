import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, type CompactionPreparation, type FileOperations, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, ToolCall, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import {
	BTW_INJECT_MESSAGE_TYPE,
	type CustomMessage,
	type ExtensionContext,
	type OptionNote,
	type SessionEntry,
	SKILL_PROMPT_MESSAGE_TYPE,
	z,
} from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { COMPACT_REGISTRY_SYMBOL, COMPACTION_PROMPT, getSharedCompactCoordinator } from "../src/compact-handoff.ts";
import { stubExtensionContext } from "../src/host-stub.ts";
import {
	attachUserIntent,
	buildReconcileDelta,
	compactionCutoffEntryId,
	extractAskAnswers,
	extractHumanText,
	getSharedUserIntentCoordinator,
	hasUserIntentDelta,
	parseUserIntentSnapshot,
	readUserIntentView,
	renderUserIntentReference,
	runUserIntentReconcile,
	USER_INTENT_ENTRY,
	USER_INTENT_REVISION,
	USER_INTENT_ROLE,
	USER_INTENT_SOURCE,
	USER_INTENT_SYMBOL,
	type UserIntentExtensionAPI,
	type UserIntentRoleModel,
	type UserIntentSnapshot,
} from "../src/user-intent.ts";

const workDir = mkdtempSync(join(tmpdir(), "shared-user-intent-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const TEST_MODEL = {
	provider: "anthropic",
	id: "claude-sonnet-5-6",
	name: "Claude Sonnet 5.6",
	api: "anthropic-messages",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8192,
} as unknown as Model;

const TEST_ROLE_MODEL: UserIntentRoleModel = {
	role: USER_INTENT_ROLE,
	model: TEST_MODEL,
	level: undefined,
};

function userMsg(text: string, extra?: Partial<UserMessage>): UserMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		attribution: "user",
		timestamp: Date.now(),
		...extra,
	};
}

function assistantMsg(text: string, toolCalls: readonly ToolCall[] = []): AssistantMessage {
	return {
		role: "assistant",
		content: [...(text ? [{ type: "text" as const, text }] : []), ...toolCalls],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5-6",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

function askToolResult(
	question: string,
	answer: string,
	options?: {
		readonly note?: { option: string; text: string };
		readonly isError?: boolean;
		readonly timedOut?: boolean;
		readonly afk?: boolean;
	},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `ask-${Math.random().toString(36).slice(2)}`,
		toolName: "ask",
		content: [{ type: "text", text: answer }],
		isError: options?.isError ?? false,
		details: {
			answers: [{ name: "q1", question, answer }],
			...(options?.note
				? { notes: [{ name: "q1", question, option: options.note.option, value: options.note.option, text: options.note.text }] }
				: {}),
			...(options?.timedOut ? { timedOut: true } : {}),
			...(options?.afk ? { afk: true } : {}),
		},
		timestamp: Date.now(),
	};
}

function toolResultMsg(toolName: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `tr-${Math.random().toString(36).slice(2)}`,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

function createHostHarness(sessionManager: SessionManager) {
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	const bus = new EventBus();
	const warnings: string[] = [];
	const createApi = (): UserIntentExtensionAPI => ({
		on: ((name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		}) as unknown as UserIntentExtensionAPI["on"],
		appendEntry: (customType, data) => {
			sessionManager.appendCustomEntry(customType, data);
		},
		events: Object.assign(new EventBus(), { emit: bus.emit }),
		logger: {
			warn: (message) => warnings.push(message),
		},
	});
	const emit = async (name: string, event: unknown, ctx: ExtensionContext) => {
		const results: unknown[] = [];
		for (const fn of handlers.get(name) ?? []) {
			results.push(await fn(event, ctx));
		}
		return results;
	};
	return { api: createApi(), createApi, emit, unload: () => handlers.clear(), warnings };
}

function mainCtx(sessionManager: SessionManager): ExtensionContext {
	return stubExtensionContext({
		cwd: workDir,
		model: TEST_MODEL,
		sessionManager,
		agent: { kind: "main", id: "main", name: "main", depth: 0 },
	});
}

function subCtx(sessionManager: SessionManager): ExtensionContext {
	return stubExtensionContext({
		cwd: workDir,
		model: TEST_MODEL,
		sessionManager,
		agent: { kind: "sub", id: "mentor-1", name: "mentor:default", depth: 1, parentId: "main" },
	});
}

beforeEach(() => {
	Reflect.deleteProperty(globalThis, USER_INTENT_SYMBOL);
	Reflect.deleteProperty(globalThis, COMPACT_REGISTRY_SYMBOL);
});

describe("shared user-intent extraction, snapshot reading, and rendering", () => {
	test("filters synthetic/agent/host-injected blocks and non-human ask results while preserving human inputs and notes", () => {
		expect(extractHumanText("<system-reminder>noise</system-reminder>\nReal request <irc>chat</irc>")).toBe("Real request");
		expect(extractAskAnswers(askToolResult("Scope?", "shared only", { note: { option: "shared only", text: "skip ask-more" } }))).toEqual([
			{ question: "Scope?", answer: "shared only [note: shared only — skip ask-more]" },
		]);
		expect(extractAskAnswers(askToolResult("Timed out?", "yes", { timedOut: true }))).toBeNull();
		expect(extractAskAnswers(askToolResult("Errored?", "yes", { isError: true }))).toBeNull();
		expect(extractAskAnswers(askToolResult("AFK proxy?", "yes", { afk: true }))).toBeNull();
	});

	test("reads latest valid snapshot on branch plus un-reconciled tail, supports untilEntryId cutoff, and follows branch rewind", () => {
		const sm = SessionManager.inMemory(workDir);
		const u1 = sm.appendMessage(userMsg("Build user intent reconciler"));
		sm.appendMessage(assistantMsg("Sure, let's clarify scope."));
		sm.appendMessage(userMsg("agent nudge", { attribution: "agent" }));
		sm.appendMessage(userMsg("synthetic prompt", { attribution: "user", synthetic: true }));
		const a1 = sm.appendMessage(askToolResult("Where should it live?", "shared"));
		const snap1: UserIntentSnapshot = {
			version: 1,
			coveredThroughEntryId: a1,
			groups: [
				{
					id: "g1",
					topic: "User intent reconcile",
					status: "active",
					summary: "Build dedicated user-intent reconciler in shared",
					anchors: [{ entryId: u1, quote: "Build user intent reconciler" }],
				},
			],
			rulings: [
				{
					id: "r1",
					summary: "Put it in shared",
					anchors: [{ entryId: a1, quote: "shared" }],
				},
			],
			openQuestions: [],
		};
		sm.appendCustomEntry(USER_INTENT_ENTRY, snap1);
		const u2 = sm.appendMessage(userMsg("Keep clean context, do not fork"));
		const branchPoint = sm.getLeafId();
		const u3 = sm.appendMessage(userMsg("Also wire user-prompt-inject"));

		const fullView = readUserIntentView(sm.getBranch());
		expect(fullView.snapshot).toEqual(snap1);
		expect(fullView.tail).toEqual([
			{ kind: "user", entryId: u2, text: "Keep clean context, do not fork" },
			{ kind: "user", entryId: u3, text: "Also wire user-prompt-inject" },
		]);

		const cutView = readUserIntentView(sm.getBranch(), { untilEntryId: u3 });
		expect(cutView.snapshot).toEqual(snap1);
		expect(cutView.tail).toEqual([{ kind: "user", entryId: u2, text: "Keep clean context, do not fork" }]);

		const rendered = renderUserIntentReference(fullView);
		expect(rendered).toContain("<user-intent-reference>");
		expect(rendered).toContain("NOT a direct task instruction");
		expect(rendered).toContain("Build user intent reconciler");
		expect(rendered).toContain("Keep clean context, do not fork");

		if (branchPoint === null) throw new Error("expected branchPoint");
		sm.branch(branchPoint);
		const u3Alt = sm.appendMessage(userMsg("Different follow-up"));
		const rewoundView = readUserIntentView(sm.getBranch());
		expect(rewoundView.snapshot).toEqual(snap1);
		expect(rewoundView.tail).toEqual([
			{ kind: "user", entryId: u2, text: "Keep clean context, do not fork" },
			{ kind: "user", entryId: u3Alt, text: "Different follow-up" },
		]);
	});

	test("buildReconcileDelta pairs human turns with bounded nearby assistant replies and omits tool outputs", () => {
		const sm = SessionManager.inMemory(workDir);
		sm.appendMessage(userMsg("Initial question"));
		sm.appendMessage(assistantMsg("Option A is clean context; Option B is fork."));
		sm.appendMessage(toolResultMsg("read", "HUGE_TOOL_OUTPUT_SHOULD_NOT_APPEAR"));
		const u2 = sm.appendMessage(userMsg("Go with Option A"));
		sm.appendMessage(assistantMsg("Understood, using clean context."));

		const delta = buildReconcileDelta(sm.getBranch(), null);
		expect(delta.turns.length).toBe(2);
		expect(delta.turns[1]?.turn.entryId).toBe(u2);
		expect(delta.turns[1]?.precedingAssistant).toBe("Option A is clean context; Option B is fork.");
		expect(delta.turns[1]?.followingAssistant).toBe("Understood, using clean context.");
		expect(JSON.stringify(delta)).not.toContain("HUGE_TOOL_OUTPUT_SHOULD_NOT_APPEAR");
	});
});

describe("shared clean-context reconciler loop, tools, and lifecycle", () => {
	test("runs clean-context reconcile using read_branch_window, search_branch, and bridged session_query (forbidding export_to), then commits snapshot", async () => {
		const sm = SessionManager.inMemory(workDir);
		const u1 = sm.appendMessage(userMsg("We need a user intent reconciler in shared."));
		sm.appendMessage(assistantMsg("Should we include omp-ask-more or use fork?"));
		const a1 = sm.appendMessage(askToolResult("Include omp-ask-more?", "No, skip omp-ask-more"));
		sm.appendMessage(assistantMsg("Got it, skipping omp-ask-more."));
		const u2 = sm.appendMessage(userMsg("Use clean context and sonnet5.6 low."));
		sm.appendMessage(assistantMsg("Configured clean context with role user-intent."));

		const seenRequests: {
			readonly messages: Context["messages"];
			readonly toolNames: readonly string[];
			readonly options: SimpleStreamOptions;
		}[] = [];
		const sessionQueryCalls: Record<string, unknown>[] = [];
		let step = 0;
		const complete = async (_model: Model, context: Context, options: SimpleStreamOptions): Promise<AssistantMessage> => {
			seenRequests.push({
				messages: structuredClone(context.messages),
				toolNames: context.tools?.map((t) => t.name) ?? [],
				options,
			});
			step += 1;
			if (step === 1) {
				return assistantMsg("", [
					{ type: "toolCall", id: "tc-win", name: "read_branch_window", arguments: { entryId: u1, before: 1, after: 2 } },
					{ type: "toolCall", id: "tc-search", name: "search_branch", arguments: { query: "omp-ask-more", role: "ask" } },
					{
						type: "toolCall",
						id: "tc-sq-bad",
						name: "session_query",
						arguments: { query: "SELECT 1", export_to: { path: "/tmp/x", format: "json" } },
					},
					{ type: "toolCall", id: "tc-sq-ok", name: "session_query", arguments: { query: "SELECT 'prior_decision'" } },
				]);
			}
			return assistantMsg("", [
				{
					type: "toolCall",
					id: "tc-commit",
					name: "commit_user_intent",
					arguments: {
						groups: [
							{
								id: "intent-reconcile",
								topic: "User intent reconcile",
								status: "active",
								summary: "Implement clean-context user-intent reconcile in shared",
								anchors: [{ entryId: u1, quote: "user intent reconciler in shared" }],
							},
						],
						rulings: [
							{
								id: "no-ask-more",
								summary: "Do not wire omp-ask-more",
								anchors: [{ entryId: a1, quote: "No, skip omp-ask-more" }],
							},
						],
						openQuestions: [],
					},
				},
			]);
		};

		const outcome = await runUserIntentReconcile(mainCtx(sm), {
			minTurns: 3,
			ports: {
				complete: complete as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
				resolveModels: () => [TEST_ROLE_MODEL],
				resolveSessionQuery: () => ({
					description: "Read-only SQL over sessions",
					parameters: z.object({ query: z.string(), export_to: z.unknown().optional() }),
					execute: async (params) => {
						sessionQueryCalls.push(params);
						return '{"rows":[{"v":"prior_decision"}]}';
					},
				}),
			},
		});

		expect(outcome.kind).toBe("committed");
		if (outcome.kind !== "committed") throw new Error("expected committed");
		expect(outcome.snapshot.coveredThroughEntryId).toBe(u2);
		expect(outcome.snapshot.groups[0]?.topic).toBe("User intent reconcile");
		expect(outcome.snapshot.rulings[0]?.summary).toBe("Do not wire omp-ask-more");
		expect(seenRequests.length).toBe(2);
		expect(seenRequests[0]?.options.reasoning).toBe(ThinkingLevel.Low);
		expect(seenRequests[0]?.toolNames).toEqual(["read_branch_window", "search_branch", "commit_user_intent", "session_query"]);
		expect(sessionQueryCalls).toEqual([{ query: "SELECT 'prior_decision'" }]);
		const secondMessages = seenRequests[1]?.messages ?? [];
		const serialized = JSON.stringify(secondMessages);
		expect(serialized).toContain("export_to is forbidden");
		expect(serialized).toContain("prior_decision");
		expect(serialized).toContain("No, skip omp-ask-more");
	});

	test("never triggers on subagents, serializes single in-flight per main session, and discards stale result after branch switch", async () => {
		const sm = SessionManager.inMemory(workDir);
		const rootEntry = sm.appendMessage(userMsg("Start task"));
		sm.appendMessage(userMsg("Second turn"));
		sm.appendMessage(userMsg("Third turn"));

		expect(await runUserIntentReconcile(subCtx(sm), { force: true })).toEqual({ kind: "skipped", reason: "subagent" });

		const gate = Promise.withResolvers<void>();
		let calls = 0;
		const complete = async (): Promise<AssistantMessage> => {
			calls += 1;
			await gate.promise;
			return assistantMsg("", [
				{
					type: "toolCall",
					id: "tc-commit",
					name: "commit_user_intent",
					arguments: { groups: [], rulings: [], openQuestions: [] },
				},
			]);
		};

		const harness = createHostHarness(sm);
		const coordinator = attachUserIntent(harness.api, {
			minTurns: 3,
			ports: {
				complete: complete as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
				resolveModels: () => [TEST_ROLE_MODEL],
			},
		});
		const ctx = mainCtx(sm);
		const p1 = coordinator.scheduleReconcile(harness.api, ctx);
		const p2 = coordinator.scheduleReconcile(harness.api, ctx);
		expect(p1).toBe(p2);
		expect(calls).toBe(1);

		sm.branch(rootEntry);
		sm.appendMessage(userMsg("Switched branch before reconcile finished"));
		await harness.emit("session_branch", {}, ctx);
		gate.resolve();
		const res = await p1;
		expect(res.kind === "stale" || res.kind === "skipped").toBe(true);
		expect(readUserIntentView(sm.getBranch()).snapshot).toBeNull();
	});

	test("extensions of one session attach once, and attach again after a reload", async () => {
		const sm = SessionManager.inMemory(workDir);
		const ctx = mainCtx(sm);
		const harness = createHostHarness(sm);
		attachUserIntent(harness.api);
		attachUserIntent(harness.createApi());
		expect(await harness.emit("session_branch", {}, ctx)).toHaveLength(1);
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		harness.unload();
		attachUserIntent(harness.createApi());
		attachUserIntent(harness.createApi());
		expect(await harness.emit("session_branch", {}, ctx)).toHaveLength(1);
	});

	test("integrates with compact-handoff: claims harness-provided ownership and injects snapshot plus pre-cut tail only", async () => {
		const sm = SessionManager.inMemory(workDir);
		const u1 = sm.appendMessage(userMsg("First goal"));
		sm.appendMessage(assistantMsg("Working on first goal"));
		sm.appendMessage(userMsg("Second refinement"));
		const u3 = sm.appendMessage(userMsg("Kept tail request"));

		const harness = createHostHarness(sm);
		attachUserIntent(harness.api, {
			minTurns: 1,
			ports: {
				complete: (async () =>
					assistantMsg("", [
						{
							type: "toolCall",
							id: "tc-commit",
							name: "commit_user_intent",
							arguments: {
								groups: [
									{
										id: "g1",
										topic: "Goal",
										status: "active",
										summary: "Deliver reconciled intent",
										anchors: [{ entryId: u1, quote: "First goal" }],
									},
								],
								rulings: [],
								openQuestions: [],
							},
						},
					])) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
				resolveModels: () => [TEST_ROLE_MODEL],
			},
		});

		const ctx = mainCtx(sm);
		const prep: CompactionPreparation = {
			firstKeptEntryId: u3,
			messagesToSummarize: [] as AgentMessage[],
			turnPrefixMessages: [] as AgentMessage[],
			recentMessages: [] as AgentMessage[],
			fileOps: { read: new Set(), edited: new Set(), written: new Set() } as FileOperations,
			tokensBefore: 1000,
			isSplitTurn: false,
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		};
		await harness.emit("session_before_compact", { preparation: prep, branchEntries: sm.getBranch() }, ctx);
		const compacting = await harness.emit("session.compacting", { sessionId: "s", messages: [] }, ctx);
		const result = compacting.find((item) => item !== undefined) as { prompt?: string; context?: string[] } | undefined;
		expect(result?.prompt).toBe(COMPACTION_PROMPT);
		expect(COMPACTION_PROMPT).toContain("harness-provided [omomp.shared/user-intent]");
		expect(result?.context?.some((line) => line.includes(`harness-provided [${USER_INTENT_SOURCE}]`))).toBe(true);
		const guidanceItem = result?.context?.find((line) => line.startsWith(`guidance [${USER_INTENT_SOURCE}]\n`));
		expect(guidanceItem).toBeDefined();
		expect(guidanceItem).toContain("<user-intent-reference>");
		expect(guidanceItem).toContain("Deliver reconciled intent");

		const customSnapEntry = sm
			.getBranch()
			.findLast((entry: SessionEntry) => entry.type === "custom" && entry.customType === USER_INTENT_ENTRY);
		const snap = parseUserIntentSnapshot(customSnapEntry?.type === "custom" ? customSnapEntry.data : undefined);
		expect(snap?.coveredThroughEntryId).toBe(u3);

		const sm2 = SessionManager.inMemory(workDir);
		const a = sm2.appendMessage(userMsg("Old goal"));
		sm2.appendCustomEntry(USER_INTENT_ENTRY, {
			version: 1,
			coveredThroughEntryId: a,
			groups: [{ id: "g1", topic: "Old", status: "active", summary: "Old goal", anchors: [{ entryId: a, quote: "Old goal" }] }],
			rulings: [],
			openQuestions: [],
		});
		const preCut = sm2.appendMessage(userMsg("Pre-cut unreconciled turn"));
		const kept = sm2.appendMessage(userMsg("Kept tail turn"));
		sm2.appendCompaction("compact summary", undefined, kept, 5000);
		expect(compactionCutoffEntryId(sm2.getBranch())).toBe(kept);
		const secondCompacting = await harness.emit("session.compacting", { sessionId: "s-2", messages: [] }, mainCtx(sm2));
		const secondRes = secondCompacting.find((item) => item !== undefined) as { context?: string[] } | undefined;
		const secondGuidance = secondRes?.context?.find((line) => line.startsWith(`guidance [${USER_INTENT_SOURCE}]\n`));
		expect(secondGuidance).toContain("Old goal");
		expect(secondGuidance).toContain("Pre-cut unreconciled turn");
		expect(secondGuidance).toContain("Kept tail turn");
		const handoffs = getSharedCompactCoordinator().dueHandoffs(mainCtx(sm2));
		expect(handoffs.length).toBe(1);
		expect(handoffs[0]).toContain("Old goal");
		expect(handoffs[0]).toContain("Pre-cut unreconciled turn");
		expect(handoffs[0]).not.toContain("Kept tail turn");
		expect(hasUserIntentDelta(sm2.getBranch(), { minTurns: 2 })).toBe(true);
		expect(preCut).toBeTruthy();

		const subCompacting = await harness.emit("session.compacting", { sessionId: "sub-s", messages: [] }, subCtx(sm2));
		const subRes = subCompacting.find((item) => item !== undefined) as { context?: string[] } | undefined;
		expect(subRes?.context?.some((line) => line.includes(USER_INTENT_SOURCE))).toBe(false);
		expect(getSharedCompactCoordinator().dueHandoffs(subCtx(sm2))).toEqual([]);

		const smBranch = SessionManager.inMemory(workDir);
		const rootTurn = smBranch.appendMessage(userMsg("Shared root turn"));
		const branchA = smBranch.appendMessage(userMsg("Abandoned branch A turn"));
		smBranch.appendCustomEntry(USER_INTENT_ENTRY, {
			version: 1,
			coveredThroughEntryId: branchA,
			groups: [
				{
					id: "ga",
					topic: "BranchA",
					status: "active",
					summary: "Abandoned A goal",
					anchors: [{ entryId: branchA, quote: "Abandoned branch A turn" }],
				},
			],
			rulings: [],
			openQuestions: [],
		});
		smBranch.appendCompaction("branch A compact", undefined, branchA, 1000);
		smBranch.branch(rootTurn);
		const branchB = smBranch.appendMessage(userMsg("Active branch B pre-cut"));
		const keptB = smBranch.appendMessage(userMsg("Active branch B kept"));
		smBranch.appendCompaction("branch B compact", undefined, keptB, 2000);
		const branchBHandoffs = getSharedCompactCoordinator().dueHandoffs(mainCtx(smBranch));
		expect(branchBHandoffs.length).toBe(1);
		expect(branchBHandoffs[0]).toContain("Shared root turn");
		expect(branchBHandoffs[0]).toContain("Active branch B pre-cut");
		expect(branchBHandoffs[0]).not.toContain("Abandoned A goal");
		expect(branchBHandoffs[0]).not.toContain("Abandoned branch A turn");
		expect(branchBHandoffs[0]).not.toContain("Active branch B kept");
		expect(branchB).toBeTruthy();
	});

	test("getSharedUserIntentCoordinator adopts revisioned singleton across copies", () => {
		const first = getSharedUserIntentCoordinator();
		const second = getSharedUserIntentCoordinator();
		expect(second).toBe(first);
		expect(u2Check()).toBe(true);
	});

	test("retries invalid commit payload, falls back across model chain, and fails open without losing raw tail", async () => {
		const sm = SessionManager.inMemory(workDir);
		const u1 = sm.appendMessage(userMsg("First requirement"));
		sm.appendMessage(userMsg("Second requirement"));
		const u3 = sm.appendMessage(userMsg("Third requirement"));

		let attempt = 0;
		const fallbackOutcome = await runUserIntentReconcile(mainCtx(sm), {
			minTurns: 3,
			ports: {
				resolveModels: () => [
					TEST_ROLE_MODEL,
					{ role: "default", model: { ...TEST_MODEL, id: "claude-opus-5-6" } as unknown as Model, level: undefined },
				],
				complete: (async (model: Model) => {
					attempt += 1;
					if (model.id === "claude-sonnet-5-6") {
						return { ...assistantMsg(""), stopReason: "error", errorMessage: "rate limited" } as AssistantMessage;
					}
					if (attempt === 2) {
						return assistantMsg("", [
							{ type: "toolCall", id: "bad-commit", name: "commit_user_intent", arguments: { groups: "not-array" } },
						]);
					}
					return assistantMsg("", [
						{
							type: "toolCall",
							id: "good-commit",
							name: "commit_user_intent",
							arguments: {
								groups: [
									{
										id: "g1",
										topic: "Core",
										status: "active",
										summary: "Three requirements merged",
										anchors: [{ entryId: u1, quote: "First requirement" }],
									},
								],
								rulings: [],
								openQuestions: [],
							},
						},
					]);
				}) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});
		expect(fallbackOutcome.kind).toBe("committed");
		if (fallbackOutcome.kind !== "committed") throw new Error("expected committed");
		expect(fallbackOutcome.snapshot.coveredThroughEntryId).toBe(u3);

		const failHarness = createHostHarness(sm);
		const coord = attachUserIntent(failHarness.api, {
			minTurns: 1,
			ports: {
				resolveModels: () => [TEST_ROLE_MODEL],
				complete: (async () => {
					throw new Error("upstream unavailable");
				}) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});
		const failed = await coord.scheduleReconcile(failHarness.api, mainCtx(sm), { force: true });
		expect(failed.kind).toBe("failed");
		expect(readUserIntentView(sm.getBranch()).tail.length).toBe(3);
	});

	test("returns null from captureState when session is empty or has zero pre-cut human turns (no inactiveClaim black hole)", async () => {
		const smEmpty = SessionManager.inMemory(workDir);
		const harness = createHostHarness(smEmpty);
		attachUserIntent(harness.api);

		const emptyCompacting = await harness.emit("session.compacting", { sessionId: "empty", messages: [] }, mainCtx(smEmpty));
		const emptyResult = emptyCompacting.find((item) => item !== undefined) as { context?: string[] } | undefined;
		expect(emptyResult?.context?.some((line) => line.includes(USER_INTENT_SOURCE))).toBe(false);
		expect(getSharedCompactCoordinator().dueHandoffs(mainCtx(smEmpty))).toEqual([]);

		const smZeroPreCut = SessionManager.inMemory(workDir);
		const u1 = smZeroPreCut.appendMessage(userMsg("Kept only turn"));
		smZeroPreCut.appendCompaction("compact summary", undefined, u1, 1000);
		const zeroPreCutCompacting = await harness.emit(
			"session.compacting",
			{ sessionId: "zero-precut", messages: [] },
			mainCtx(smZeroPreCut),
		);
		const zeroPreCutResult = zeroPreCutCompacting.find((item) => item !== undefined) as { context?: string[] } | undefined;
		expect(zeroPreCutResult?.context?.some((line) => line.includes(USER_INTENT_SOURCE))).toBe(false);
		expect(getSharedCompactCoordinator().dueHandoffs(mainCtx(smZeroPreCut))).toEqual([]);
	});

	test("splits subagent vs main-session audience rendering and uses main-session framing in compaction guidance and handoff", async () => {
		const sm = SessionManager.inMemory(workDir);
		const u1 = sm.appendMessage(userMsg("Implement slice 2"));
		const u2 = sm.appendMessage(userMsg("Do not touch compact-handoff"));
		const kept = sm.appendMessage(userMsg("Keep latest turn"));
		sm.appendCustomEntry(USER_INTENT_ENTRY, {
			version: 1,
			coveredThroughEntryId: u2,
			groups: [
				{
					id: "g-active",
					topic: "Slice 2",
					status: "active",
					summary: "Implement user-intent fixes",
					anchors: [{ entryId: u1, quote: "Implement slice 2" }],
				},
				{
					id: "g-done",
					topic: "Old draft",
					status: "completed",
					summary: "Finished initial prototype",
					anchors: [{ entryId: u1, quote: "Implement slice 2" }],
				},
			],
			rulings: [
				{
					id: "r1",
					summary: "Never touch compact-handoff",
					anchors: [{ entryId: u2, quote: "Do not touch compact-handoff" }],
				},
			],
			openQuestions: [{ id: "oq1", question: "Pending follow-up?" }],
		});
		const view = readUserIntentView(sm.getBranch());
		const subagentRendered = renderUserIntentReference(view);
		expect(subagentRendered).toContain("NOT a direct task instruction");
		expect(subagentRendered).toContain("### Intent Groups");
		expect(subagentRendered).not.toContain("### Active User Goals & Requests");

		const mainRendered = renderUserIntentReference(view, { audience: "main-session" });
		expect(mainRendered).not.toContain("NOT a direct task instruction");
		expect(mainRendered).toContain("binding user directive in full force");
		expect(mainRendered).toContain("NEVER re-ask questions or re-confirm choices already resolved");
		expect(mainRendered).toContain("### Active User Goals & Requests");
		expect(mainRendered).toContain("### Completed / Superseded Intent History");
		expect(mainRendered).toContain("### Standing Rulings & Constraints");
		expect(mainRendered).toContain("### Open Questions");

		sm.appendCompaction("summary", undefined, kept, 2000);
		const harness = createHostHarness(sm);
		attachUserIntent(harness.api);
		const compacting = await harness.emit("session.compacting", { sessionId: "aud", messages: [] }, mainCtx(sm));
		const compactingRes = compacting.find((item) => item !== undefined) as { context?: string[] } | undefined;
		const guidance = compactingRes?.context?.find((line) => line.startsWith(`guidance [${USER_INTENT_SOURCE}]\n`));
		expect(guidance).toContain("binding user directive in full force");
		expect(guidance).toContain("### Active User Goals & Requests");
		const handoffs = getSharedCompactCoordinator().dueHandoffs(mainCtx(sm));
		expect(handoffs.length).toBe(1);
		expect(handoffs[0]).toContain("binding user directive in full force");
		expect(handoffs[0]).toContain("### Active User Goals & Requests");
		expect(handoffs[0]).toContain("### Completed / Superseded Intent History");
	});

	test("preserves OptionNote boolean/optional values, skipped booldeck cards, unchosen notes, and orphan notes", () => {
		const notes: OptionNote[] = [
			{ name: "card1", question: "Keep cache?", option: "Skip", text: "Need benchmark first" },
			{
				name: "mode",
				question: "Which mode?",
				option: "Legacy",
				value: false,
				unchosen: true,
				text: "Too slow on large repos",
			},
			{ name: "mode", question: "Which mode?", option: "Fast", value: "fast", text: "Preferred default" },
			{
				name: "orphanCard",
				question: "Enable telemetry?",
				option: "Yes",
				value: true,
				unchosen: true,
				text: "Skip for now",
			},
		];
		const msg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "ask-notes",
			toolName: "ask",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			details: {
				answers: [
					{ name: "card1", question: "Keep cache?", answer: "" },
					{ name: "mode", question: "Which mode?", answer: "Fast" },
					{ name: "emptyNoNotes", question: "Optional?", answer: "" },
				],
				notes,
			},
			timestamp: Date.now(),
		};
		expect(extractAskAnswers(msg)).toEqual([
			{ question: "Keep cache?", answer: "(skipped) [note: Skip — Need benchmark first]" },
			{
				question: "Which mode?",
				answer: "Fast [note (unchosen: Legacy) — Too slow on large repos] [note: Fast — Preferred default]",
			},
			{ question: "Enable telemetry?", answer: "(skipped) [note (unchosen: Yes) — Skip for now]" },
		]);
	});

	test("accepts undefined attribution user messages and custom_message/role:custom user initiators without leaking expanded SKILL.md", async () => {
		const sm = SessionManager.inMemory(workDir);
		const uNoAttr = sm.appendMessage(userMsg("Imported prompt without attribution", { attribution: undefined }));
		sm.appendMessage(userMsg("Agent-attributed prompt", { attribution: "agent" }));
		const skillChip = sm.appendCustomMessageEntry(
			SKILL_PROMPT_MESSAGE_TYPE,
			"# Huge SKILL.md Body\nLONG_EXPANDED_SKILL_BODY_SHOULD_NOT_LEAK",
			true,
			{ name: "commit", path: "/skills/commit/SKILL.md", args: "--amend", __queueChipText: "/skill:commit --amend" },
			"user",
		);
		const skillPrompt = sm.appendCustomMessageEntry(
			SKILL_PROMPT_MESSAGE_TYPE,
			"LONG_EXPANDED_SKILL_BODY_2",
			true,
			{ name: "review", path: "/skills/review/SKILL.md", prompt: "/skill:review PR #68" },
			"user",
		);
		const collabMsg: CustomMessage = {
			role: "custom",
			customType: "collab-prompt",
			content: "Collab peer directive",
			display: true,
			attribution: "user",
			timestamp: Date.now(),
		};
		const collabId = sm.appendMessage(collabMsg);
		const btwId = sm.appendCustomMessageEntry(BTW_INJECT_MESSAGE_TYPE, "Quick side ruling", true, undefined, "user");
		sm.appendCustomMessageEntry(BTW_INJECT_MESSAGE_TYPE, "Excluded btw", true, undefined, "user", undefined, true);
		sm.appendCustomMessageEntry("custom-reminder", "Automated system notice", false, undefined, "agent");

		const view = readUserIntentView(sm.getBranch());
		expect(view.tail).toEqual([
			{ kind: "user", entryId: uNoAttr, text: "Imported prompt without attribution" },
			{ kind: "user", entryId: skillChip, text: "/skill:commit --amend" },
			{ kind: "user", entryId: skillPrompt, text: "/skill:review PR #68" },
			{ kind: "user", entryId: collabId, text: "Collab peer directive" },
			{ kind: "user", entryId: btwId, text: "Quick side ruling" },
		]);
		expect(JSON.stringify(view.tail)).not.toContain("LONG_EXPANDED_SKILL_BODY");

		const seenSearchToolOutputs: string[] = [];
		let step = 0;
		const outcome = await runUserIntentReconcile(mainCtx(sm), {
			minTurns: 1,
			ports: {
				resolveModels: () => [TEST_ROLE_MODEL],
				complete: (async (_model: Model, context: Context) => {
					step += 1;
					if (step === 1) {
						return assistantMsg("", [
							{ type: "toolCall", id: "sb", name: "search_branch", arguments: { query: "/skill:commit", role: "user" } },
						]);
					}
					for (const msg of context.messages) {
						if (msg.role === "toolResult" && msg.toolName === "search_branch") {
							seenSearchToolOutputs.push(JSON.stringify(msg.content));
						}
					}
					return assistantMsg("", [
						{
							type: "toolCall",
							id: "cm",
							name: "commit_user_intent",
							arguments: {
								groups: [
									{
										id: "g1",
										topic: "Skill",
										status: "active",
										summary: "Run skill commit",
										anchors: [{ entryId: skillChip, quote: "/skill:commit --amend" }],
									},
								],
								rulings: [],
								openQuestions: [],
							},
						},
					]);
				}) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});
		expect(outcome.kind).toBe("committed");
		expect(seenSearchToolOutputs[0]).toContain("/skill:commit --amend");
		expect(seenSearchToolOutputs[0]).not.toContain("LONG_EXPANDED_SKILL_BODY");
	});

	test("extractHumanText preserves unclosed host tags and markdown code spans while stripping outside paired and self-closing host tags", () => {
		expect(extractHumanText("Keep everything after <system-prompt> unclosed tag and <irc> too")).toBe(
			"Keep everything after <system-prompt> unclosed tag and <irc> too",
		);
		expect(
			extractHumanText(
				[
					"<system-reminder>",
					"```",
					"unclosed fence inside reminder",
					"</system-reminder>",
					"```xml",
					"<system-reminder>keep inside fence</system-reminder>",
					"```",
					"Use `<irc>inline</irc>` and `<system-meta />` outside <system-tag /> here.",
				].join("\n"),
			),
		).toBe(
			[
				"```xml",
				"<system-reminder>keep inside fence</system-reminder>",
				"```",
				"Use `<irc>inline</irc>` and `<system-meta />` outside  here.",
			].join("\n"),
		);
	});

	test("honors reset_boundary, providerReplayThroughEntryId, and snapshotBeforeEntryId across compactions", () => {
		const sm = SessionManager.inMemory(workDir);
		const oldU1 = sm.appendMessage(userMsg("Old goal before clear"));
		sm.appendMessage(assistantMsg("Old assistant before clear"));
		sm.appendCustomEntry(USER_INTENT_ENTRY, {
			version: 1,
			coveredThroughEntryId: oldU1,
			groups: [{ id: "g-old", topic: "Old", status: "active", summary: "Old goal", anchors: [{ entryId: oldU1, quote: "Old goal" }] }],
			rulings: [],
			openQuestions: [],
		});
		const oldKept = sm.appendMessage(userMsg("Old kept"));
		sm.appendCompaction("old compact", undefined, oldKept, 1000);
		sm.appendResetBoundary();

		expect(compactionCutoffEntryId(sm.getBranch())).toBeUndefined();
		expect(readUserIntentView(sm.getBranch())).toEqual({ snapshot: null, tail: [], latestHumanEntryId: null });
		expect(getSharedCompactCoordinator().dueHandoffs(mainCtx(sm))).toEqual([]);

		const harness = createHostHarness(sm);
		attachUserIntent(harness.api);
		expect(getSharedCompactCoordinator().dueHandoffs(mainCtx(sm))).toEqual([]);

		const postResetU1 = sm.appendMessage(userMsg("Post-clear goal 1"));
		const postResetU2 = sm.appendMessage(userMsg("Post-clear goal 2"));
		const preCompactSnap: UserIntentSnapshot = {
			version: 1,
			coveredThroughEntryId: postResetU2,
			groups: [
				{
					id: "g-new",
					topic: "New",
					status: "active",
					summary: "Post-clear goal",
					anchors: [{ entryId: postResetU1, quote: "Post-clear goal 1" }],
				},
			],
			rulings: [],
			openQuestions: [],
		};
		sm.appendCustomEntry(USER_INTENT_ENTRY, preCompactSnap);
		const compId = sm.appendCompaction("remote replay compact", undefined, "", 2000, {
			providerReplayThroughEntryId: postResetU1,
		});
		expect(compactionCutoffEntryId(sm.getBranch())).toBe(postResetU2);

		const u3 = sm.appendMessage(userMsg("Post-compact turn 3"));
		sm.appendCustomEntry(USER_INTENT_ENTRY, {
			version: 1,
			coveredThroughEntryId: u3,
			groups: [
				{
					id: "g-bg",
					topic: "Background",
					status: "active",
					summary: "Background post-compact summary",
					anchors: [{ entryId: u3, quote: "Post-compact turn 3" }],
				},
			],
			rulings: [],
			openQuestions: [],
		});

		const cutOnlyView = readUserIntentView(sm.getBranch(), { untilEntryId: postResetU2 });
		expect(cutOnlyView.snapshot).toBeNull();
		expect(cutOnlyView.tail).toEqual([{ kind: "user", entryId: postResetU1, text: "Post-clear goal 1" }]);

		const handoffView = readUserIntentView(sm.getBranch(), {
			untilEntryId: postResetU2,
			snapshotBeforeEntryId: compId,
		});
		expect(handoffView.snapshot).toEqual(preCompactSnap);
		expect(handoffView.tail).toEqual([]);

		const handoffs = getSharedCompactCoordinator().dueHandoffs(mainCtx(sm));
		expect(handoffs.length).toBe(1);
		expect(handoffs[0]).toContain("Post-clear goal");
		expect(handoffs[0]).not.toContain("Background post-compact summary");
		expect(handoffs[0]).not.toContain("Old goal");

		const delta = buildReconcileDelta(sm.getBranch(), null);
		expect(delta.turns.every((item) => item.turn.entryId !== oldU1 && item.turn.entryId !== oldKept)).toBe(true);
		expect(delta.turns[0]?.precedingAssistant).toBeNull();
	});

	test("buildReconcileDelta scans followingAssistant backwards, falls back to ask toolCall summary, and biases precedingAssistant truncation to 35/65", async () => {
		const sm = SessionManager.inMemory(workDir);
		const headMarker = "H".repeat(1200);
		const midMarker = "M".repeat(1000);
		const tailQuestion = `TAIL_OPTIONS_${"T".repeat(1547)}`;
		sm.appendMessage(assistantMsg(`${headMarker}${midMarker}${tailQuestion}`));
		const u1 = sm.appendMessage(userMsg("A"));
		sm.appendMessage(assistantMsg("Step 1: let me read files"));
		sm.appendMessage(toolResultMsg("read", "TOOL_BODY_IGNORED"));
		sm.appendMessage(assistantMsg("Final answer: applied A and waiting on B."));
		const u2 = sm.appendMessage(userMsg("Proceed with question"));
		sm.appendMessage(
			assistantMsg("", [{ type: "toolCall", id: "ask-tc", name: "ask", arguments: { title: "Pick target", name: "target" } }]),
		);
		const a1 = sm.appendMessage(askToolResult("Pick target", "shared"));

		const delta = buildReconcileDelta(sm.getBranch(), null);
		expect(delta.turns[0]?.turn.entryId).toBe(u1);
		expect(delta.turns[0]?.precedingAssistant).toContain(tailQuestion);
		expect(delta.turns[0]?.precedingAssistant?.startsWith(`${"H".repeat(840)}…[`)).toBe(true);
		expect(delta.turns[0]?.precedingAssistant?.endsWith(tailQuestion)).toBe(true);
		expect(delta.turns[0]?.precedingAssistant).not.toContain("M");
		expect(delta.turns[0]?.precedingAssistant?.length).toBeLessThanOrEqual(2450);
		expect(delta.turns[0]?.followingAssistant).toBe("Final answer: applied A and waiting on B.");
		expect(delta.turns[1]?.turn.entryId).toBe(u2);
		expect(delta.turns[2]?.turn.entryId).toBe(a1);
		expect(delta.turns[2]?.precedingAssistant).toContain("[toolCall: ask(");
		expect(delta.turns[2]?.precedingAssistant).toContain("Pick target");

		let capturedSystemPrompt = "";
		await runUserIntentReconcile(mainCtx(sm), {
			minTurns: 1,
			ports: {
				resolveModels: () => [TEST_ROLE_MODEL],
				complete: (async (_model: Model, context: Context) => {
					capturedSystemPrompt = context.systemPrompt?.join("\n") ?? "";
					return assistantMsg("", [
						{
							type: "toolCall",
							id: "c1",
							name: "commit_user_intent",
							arguments: { groups: [], rulings: [], openQuestions: [] },
						},
					]);
				}) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});
		expect(capturedSystemPrompt).toContain('kind: "ask"');
		expect(capturedSystemPrompt).toContain("previousSnapshot.openQuestions");
	});

	test("preempts stale background reconcile on force, races matching in-flight against signal/timeout, re-runs pendingBackground, and invalidatesPrepared", async () => {
		expect(USER_INTENT_REVISION).toBe(4);
		const sm = SessionManager.inMemory(workDir);
		const u1 = sm.appendMessage(userMsg("Turn 1"));
		const u2 = sm.appendMessage(userMsg("Turn 2"));
		const u3 = sm.appendMessage(userMsg("Turn 3"));

		const bgGate = Promise.withResolvers<void>();
		let callCount = 0;
		const seenTargets: string[] = [];
		const complete = async (_model: Model, context: Context, options: SimpleStreamOptions): Promise<AssistantMessage> => {
			callCount += 1;
			const myCall = callCount;
			const userText = typeof context.messages[0]?.content === "string" ? context.messages[0].content : "";
			const targetMatch = /"targetCoveredThroughEntryId":\s*"([^"]+)"/.exec(userText);
			if (targetMatch?.[1]) seenTargets.push(targetMatch[1]);
			if (myCall === 1) {
				await new Promise<void>((resolve) => {
					if (options.signal?.aborted) return resolve();
					options.signal?.addEventListener("abort", () => resolve(), { once: true });
					void bgGate.promise.then(resolve);
				});
				if (options.signal?.aborted) return { ...assistantMsg(""), stopReason: "aborted" } as AssistantMessage;
			}
			return assistantMsg("", [
				{
					type: "toolCall",
					id: `c-${myCall}`,
					name: "commit_user_intent",
					arguments: {
						groups: [
							{
								id: "g1",
								topic: "Preempted",
								status: "active",
								summary: `Reconciled call ${myCall}`,
								anchors: [{ entryId: u1, quote: "Turn 1" }],
							},
						],
						rulings: [],
						openQuestions: [],
					},
				},
			]);
		};

		const harness = createHostHarness(sm);
		const coordinator = attachUserIntent(harness.api, {
			minTurns: 1,
			compactTimeoutMs: 5000,
			ports: {
				resolveModels: () => [TEST_ROLE_MODEL],
				complete: complete as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});
		const ctx = mainCtx(sm);

		const bgPromise = coordinator.scheduleReconcile(harness.api, ctx);
		const u4 = sm.appendMessage(userMsg("Turn 4 arrived after bg started"));
		const prep: CompactionPreparation = {
			firstKeptEntryId: u4,
			messagesToSummarize: [] as AgentMessage[],
			turnPrefixMessages: [] as AgentMessage[],
			recentMessages: [] as AgentMessage[],
			fileOps: { read: new Set(), edited: new Set(), written: new Set() } as FileOperations,
			tokensBefore: 1000,
			isSplitTurn: false,
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		};
		await harness.emit("session_before_compact", { preparation: prep, branchEntries: sm.getBranch() }, ctx);
		bgGate.resolve();
		const bgOutcome = await bgPromise;
		expect(bgOutcome.kind === "stale" || bgOutcome.kind === "skipped").toBe(true);
		expect(seenTargets).toEqual([u3, u4]);
		const afterPreemptSnap = readUserIntentView(sm.getBranch()).snapshot;
		expect(afterPreemptSnap?.coveredThroughEntryId).toBe(u4);
		expect(getSharedCompactCoordinator().getLastPrepared(sm)).toBeUndefined();

		const u5 = sm.appendMessage(userMsg("Turn 5"));
		const stuckGate = Promise.withResolvers<void>();
		const followUpTargets: string[] = [];
		coordinator.configure({
			minTurns: 1,
			ports: {
				resolveModels: () => [TEST_ROLE_MODEL],
				complete: (async (_model: Model, context: Context) => {
					const userText = typeof context.messages[0]?.content === "string" ? context.messages[0].content : "";
					const targetMatch = /"targetCoveredThroughEntryId":\s*"([^"]+)"/.exec(userText);
					if (targetMatch?.[1]) followUpTargets.push(targetMatch[1]);
					if (followUpTargets.length === 1) await stuckGate.promise;
					return assistantMsg("", [
						{
							type: "toolCall",
							id: "c-stuck",
							name: "commit_user_intent",
							arguments: { groups: [], rulings: [], openQuestions: [] },
						},
					]);
				}) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});

		const inFlightBg = coordinator.scheduleReconcile(harness.api, ctx);
		const raceController = new AbortController();
		const racePromise = coordinator.scheduleReconcile(harness.api, ctx, {
			force: true,
			timeoutMs: 25,
			signal: raceController.signal,
		});
		const raceOutcome = await racePromise;
		expect(raceOutcome).toEqual({ kind: "skipped", reason: "aborted" });

		const u6 = sm.appendMessage(userMsg("Turn 6 queued for pendingBackground"));
		const coalesced = coordinator.scheduleReconcile(harness.api, ctx);
		expect(coalesced).toBe(inFlightBg);
		stuckGate.resolve();
		await inFlightBg;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(followUpTargets).toEqual([u5, u6]);
		expect(readUserIntentView(sm.getBranch()).snapshot?.coveredThroughEntryId).toBe(u6);

		const u7 = sm.appendMessage(userMsg("Turn 7 matching inFlight"));
		const matchGate = Promise.withResolvers<void>();
		coordinator.configure({
			minTurns: 1,
			compactTimeoutMs: 5000,
			ports: {
				resolveModels: () => [TEST_ROLE_MODEL],
				complete: (async () => {
					await matchGate.promise;
					return assistantMsg("", [
						{
							type: "toolCall",
							id: "c-match",
							name: "commit_user_intent",
							arguments: { groups: [], rulings: [], openQuestions: [] },
						},
					]);
				}) as unknown as typeof import("@oh-my-pi/pi-agent-core").instrumentedCompleteSimple,
			},
		});
		const prepMatch: CompactionPreparation = {
			firstKeptEntryId: u7,
			messagesToSummarize: [] as AgentMessage[],
			turnPrefixMessages: [] as AgentMessage[],
			recentMessages: [] as AgentMessage[],
			fileOps: { read: new Set(), edited: new Set(), written: new Set() } as FileOperations,
			tokensBefore: 1000,
			isSplitTurn: false,
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		};
		const matchingBg = coordinator.scheduleReconcile(harness.api, ctx);
		const abortCtrl = new AbortController();
		const abortedRace = coordinator.scheduleReconcile(harness.api, ctx, {
			force: true,
			timeoutMs: 5000,
			signal: abortCtrl.signal,
		});
		abortCtrl.abort();
		expect(await abortedRace).toEqual({ kind: "skipped", reason: "aborted" });

		const compactJoin = harness.emit("session_before_compact", { preparation: prepMatch, branchEntries: sm.getBranch() }, ctx);
		matchGate.resolve();
		await Promise.all([matchingBg, compactJoin]);
		expect(readUserIntentView(sm.getBranch()).snapshot?.coveredThroughEntryId).toBe(u7);
		expect(getSharedCompactCoordinator().getLastPrepared(sm)).toBeUndefined();
		expect(u2).toBeTruthy();
	});
});

function u2Check(): boolean {
	const sm = SessionManager.inMemory(workDir);
	const u1 = sm.appendMessage(userMsg("Before remote compact"));
	const comp = sm.appendCompaction("remote summary", undefined, "", 1000);
	sm.appendMessage(userMsg("After remote compact"));
	expect(compactionCutoffEntryId(sm.getBranch())).toBe(comp);
	const view = readUserIntentView(sm.getBranch(), { untilEntryId: compactionCutoffEntryId(sm.getBranch()) });
	return view.tail.length === 1 && view.tail[0]?.entryId === u1;
}
