import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, type CompactionPreparation, type FileOperations, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, ToolCall, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { type ExtensionContext, type SessionEntry, z } from "@oh-my-pi/pi-coding-agent";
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
