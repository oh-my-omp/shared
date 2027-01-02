import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentEvent, AgentMessage, CompactionPreparation, FileOperations } from "@oh-my-pi/pi-agent-core";
import type {
	AgentSession,
	AgentStartEvent,
	AutoCompactionEndEvent,
	AutoCompactionStartEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	CompactionEntry,
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionCompactEvent,
	SessionCompactingEvent,
	SessionCompactingResult,
	SessionEntry,
} from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	COMPACT_HANDOFF_REVISION,
	COMPACT_REGISTRY_SYMBOL,
	COMPACTION_PROMPT,
	type CompactExtensionAPI,
	computeSafePostCompactInsertIndex,
	deferDuringCompaction,
	defineStatefulHarnessHandoff,
	defineStatelessNoiseGuard,
	enterCompactionBarrier,
	getSharedCompactCoordinator,
	isCompacting,
	normalizeFilePath,
	prunePreparationFileOpsInPlace,
	registerCompactHandoff,
	releaseCompactionBarrier,
	SharedCompactCoordinator,
} from "../src/compact-handoff.ts";
import { createDeltaStream } from "../src/context-delta.ts";
import { getSharedRequestHead, REQUEST_HEAD_REVISION, REQUEST_HEAD_SOURCE } from "../src/request-head.ts";

const REVISION_SHA256: Readonly<Record<number, string>> = {
	2: "77037984eead661df466ec7524524e33e54efc0fbdd74e830b42ac5c15663c3b",
	3: "cd9a05aa7001b813d80f3f22ae949621d3bc3dbd1b1d47835c3a7a22996cc14a",
	4: "fbc440d0a3a87500e363e278954a0d9300df025bc17bca6378662e273d0ff60c",
	5: "94bdfc2662004d57e3be33260914171d0b6d382c2e751bf25c77e39dd9f45394",
	6: "54b864d9d72dc65be416d39633b077cecd54f5b6ecf476bde0f620bbaeda9b2a",
	7: "293c2477bc8bd87c38c338adb3dce62f1a24bcaa31cb78aeb6c32645b8bd66df",
	8: "c8ccd6e1befc752408d3e96eb9fc0f9b99079d865333d55817934bca4fdd1ae9",
	9: "fa00c7037f34230091917bd3bb4ed25477c96199efb22db0968c47d67cfc6d6f",
	10: "8cfb3d4b741cf4e48101e151c8de6a29364cd7a527ec84bd0efefbcd582fe0a2",
	11: "224b82a1551b7a5d12cbe12eb9005f744896ccf5ff4f0b2403714fe810dd0ceb",
	12: "21b55ecf780e9ef61643f6d95c8fd8716f1dd13d6a1d5e7bdc7d00a7db384412",
	13: "d013e62f2e0fc48e01f17eae6ef6fd4769c4850f5212cf46f56d5e0b3b08367b",
};

type CompactHandoffModule = typeof import("../src/compact-handoff.ts");
type AnyHandler = (event: unknown, ctx: ExtensionContext) => unknown;

const _assertRealExtensionApiAssignable: (pi: ExtensionAPI) => CompactExtensionAPI = (pi) => pi;
void _assertRealExtensionApiAssignable;

function createMockHostRunner() {
	const handlers = new Map<string, AnyHandler[]>();
	const emit = () => {};
	const warnings: string[] = [];
	const sentMessages: { message: unknown; options: unknown }[] = [];

	const add = (name: string, fn: AnyHandler) => {
		const list = handlers.get(name) ?? [];
		list.push(fn);
		handlers.set(name, list);
	};

	const createPluginApi = (): CompactExtensionAPI =>
		({
			events: { emit },
			logger: { warn: (msg: string) => warnings.push(msg) },
			sendMessage(message: unknown, options: unknown) {
				sentMessages.push({ message, options });
			},
			on(event: string, handler: AnyHandler) {
				add(event, handler);
			},
		}) as unknown as CompactExtensionAPI;

	return {
		createPluginApi,
		warnings,
		sentMessages,
		count(event: string): number {
			return handlers.get(event)?.length ?? 0;
		},
		async reload(ctx: ExtensionContext) {
			const previous = [...(handlers.get("session_shutdown") ?? [])];
			for (const h of previous) await h({ type: "session_shutdown", reason: "reload" }, ctx);
			handlers.clear();
		},
		async emitSessionStart(ctx: ExtensionContext) {
			for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
		},
		async emitSessionShutdown(ctx: ExtensionContext, reason: "quit" | "reload" = "quit") {
			for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown", reason }, ctx);
		},
		async emitAutoStart(event: AutoCompactionStartEvent, ctx: ExtensionContext) {
			for (const h of handlers.get("auto_compaction_start") ?? []) await h(event, ctx);
		},
		async emitBeforeCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
			for (const h of handlers.get("session_before_compact") ?? []) await h(event, ctx);
		},
		async emitCompacting(event: SessionCompactingEvent, ctx: ExtensionContext): Promise<SessionCompactingResult | undefined> {
			let result: SessionCompactingResult | undefined;
			for (const h of handlers.get("session.compacting") ?? []) {
				const r = (await h(event, ctx)) as SessionCompactingResult | undefined;
				if (r) result = r;
			}
			return result;
		},
		async emitCompact(event: SessionCompactEvent, ctx: ExtensionContext) {
			for (const h of handlers.get("session_compact") ?? []) await h(event, ctx);
		},
		async emitAutoEnd(event: AutoCompactionEndEvent, ctx: ExtensionContext) {
			for (const h of handlers.get("auto_compaction_end") ?? []) await h(event, ctx);
		},
		async emitAgentStart(event: AgentStartEvent, ctx: ExtensionContext) {
			for (const h of handlers.get("agent_start") ?? []) await h(event, ctx);
		},
		async emitBeforeAgentStart(event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<BeforeAgentStartEventResult[]> {
			const out: BeforeAgentStartEventResult[] = [];
			for (const h of handlers.get("before_agent_start") ?? []) {
				const r = (await h(event, ctx)) as BeforeAgentStartEventResult | undefined;
				if (r) out.push(r);
			}
			return out;
		},
	};
}

function makeFileOps(read: string[], edited: string[] = [], written: string[] = []): FileOperations {
	return { read: new Set(read), edited: new Set(edited), written: new Set(written) };
}

function makePreparation(
	fileOps: FileOperations,
	messagesToSummarize: AgentMessage[] = [],
	previousSummary?: string,
): CompactionPreparation {
	return {
		firstKeptEntryId: "kept_1",
		messagesToSummarize,
		turnPrefixMessages: [],
		recentMessages: [],
		isSplitTurn: false,
		tokensBefore: 450000,
		previousSummary,
		fileOps,
		settings: { enabled: true, keepRecentTokens: 20000, reserveTokens: 16384 },
	} as unknown as CompactionPreparation;
}

function makeContext(entries: SessionEntry[], cwd = "/repo"): ExtensionContext {
	const leaf = entries[entries.length - 1];
	const byId = new Map(entries.map((e) => [e.id, e]));
	const sessionManager = {
		getEntries: () => [...entries],
		getBranch: () => [...entries],
		getSessionFile: () => undefined,
		getLeafId: () => (leaf ? leaf.id : null),
		getEntry: (id: string) => byId.get(id),
	};
	return { cwd, sessionManager, model: undefined } as unknown as ExtensionContext;
}

beforeEach(() => {
	getSharedCompactCoordinator().resetForTest();
});

describe("compact-handoff", () => {
	test("multi-copy Symbol.for coordination unifies ?copy=1 and ?copy=2 into 1 handler and 1 prune pass", async () => {
		const copy1 = (await import(`../src/compact-handoff.ts?copy=1` as string)) as CompactHandoffModule;
		const copy2 = (await import(`../src/compact-handoff.ts?copy=2` as string)) as CompactHandoffModule;

		expect(copy1).not.toBe(copy2);
		expect(copy1.COMPACT_REGISTRY_SYMBOL).toBe(COMPACT_REGISTRY_SYMBOL);
		expect(copy1.getSharedCompactCoordinator()).toBe(copy2.getSharedCompactCoordinator());

		const runner = createMockHostRunner();
		const pi1 = runner.createPluginApi();
		const pi2 = runner.createPluginApi();

		copy1.registerCompactHandoff(
			pi1,
			copy1.defineStatefulHarnessHandoff<{ count: number }>({
				pluginId: "omp-todo-ng",
				captureState: () => ({ count: 4 }),
				renderCompactPromptClaim: (s) => `Todo tree (${s.count} open items)`,
				renderPostCompactInjection: () => ({ source: "omp-todo-ng/planning", delivery: "plugin-managed" }),
			}),
		);
		copy2.registerCompactContribution(
			pi2,
			copy2.defineStatefulHarnessHandoff<{ ptys: number }>({
				pluginId: "omp-actual-terminal",
				captureState: () => ({ ptys: 2 }),
				renderCompactPromptClaim: (s) => `PTY sessions (${s.ptys} live)`,
				renderPostCompactInjection: (s) => ({
					source: "omp-actual-terminal/sessions",
					delivery: "delta-stream",
					content: `ptys=${s.ptys}`,
				}),
			}),
		);
		// Idempotent overwrite by pluginId
		copy2.registerCompactHandoff(
			pi2,
			copy2.defineStatefulHarnessHandoff<{ ptys: number }>({
				pluginId: "omp-actual-terminal",
				captureState: () => ({ ptys: 3 }),
				renderCompactPromptClaim: (s) => `PTY sessions (${s.ptys} live)`,
				renderPostCompactInjection: (s) => ({
					source: "omp-actual-terminal/sessions",
					delivery: "delta-stream",
					content: `ptys=${s.ptys}`,
				}),
			}),
		);

		expect(runner.count("session_before_compact")).toBe(2);
		expect(runner.count("session.compacting")).toBe(1);
		expect(() =>
			getSharedCompactCoordinator().registerStrict(
				defineStatelessNoiseGuard({ pluginId: "omp-actual-terminal", renderNoiseGuardDirective: () => "dup" }),
			),
		).toThrow("Duplicate CompactContribution");

		const prep = makePreparation(makeFileOps(["/tmp/noise.log", "src/index.ts?q=.foo"]));
		const ctx = makeContext([]);
		await runner.emitBeforeCompact(
			{ type: "session_before_compact", preparation: prep, branchEntries: [], signal: new AbortController().signal },
			ctx,
		);
		await runner.emitBeforeCompact(
			{ type: "session_before_compact", preparation: prep, branchEntries: [], signal: new AbortController().signal },
			ctx,
		);
		expect(getSharedCompactCoordinator().getFileOpsPruneCount(ctx.sessionManager)).toBe(1);

		const res = await runner.emitCompacting({ type: "session.compacting", sessionId: "s1", messages: [] }, ctx);
		const joined = res?.context?.join("\n") ?? "";
		expect(joined).toContain("[omp-todo-ng] Todo tree (4 open items)");
		expect(joined).toContain("[omp-actual-terminal] PTY sessions (3 live)");
	});

	test("extensions bound again by a reload on the same event bus attach their handlers again", async () => {
		const runner = createMockHostRunner();
		const bind = () => {
			for (const pluginId of ["reload-a", "reload-b"]) {
				registerCompactHandoff(
					runner.createPluginApi(),
					defineStatelessNoiseGuard({ pluginId, renderNoiseGuardDirective: () => `Ignore ${pluginId}.` }),
				);
			}
		};
		bind();
		const attached = ["session_before_compact", "session.compacting", "before_agent_start", "session_shutdown"].map(runner.count);
		await runner.reload(makeContext([]));
		expect(runner.count("session.compacting")).toBe(0);
		bind();
		expect(["session_before_compact", "session.compacting", "before_agent_start", "session_shutdown"].map(runner.count)).toEqual(attached);
		expect(runner.count("session.compacting")).toBe(1);
	});

	test("Plane 1 barrier suppresses mid-compaction callbacks and drains on session_compact, auto_compaction_end, and AbortSignal", async () => {
		const runner = createMockHostRunner();
		registerCompactHandoff(
			runner.createPluginApi(),
			defineStatelessNoiseGuard({ pluginId: "tool-policy-nag", renderNoiseGuardDirective: () => "Ignore lint nags." }),
		);
		const ctx = makeContext([]);
		const sm = ctx.sessionManager;
		const log: string[] = [];

		expect(isCompacting(sm)).toBe(false);
		expect(deferDuringCompaction(sm, "idle", () => log.push("idle-immediate"))).toBe(false);
		expect(log).toEqual(["idle-immediate"]);

		await runner.emitAutoStart({ type: "auto_compaction_start", reason: "threshold", action: "remote" }, ctx);
		expect(isCompacting(sm)).toBe(true);
		expect(deferDuringCompaction(sm, "overtime", () => log.push("overtime-stale"))).toBe(true);
		expect(deferDuringCompaction(sm, "overtime", () => log.push("overtime-latest"))).toBe(true);
		expect(deferDuringCompaction(sm, "pty", () => log.push("pty-wake"))).toBe(true);
		expect(log).toEqual(["idle-immediate"]);

		const cmp: CompactionEntry = {
			type: "compaction",
			id: "cmp_1",
			parentId: null,
			timestamp: "2026-11-22T00:00:00.000Z",
			summary: "s",
			firstKeptEntryId: "k1",
			tokensBefore: 400000,
		};
		await runner.emitCompact({ type: "session_compact", compactionEntry: cmp, fromExtension: false }, ctx);
		expect(isCompacting(sm)).toBe(false);
		expect(log).toEqual(["idle-immediate", "overtime-latest", "pty-wake"]);

		// Drain on aborted auto_compaction_end
		await runner.emitAutoStart({ type: "auto_compaction_start", reason: "overflow", action: "remote" }, ctx);
		expect(deferDuringCompaction(sm, "retry", () => log.push("auto-end-drain"))).toBe(true);
		await runner.emitAutoEnd({ type: "auto_compaction_end", action: "remote", result: undefined, aborted: true, willRetry: false }, ctx);
		expect(isCompacting(sm)).toBe(false);
		expect(log[log.length - 1]).toBe("auto-end-drain");

		// Drain on AbortSignal abort
		const ac = new AbortController();
		enterCompactionBarrier(sm, ac.signal);
		expect(isCompacting(sm)).toBe(true);
		expect(deferDuringCompaction(sm, "sig", () => log.push("signal-abort-drain"))).toBe(true);
		ac.abort();
		expect(isCompacting(sm)).toBe(false);
		expect(log[log.length - 1]).toBe("signal-abort-drain");
		expect(releaseCompactionBarrier(sm)).toBe(0);

		const failedManual = new AbortController();
		await runner.emitBeforeCompact(
			{
				type: "session_before_compact",
				preparation: makePreparation(makeFileOps([])),
				branchEntries: [],
				signal: failedManual.signal,
			},
			ctx,
		);
		expect(isCompacting(sm)).toBe(true);
		expect(deferDuringCompaction(sm, "after-failed-manual", () => log.push("agent-start-drain"))).toBe(true);
		await runner.emitAgentStart({ type: "agent_start" }, ctx);
		expect(isCompacting(sm)).toBe(false);
		expect(log[log.length - 1]).toBe("agent-start-drain");

		await runner.emitAutoStart({ type: "auto_compaction_start", reason: "threshold", action: "remote" }, ctx);
		await runner.emitAgentStart({ type: "agent_start" }, ctx);
		expect(isCompacting(sm)).toBe(true);
		await runner.emitAutoEnd({ type: "auto_compaction_end", action: "remote", result: undefined, aborted: false, willRetry: false }, ctx);
		expect(isCompacting(sm)).toBe(false);
	});

	test("a newer revision at the registry key adopts the store and serves handlers attached by an older copy", async () => {
		const runner = createMockHostRunner();
		registerCompactHandoff(
			runner.createPluginApi(),
			defineStatelessNoiseGuard({ pluginId: "older-plugin", renderNoiseGuardDirective: () => "Ignore nags." }),
		);
		const current = getSharedCompactCoordinator();
		current.store.contributions.set("legacy-stateful-null", {
			kind: "stateful-handoff",
			pluginId: "legacy-stateful-null",
			evaluate: () => null,
		});

		class OlderCoordinator extends SharedCompactCoordinator {
			override readonly revision = COMPACT_HANDOFF_REVISION - 1;
		}
		Reflect.set(globalThis, COMPACT_REGISTRY_SYMBOL, new OlderCoordinator(current.store));
		const adopted = getSharedCompactCoordinator();
		expect(adopted).not.toBeInstanceOf(OlderCoordinator);
		expect(adopted.revision).toBe(COMPACT_HANDOFF_REVISION);
		expect(adopted.store).toBe(current.store);
		expect(adopted.listPluginIds()).toEqual(["older-plugin", "legacy-stateful-null"]);
		const adoptedSnap = await runner.emitCompacting({ type: "session.compacting", sessionId: "s-legacy", messages: [] }, makeContext([]));
		expect(adoptedSnap?.context?.some((line) => line.includes("[legacy-stateful-null]"))).toBe(false);

		class NewerCoordinator extends SharedCompactCoordinator {
			override readonly revision = COMPACT_HANDOFF_REVISION + 1;
			override handleCompacting(): SessionCompactingResult {
				return { context: ["served-by-newer"] };
			}
		}
		Reflect.set(globalThis, COMPACT_REGISTRY_SYMBOL, new NewerCoordinator(adopted.store));
		expect(getSharedCompactCoordinator()).toBeInstanceOf(NewerCoordinator);

		const res = await runner.emitCompacting({ type: "session.compacting", sessionId: "s", messages: [] }, makeContext([]));
		expect(res?.context).toEqual(["served-by-newer"]);
		expect(runner.count("session.compacting")).toBe(1);

		const legacyWithoutRevision = { register() {}, attachToHost() {}, isCompacting: () => false, deferDuringCompaction: () => false };
		Reflect.set(globalThis, COMPACT_REGISTRY_SYMBOL, legacyWithoutRevision);
		const replaced = getSharedCompactCoordinator();
		expect(replaced.revision).toBe(COMPACT_HANDOFF_REVISION);
		expect(Reflect.get(globalThis, COMPACT_REGISTRY_SYMBOL)).toBe(replaced);
	});

	test("COMPACT_HANDOFF_REVISION is the newest revision and names the current file content", async () => {
		const text = await Bun.file(new URL("../src/compact-handoff.ts", import.meta.url)).text();
		const sha = new Bun.CryptoHasher("sha256").update(text).digest("hex");
		expect(Math.max(...Object.keys(REVISION_SHA256).map(Number))).toBe(COMPACT_HANDOFF_REVISION);
		expect(REVISION_SHA256[COMPACT_HANDOFF_REVISION]).toBe(sha);
	});

	test("session_before_compact drops the aborted/error turns the live context never replays, keeping recentEntryIds aligned", async () => {
		const runner = createMockHostRunner();
		registerCompactHandoff(
			runner.createPluginApi(),
			defineStatelessNoiseGuard({ pluginId: "dead-turns", renderNoiseGuardDirective: () => "Ignore nags." }),
		);
		const turn = (role: string, fields: Record<string, unknown>) => ({ role, timestamp: 0, ...fields }) as unknown as AgentMessage;
		const call = (id: string) => ({ type: "toolCall", id, name: "grep", arguments: {} });
		const u1 = turn("user", { content: "u1" });
		const a1 = turn("assistant", { content: [call("c1")], stopReason: "toolUse" });
		const r1 = turn("toolResult", { toolCallId: "c1", content: [] });
		const a2 = turn("assistant", { content: [{ type: "thinking", thinking: "t" }, call("c2")], stopReason: "aborted" });
		const r2 = turn("toolResult", { toolCallId: "c2", content: [{ type: "text", text: "Tool execution was aborted" }] });
		const ttsr = turn("custom", { customType: "ttsr-injection", content: "<system-interrupt/>" });
		const a3 = turn("assistant", { content: [{ type: "text", text: "a3" }], stopReason: "stop" });
		const u2 = turn("user", { content: "u2" });
		const a4 = turn("assistant", { content: [], stopReason: "error" });
		const a5 = turn("assistant", { content: [{ type: "text", text: "a5" }], stopReason: "stop" });
		const aA = turn("assistant", { content: [call("c3")], stopReason: "aborted" });
		const r3 = turn("toolResult", { toolCallId: "c3", content: [] });
		const u3 = turn("user", { content: "u3" });
		const a6 = turn("assistant", { content: [{ type: "thinking", thinking: "partial" }], stopReason: "aborted" });
		const interrupted = turn("custom", { customType: "interrupted-thinking", content: "continuity" });
		const a7 = turn("assistant", { content: [{ type: "text", text: "a7" }], stopReason: "stop" });

		const prep = makePreparation(makeFileOps([]), [u1, a1, r1, a2, r2, ttsr, a3]);
		prep.turnPrefixMessages = [u2, a4, a5];
		prep.recentMessages = [aA, r3, u3, a6, interrupted, a7];
		prep.recentEntryIds = ["e-aA", "e-r3", "e-u3", "e-a6", "e-interrupted", "e-a7"];
		prep.isSplitTurn = true;
		await runner.emitBeforeCompact(
			{ type: "session_before_compact", preparation: prep, branchEntries: [], signal: new AbortController().signal },
			makeContext([]),
		);

		expect(prep.messagesToSummarize).toEqual([u1, a1, r1, ttsr, a3]);
		expect(prep.turnPrefixMessages).toEqual([u2, a5]);
		expect(prep.recentMessages).toEqual([u3, a6, interrupted, a7]);
		expect(prep.recentEntryIds).toEqual(["e-u3", "e-a6", "e-interrupted", "e-a7"]);
		expect(prep.firstKeptEntryId).toBe("kept_1");
	});

	test("session_before_compact leaves a preparation without aborted/error turns untouched", async () => {
		const runner = createMockHostRunner();
		registerCompactHandoff(
			runner.createPluginApi(),
			defineStatelessNoiseGuard({ pluginId: "clean-turns", renderNoiseGuardDirective: () => "Ignore nags." }),
		);
		const summarized = [
			{ role: "user", content: "u", timestamp: 1 },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "grep", arguments: {} }], stopReason: "toolUse", timestamp: 2 },
			{ role: "toolResult", toolCallId: "c1", content: [], timestamp: 3 },
		] as unknown as AgentMessage[];
		const recent = [
			{ role: "user", content: "next", timestamp: 4 },
			{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 5 },
		] as unknown as AgentMessage[];
		const prep = makePreparation(makeFileOps([]), [...summarized]);
		prep.recentMessages = [...recent];
		prep.recentEntryIds = ["e-next", "e-ok"];
		await runner.emitBeforeCompact(
			{ type: "session_before_compact", preparation: prep, branchEntries: [], signal: new AbortController().signal },
			makeContext([]),
		);

		expect(prep.messagesToSummarize).toEqual(summarized);
		expect(prep.turnPrefixMessages).toEqual([]);
		expect(prep.recentMessages).toEqual(recent);
		expect(prep.recentEntryIds).toEqual(["e-next", "e-ok"]);
		expect(prep.firstKeptEntryId).toBe("kept_1");
	});

	test("prunePreparationFileOpsInPlace strips ?q=/:jq:, filters external noise, and rescues top-20 recency-ranked repo files", () => {
		expect(normalizeFilePath("src/a.ts?q=.x").path).toBe("src/a.ts");
		expect(normalizeFilePath("src/a.ts:jq:.x").path).toBe("src/a.ts");
		expect(normalizeFilePath("src/a.ts:10-20").path).toBe("src/a.ts");
		expect(normalizeFilePath("/tmp/foo.txt").path).toBeNull();
		expect(normalizeFilePath("/Users/u/.claude/skills/x/SKILL.md").path).toBeNull();
		expect(normalizeFilePath("/Users/u/.local/state/ghc/a/record.json?q={shows}").path).toBeNull();
		expect(normalizeFilePath("/Users/u/.omp/agent/config.yml").path).toBeNull();

		const reads: string[] = [
			".gitignore",
			".github/workflows/ci.yml",
			"/tmp/scratch.log",
			"/Users/u/.claude/rules/r.md",
			"/Users/u/.local/state/ghc/org/repo/1/record.json?q={shows}",
			"/Users/u/.omp/agent/sessions/s.jsonl:jq:.type",
		];
		for (let i = 1; i <= 25; i++) reads.push(`/repo/src/mod-${String(i).padStart(2, "0")}.ts?q=.meta`);
		const fileOps = makeFileOps(reads, ["/repo/src/hot-edit.ts"], ["/repo/tests/new-test.ts"]);
		const messages: AgentMessage[] = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/repo/src/mod-25.ts" } },
					{ type: "toolCall", id: "t2", name: "read", arguments: { path: "/repo/src/mod-24.ts" } },
				],
				timestamp: 1,
			} as unknown as AgentMessage,
		];

		const report = prunePreparationFileOpsInPlace(fileOps, messages, "/repo", 20);
		expect(report.strippedQueryCount).toBeGreaterThan(20);
		expect(report.filteredNoiseCount).toBe(4);
		expect(report.selectedCount).toBe(20);
		expect(report.repoSourcePathsSelected.length).toBe(20);
		expect(report.selectedPaths[0]).toBe("tests/new-test.ts");
		expect(report.selectedPaths[1]).toBe("src/hot-edit.ts");
		// Most recently read repo files appear immediately after modified files
		expect(report.selectedPaths[2]).toBe("src/mod-24.ts");
		expect(report.selectedPaths[3]).toBe("src/mod-25.ts");
		expect(fileOps.read.has("src/mod-25.ts")).toBe(true);
		expect(fileOps.edited.has("src/hot-edit.ts")).toBe(true);
		expect(fileOps.written.has("tests/new-test.ts")).toBe(true);
	});

	test("computeSafePostCompactInsertIndex preserves soft compaction idx+1 and anthropicCompaction fold boundary index 4", () => {
		const softMultiSummary = [
			{ role: "compactionSummary", summary: "old", timestamp: 1 },
			{ role: "user", content: "a", timestamp: 2 },
			{ role: "compactionSummary", summary: "new", timestamp: 3 },
			{ role: "user", content: "b", timestamp: 4 },
		] as unknown as AgentMessage[];
		expect(computeSafePostCompactInsertIndex(softMultiSummary)).toBe(3);

		const anthropicFold = [
			{
				role: "compactionSummary",
				summary: "s",
				timestamp: 1,
				providerPayload: { type: "anthropicCompaction", provider: "anthropic", content: "s", signature: "sig" },
			},
			{ role: "assistant", content: [], timestamp: 2 },
			{ role: "toolResult", toolCallId: "t1", content: [], timestamp: 3 },
			{ role: "toolResult", toolCallId: "t2", content: [], timestamp: 4 },
			{ role: "user", content: "next", timestamp: 5 },
		] as unknown as AgentMessage[];
		expect(computeSafePostCompactInsertIndex(anthropicFold)).toBe(4);
		expect(computeSafePostCompactInsertIndex([{ role: "user", content: "only", timestamp: 1 }])).toBe(0);
	});

	test("one prompt for initial and update windows, one-line context items, both delivery modes, and hook error isolation", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ ok: true }>({
				pluginId: "delta-plugin",
				captureState: () => ({ ok: true }),
				renderCompactPromptClaim: () => "Delta state owned by delta-plugin",
				renderPostCompactInjection: () => ({
					source: "delta-plugin/state",
					delivery: "delta-stream",
					content: "delta-body",
				}),
			}),
		);
		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ ok: true }>({
				pluginId: "managed-plugin",
				captureState: () => ({ ok: true }),
				renderCompactPromptClaim: () => "Managed state owned by managed-plugin\nacross two lines",
				renderPostCompactInjection: () => ({
					source: "managed-plugin/state",
					delivery: "plugin-managed",
				}),
			}),
		);
		registerCompactHandoff(
			pi,
			defineStatelessNoiseGuard({
				pluginId: "tool-policy-nag",
				renderNoiseGuardDirective: () => "Ignore automated lint nags.",
			}),
		);

		const keptUser: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-11-22T00:00:00.000Z",
			message: { role: "user", content: "continue", timestamp: 1 },
		};
		const cmpEntry: CompactionEntry = {
			type: "compaction",
			id: "cmp_3modes",
			parentId: "u1",
			timestamp: "2026-11-22T00:01:00.000Z",
			summary: "summary",
			firstKeptEntryId: "u1",
			tokensBefore: 400000,
		};
		const ctx = makeContext([keptUser, cmpEntry]);

		const compactingRes = await runner.emitCompacting({ type: "session.compacting", sessionId: "s3", messages: [] }, ctx);
		expect(compactingRes?.prompt).toBe(COMPACTION_PROMPT);
		const items = compactingRes?.context ?? [];
		for (const item of items) {
			expect(item).not.toContain("\n");
			expect(item.startsWith("harness-provided [") || item.startsWith("noise-guard [")).toBe(true);
		}
		expect(items).toContain("harness-provided [delta-plugin] Delta state owned by delta-plugin");
		expect(items).toContain("harness-provided [managed-plugin] Managed state owned by managed-plugin across two lines");
		expect(items).toContain("noise-guard [tool-policy-nag] Ignore automated lint nags.");
		expect(items.filter((item) => item.startsWith("harness-provided [omp-core]")).length).toBe(4);
		const compactingText = [compactingRes?.prompt ?? "", ...items].join("\n");
		expect(compactingText).not.toMatch(/\bbg_/);
		expect(compactingText).toContain("live runtime handles (background job IDs, OS PIDs,");
		expect(compactingText).toContain("or list ephemeral job IDs, PIDs, or running/idle statuses from the prefix as active");

		await runner.emitCompact({ type: "session_compact", compactionEntry: cmpEntry, fromExtension: false }, ctx);
		const startRes = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "go", systemPrompt: [] },
			ctx,
		);
		expect(startRes.length).toBe(1);
		const msgContent = typeof startRes[0]?.message === "object" ? String(startRes[0].message.content) : "";
		expect(msgContent).toContain('<system-reminder source="delta-plugin/state">');
		expect(msgContent).toContain("delta-body");
		expect(msgContent).not.toContain("managed-plugin/state");

		registerCompactHandoff(
			pi,
			defineStatelessNoiseGuard({
				pluginId: "throwing-guard",
				renderNoiseGuardDirective: () => {
					throw new Error("boom");
				},
			}),
		);
		const freshCtx = makeContext([]);
		const safeRes = await runner.emitCompacting({ type: "session.compacting", sessionId: "err", messages: [] }, freshCtx);
		expect(safeRes).toBeUndefined();
		expect(runner.warnings.some((w) => w.includes("session.compacting"))).toBe(true);
	});

	test("inactiveClaim emits single-line empty-state harness-provided exclusion when captureState returns null and stays silent when omitted", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ live: number }>({
				pluginId: "claimed-empty-plugin",
				inactiveClaim: "Zero live sessions at compaction;\ndo NOT carry forward prefix handles.",
				captureState: () => null,
				renderCompactPromptClaim: (s) => `Live sessions (${s.live})`,
				renderPostCompactInjection: (s) => ({
					source: "claimed-empty-plugin/state",
					delivery: "delta-stream",
					content: `live=${s.live}`,
				}),
			}),
		);
		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ rules: number }>({
				pluginId: "silent-empty-plugin",
				captureState: () => null,
				renderCompactPromptClaim: (s) => `Rules (${s.rules})`,
				renderPostCompactInjection: () => ({
					source: "silent-empty-plugin/state",
					delivery: "plugin-managed",
				}),
			}),
		);
		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ rules: number }>({
				pluginId: "blank-empty-plugin",
				inactiveClaim: "   \n  ",
				captureState: () => null,
				renderCompactPromptClaim: (s) => `Blank (${s.rules})`,
				renderPostCompactInjection: () => ({
					source: "blank-empty-plugin/state",
					delivery: "plugin-managed",
				}),
			}),
		);

		const ctx = makeContext([]);
		const res = await runner.emitCompacting({ type: "session.compacting", sessionId: "s-empty", messages: [] }, ctx);
		const prepared = getSharedCompactCoordinator().getLastPrepared(ctx.sessionManager);
		expect(prepared?.activeHandoffs).toEqual([]);
		expect(prepared?.inactiveStatefulPluginIds).toEqual(["claimed-empty-plugin", "silent-empty-plugin", "blank-empty-plugin"]);
		const items = res?.context ?? [];
		expect(items).toContain(
			"harness-provided [claimed-empty-plugin] Zero live sessions at compaction; do NOT carry forward prefix handles.",
		);
		expect(items.some((line) => line.includes("[silent-empty-plugin]"))).toBe(false);
		expect(items.some((line) => line.includes("[blank-empty-plugin]"))).toBe(false);
	});

	test("delta-stream post-compact injection evaluates live plugin state at before_agent_start rather than caching pre-compact state", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();
		let liveStatus: string | null = "running";

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ status: string }>({
				pluginId: "live-pty-plugin",
				inactiveClaim: "No PTY sessions.",
				captureState: () => (liveStatus === null ? null : { status: liveStatus }),
				renderCompactPromptClaim: (s) => `PTY state=${s.status}`,
				renderPostCompactInjection: (s) => ({
					source: "live-pty-plugin/sessions",
					delivery: "delta-stream",
					content: `pty=${s.status}`,
				}),
			}),
		);

		const u1: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-11-27T00:00:00.000Z",
			message: { role: "user", content: "work", timestamp: 1 },
		};
		const cmp1: CompactionEntry = {
			type: "compaction",
			id: "cmp_live_1",
			parentId: "u1",
			timestamp: "2026-11-27T00:01:00.000Z",
			summary: "summary-1",
			firstKeptEntryId: "u1",
			tokensBefore: 300000,
		};
		const entries: SessionEntry[] = [u1, cmp1];
		const ctx: ExtensionContext = {
			cwd: "/repo",
			sessionManager: {
				getEntries: () => [...entries],
				getBranch: () => [...entries],
				getSessionFile: () => undefined,
				getLeafId: () => entries.at(-1)?.id ?? null,
				getEntry: (id: string) => entries.find((e) => e.id === id),
			},
			model: undefined,
		} as unknown as ExtensionContext;

		await runner.emitBeforeCompact(
			{
				type: "session_before_compact",
				preparation: makePreparation(makeFileOps([])),
				branchEntries: [u1],
				signal: new AbortController().signal,
			},
			ctx,
		);
		const compactRes = await runner.emitCompacting({ type: "session.compacting", sessionId: "s-live", messages: [] }, ctx);
		expect(compactRes?.context).toContain("harness-provided [live-pty-plugin] PTY state=running");

		liveStatus = "exited(0)";
		await runner.emitCompact({ type: "session_compact", compactionEntry: cmp1, fromExtension: false }, ctx);
		const firstStart = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "next", systemPrompt: [] },
			ctx,
		);
		expect(firstStart.length).toBe(1);
		const firstContent = typeof firstStart[0]?.message === "object" ? String(firstStart[0].message.content) : "";
		expect(firstContent).toContain("pty=exited(0)");
		expect(firstContent).not.toContain("pty=running");

		const afterInterruption = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "again", systemPrompt: [] },
			ctx,
		);
		expect(afterInterruption).toEqual(firstStart);

		const carried: SessionEntry = {
			type: "custom_message",
			id: "handoff_1",
			parentId: "cmp_live_1",
			timestamp: "2026-11-27T00:01:30.000Z",
			customType: "omomp.shared.compact-handoff",
			content: firstContent,
			display: false,
		};
		const onceDelivered = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "dup", systemPrompt: [] },
			makeContext([u1, cmp1, carried]),
		);
		expect(onceDelivered).toEqual([]);

		liveStatus = "running";
		const cmp2: CompactionEntry = {
			type: "compaction",
			id: "cmp_live_2",
			parentId: "u1",
			timestamp: "2026-11-27T00:02:00.000Z",
			summary: "summary-2",
			firstKeptEntryId: "u1",
			tokensBefore: 300000,
		};
		await runner.emitBeforeCompact(
			{
				type: "session_before_compact",
				preparation: makePreparation(makeFileOps([])),
				branchEntries: [u1],
				signal: new AbortController().signal,
			},
			ctx,
		);
		liveStatus = null;
		await runner.emitCompact({ type: "session_compact", compactionEntry: cmp2, fromExtension: false }, ctx);
		const clearedBeforeStart = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "cleared", systemPrompt: [] },
			ctx,
		);
		expect(clearedBeforeStart).toEqual([]);

		liveStatus = "ready-direct";
		const cmp3: CompactionEntry = {
			type: "compaction",
			id: "cmp_live_3",
			parentId: "u1",
			timestamp: "2026-11-27T00:03:00.000Z",
			summary: "summary-3",
			firstKeptEntryId: "u1",
			tokensBefore: 300000,
		};
		await runner.emitCompact({ type: "session_compact", compactionEntry: cmp3, fromExtension: false }, ctx);
		const directCompactStart = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "direct", systemPrompt: [] },
			ctx,
		);
		expect(directCompactStart.length).toBe(1);
		const directContent = typeof directCompactStart[0]?.message === "object" ? String(directCompactStart[0].message.content) : "";
		expect(directContent).toContain("pty=ready-direct");
	});

	test("renderCompactGuidance emits multiline guidance blocks alongside single-line claims and invalidatePrepared refreshes snapshot without re-pruning fileOps", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();
		let phase = "before-reconcile";

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ label: string }>({
				pluginId: "guided-plugin",
				captureState: () => ({ label: phase }),
				renderCompactPromptClaim: (s) => `Guided claim (${s.label})`,
				renderCompactGuidance: (s) => `<guided-ref>\nline-1: ${s.label}\nline-2: keep active work\n</guided-ref>`,
				renderPostCompactInjection: (s) => ({
					source: "guided-plugin/state",
					delivery: "delta-stream",
					content: s.label,
				}),
			}),
		);

		const prep = makePreparation(makeFileOps(["src/alpha.ts?q=.x"]));
		const ctx = makeContext([]);
		await runner.emitBeforeCompact(
			{ type: "session_before_compact", preparation: prep, branchEntries: [], signal: new AbortController().signal },
			ctx,
		);
		expect(getSharedCompactCoordinator().getFileOpsPruneCount(ctx.sessionManager)).toBe(1);

		phase = "after-reconcile";
		getSharedCompactCoordinator().invalidatePrepared(ctx.sessionManager);
		expect(getSharedCompactCoordinator().getLastPrepared(ctx.sessionManager)).toBeUndefined();

		const compactRes = await runner.emitCompacting({ type: "session.compacting", sessionId: "s-guide", messages: [] }, ctx);
		expect(getSharedCompactCoordinator().getFileOpsPruneCount(ctx.sessionManager)).toBe(1);
		expect(getSharedCompactCoordinator().getLastPrepared(ctx.sessionManager)?.fileOpsPruneReport.selectedPaths).toEqual(["src/alpha.ts"]);
		const items = compactRes?.context ?? [];
		expect(items).toContain("harness-provided [guided-plugin] Guided claim (after-reconcile)");
		expect(items).toContain("guidance [guided-plugin]\n<guided-ref>\nline-1: after-reconcile\nline-2: keep active work\n</guided-ref>");
	});

	test("multi-compaction superseding updates kept tail block and retracts when plugin evaluates to null or plugin-managed", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();
		let mode: "delta" | "null" | "managed" = "delta";
		let body = "intent-v1";

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ body: string; managed?: boolean }>({
				pluginId: "multi-plugin",
				captureState: () => {
					if (mode === "null") return null;
					return mode === "managed" ? { body, managed: true } : { body };
				},
				renderCompactPromptClaim: (s) => `Multi claim (${s.body})`,
				renderPostCompactInjection: (s) =>
					s.managed
						? { source: "multi-plugin/state", delivery: "plugin-managed" }
						: { source: "multi-plugin/state", delivery: "delta-stream", content: s.body },
			}),
		);

		const u1: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-11-28T00:00:00.000Z",
			message: { role: "user", content: "first", timestamp: 1 },
		};
		const cmp1: CompactionEntry = {
			type: "compaction",
			id: "cmp_m1",
			parentId: "u1",
			timestamp: "2026-11-28T00:01:00.000Z",
			summary: "s1",
			firstKeptEntryId: "u1",
			tokensBefore: 1000,
		};
		const firstDeliver = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "go", systemPrompt: [] },
			makeContext([u1, cmp1]),
		);
		expect(firstDeliver.length).toBe(1);
		const v1Content = typeof firstDeliver[0]?.message === "object" ? String(firstDeliver[0].message.content) : "";
		expect(v1Content).toContain("intent-v1");

		const keptV1: SessionEntry = {
			type: "custom_message",
			id: "h1",
			parentId: "cmp_m1",
			timestamp: "2026-11-28T00:01:30.000Z",
			customType: "omomp.shared.compact-handoff",
			content: v1Content,
			display: false,
			attribution: "agent",
		};
		const cmp2: CompactionEntry = {
			type: "compaction",
			id: "cmp_m2",
			parentId: "h1",
			timestamp: "2026-11-28T00:02:00.000Z",
			summary: "s2",
			firstKeptEntryId: "h1",
			tokensBefore: 1000,
		};

		const unchangedRes = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "same", systemPrompt: [] },
			makeContext([u1, cmp1, keptV1, cmp2]),
		);
		expect(unchangedRes).toEqual([]);

		body = "intent-v2";
		const supersededRes = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "updated", systemPrompt: [] },
			makeContext([u1, cmp1, keptV1, cmp2]),
		);
		expect(supersededRes.length).toBe(1);
		const v2Content = typeof supersededRes[0]?.message === "object" ? String(supersededRes[0].message.content) : "";
		expect(v2Content).toContain("This reminder supersedes every earlier reminder from multi-plugin/state; only this one applies.");
		expect(v2Content).toContain("intent-v2");

		const keptV2: SessionEntry = {
			type: "custom_message",
			id: "h2",
			parentId: "cmp_m2",
			timestamp: "2026-11-28T00:02:30.000Z",
			customType: "omomp.shared.compact-handoff",
			content: v2Content,
			display: false,
			attribution: "agent",
		};
		mode = "null";
		const retractedOnNull = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "null", systemPrompt: [] },
			makeContext([u1, cmp1, keptV1, cmp2, keptV2]),
		);
		expect(retractedOnNull.length).toBe(1);
		const retractText = typeof retractedOnNull[0]?.message === "object" ? String(retractedOnNull[0].message.content) : "";
		expect(retractText).toContain("The earlier reminders from multi-plugin/state no longer apply.");

		mode = "managed";
		const retractedOnManaged = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "managed", systemPrompt: [] },
			makeContext([u1, cmp1, keptV1, cmp2, keptV2]),
		);
		expect(retractedOnManaged.length).toBe(1);
		const managedRetractText = typeof retractedOnManaged[0]?.message === "object" ? String(retractedOnManaged[0].message.content) : "";
		expect(managedRetractText).toContain("The earlier reminders from multi-plugin/state no longer apply.");

		const persistedRetract: SessionEntry = {
			type: "custom_message",
			id: "h3",
			parentId: "h2",
			timestamp: "2026-11-28T00:03:00.000Z",
			customType: "omomp.shared.compact-handoff",
			content: retractText,
			display: false,
			attribution: "agent",
		};
		expect(
			await runner.emitBeforeAgentStart(
				{ type: "before_agent_start", reason: "prompt", prompt: "after-retract", systemPrompt: [] },
				makeContext([u1, cmp1, keptV1, cmp2, keptV2, persistedRetract]),
			),
		).toEqual([]);
	});

	test("branchCompacted returns false after reset_boundary and true after a later compaction", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();
		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ ok: true }>({
				pluginId: "reset-plugin",
				captureState: () => ({ ok: true }),
				renderCompactPromptClaim: () => "Reset state",
				renderPostCompactInjection: () => ({
					source: "reset-plugin/state",
					delivery: "delta-stream",
					content: "active-after-compact",
				}),
			}),
		);

		const u1: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-11-29T00:00:00.000Z",
			message: { role: "user", content: "before clear", timestamp: 1 },
		};
		const cmp1: CompactionEntry = {
			type: "compaction",
			id: "cmp_r1",
			parentId: "u1",
			timestamp: "2026-11-29T00:01:00.000Z",
			summary: "s1",
			firstKeptEntryId: "u1",
			tokensBefore: 1000,
		};
		const reset: SessionEntry = {
			type: "custom_message",
			id: "rb1",
			parentId: "cmp_r1",
			timestamp: "2026-11-29T00:02:00.000Z",
			customType: "reset",
			content: "",
			display: false,
		} as unknown as SessionEntry;
		Object.assign(reset, { type: "reset_boundary" });
		const u2: SessionEntry = {
			type: "message",
			id: "u2",
			parentId: "rb1",
			timestamp: "2026-11-29T00:03:00.000Z",
			message: { role: "user", content: "after clear", timestamp: 2 },
		};
		expect(
			await runner.emitBeforeAgentStart(
				{ type: "before_agent_start", reason: "prompt", prompt: "go", systemPrompt: [] },
				makeContext([u1, cmp1, reset, u2]),
			),
		).toEqual([]);

		const cmp2: CompactionEntry = {
			type: "compaction",
			id: "cmp_r2",
			parentId: "u2",
			timestamp: "2026-11-29T00:04:00.000Z",
			summary: "s2",
			firstKeptEntryId: "u2",
			tokensBefore: 1000,
		};
		const afterSecondCompact = await runner.emitBeforeAgentStart(
			{ type: "before_agent_start", reason: "prompt", prompt: "go2", systemPrompt: [] },
			makeContext([u1, cmp1, reset, u2, cmp2]),
		);
		expect(afterSecondCompact.length).toBe(1);
	});

	test("attached AgentSession delivers before user prompt via beforeModelCall, handles agent.continue without before_agent_start, never wakes idle sessions, and detaches on shutdown", async () => {
		const runner = createMockHostRunner();
		const pi = runner.createPluginApi();
		let body = "session-intent-v1";

		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<{ body: string }>({
				pluginId: "session-plugin",
				captureState: () => ({ body }),
				renderCompactPromptClaim: (s) => `Session claim (${s.body})`,
				renderPostCompactInjection: (s) => ({
					source: "session-plugin/state",
					delivery: "delta-stream",
					content: s.body,
				}),
			}),
		);

		const u1: SessionEntry = {
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-11-30T00:00:00.000Z",
			message: { role: "user", content: "old", timestamp: 1 },
		};
		const cmp1: CompactionEntry = {
			type: "compaction",
			id: "cmp_s1",
			parentId: "u1",
			timestamp: "2026-11-30T00:01:00.000Z",
			summary: "summary-1",
			firstKeptEntryId: "u1",
			tokensBefore: 1000,
		};
		const entries: SessionEntry[] = [u1, cmp1];
		const ctx: ExtensionContext = {
			cwd: "/repo",
			sessionManager: {
				getEntries: () => [...entries],
				getBranch: () => [...entries],
				getSessionFile: () => undefined,
				getLeafId: () => entries.at(-1)?.id ?? null,
				getEntry: (id: string) => entries.find((e) => e.id === id),
			},
			model: undefined,
		} as unknown as ExtensionContext;

		const hooks = new Set<(signal: AbortSignal | undefined, context: { messages: AgentMessage[] }) => Promise<void> | void>();
		const externalEvents: AgentEvent[] = [];
		const stateMessages: AgentMessage[] = [
			{ role: "compactionSummary", summary: "summary-1", tokensBefore: 1000, timestamp: 1 } as unknown as AgentMessage,
			{ role: "user", content: "old", timestamp: 2 },
		];
		const mockSession = {
			sessionManager: ctx.sessionManager,
			agent: {
				state: { messages: stateMessages },
				addBeforeModelCallHook(hook: (signal: AbortSignal | undefined, context: { messages: AgentMessage[] }) => Promise<void> | void) {
					hooks.add(hook);
					return () => {
						hooks.delete(hook);
					};
				},
				emitExternalEvent(event: AgentEvent) {
					externalEvents.push(event);
					if (event.type === "message_end") stateMessages.push(event.message);
				},
			},
		} as unknown as AgentSession;

		AgentRegistry.resetGlobalForTests();
		AgentRegistry.global().register({
			id: "main-test",
			displayName: "main-test",
			kind: "main",
			status: "idle",
			session: mockSession,
		});

		try {
			await runner.emitSessionStart(ctx);
			await runner.emitBeforeCompact(
				{
					type: "session_before_compact",
					preparation: makePreparation(makeFileOps([])),
					branchEntries: [u1],
					signal: new AbortController().signal,
				},
				ctx,
			);
			await runner.emitAutoStart({ type: "auto_compaction_start", reason: "overflow", action: "remote" }, ctx);
			await runner.emitCompact({ type: "session_compact", compactionEntry: cmp1, fromExtension: false }, ctx);
			expect(runner.sentMessages).toEqual([]);
			expect(hooks.size).toBe(1);

			const beforeAgentStartRes = await runner.emitBeforeAgentStart(
				{ type: "before_agent_start", reason: "prompt", prompt: "new prompt", systemPrompt: [] },
				ctx,
			);
			expect(beforeAgentStartRes).toEqual([]);
			expect(hooks.size).toBe(1);

			const newUserPrompt: AgentMessage = { role: "user", content: "new prompt", timestamp: 3 };
			const currentContext = { messages: [...stateMessages, newUserPrompt] };
			for (const hook of hooks) await hook(undefined, currentContext);

			expect(currentContext.messages.length).toBe(4);
			expect(currentContext.messages[2]?.role).toBe("custom");
			expect(currentContext.messages[3]).toBe(newUserPrompt);
			expect(externalEvents.map((e) => e.type)).toEqual(["message_start", "message_end"]);
			expect(stateMessages.length).toBe(3);
			expect(String((stateMessages[2] as { content: string }).content)).toContain("session-intent-v1");

			for (const hook of hooks) await hook(undefined, currentContext);
			expect(currentContext.messages.length).toBe(4);
			expect(externalEvents.length).toBe(2);

			body = "session-intent-v2";
			const cmp2: CompactionEntry = {
				type: "compaction",
				id: "cmp_s2",
				parentId: "cmp_s1",
				timestamp: "2026-11-30T00:02:00.000Z",
				summary: "summary-2",
				firstKeptEntryId: "u1",
				tokensBefore: 1000,
			};
			entries.push(cmp2);
			const anthropicFold: AgentMessage[] = [
				{
					role: "compactionSummary",
					summary: "summary-2",
					tokensBefore: 1000,
					timestamp: 4,
					providerPayload: { type: "anthropicCompaction", provider: "anthropic", content: "summary-2", signature: "sig" },
				} as unknown as AgentMessage,
				{ role: "assistant", content: [], stopReason: "toolUse", timestamp: 5 } as unknown as AgentMessage,
				{ role: "toolResult", toolCallId: "t1", toolName: "read", content: [], isError: false, timestamp: 6 } as unknown as AgentMessage,
			];
			stateMessages.length = 0;
			stateMessages.push(...anthropicFold);

			await runner.emitCompact({ type: "session_compact", compactionEntry: cmp2, fromExtension: false }, ctx);
			expect(hooks.size).toBe(1);

			const continueContext = { messages: [...stateMessages] };
			for (const hook of hooks) await hook(undefined, continueContext);
			expect(continueContext.messages.length).toBe(4);
			expect(continueContext.messages[3]?.role).toBe("custom");
			expect(String((continueContext.messages[3] as { content: string }).content)).toContain("session-intent-v2");

			AgentRegistry.global().unregister("main-test");
			await runner.emitSessionShutdown(ctx);
			expect(hooks.size).toBe(0);

			const toolResultSessionMsgs: AgentMessage[] = [
				{ role: "compactionSummary", summary: "s", tokensBefore: 100, timestamp: 1 } as unknown as AgentMessage,
				{ role: "assistant", content: [], stopReason: "toolUse", timestamp: 2 } as unknown as AgentMessage,
			];
			const toolResultCtxEntries: SessionEntry[] = [u1, cmp1];
			const toolResultCtx = {
				cwd: "/repo",
				sessionManager: {
					getEntries: () => [...toolResultCtxEntries],
					getBranch: () => [...toolResultCtxEntries],
					getSessionFile: () => undefined,
					getLeafId: () => toolResultCtxEntries.at(-1)?.id ?? null,
					getEntry: (id: string) => toolResultCtxEntries.find((e) => e.id === id),
				},
				model: undefined,
			} as unknown as ExtensionContext;
			const toolResultSession = {
				sessionManager: toolResultCtx.sessionManager,
				agent: {
					state: { messages: toolResultSessionMsgs },
					addBeforeModelCallHook(hook: (signal: AbortSignal | undefined, context: { messages: AgentMessage[] }) => Promise<void> | void) {
						hooks.add(hook);
						return () => {
							hooks.delete(hook);
						};
					},
					emitExternalEvent(event: AgentEvent) {
						if (event.type === "message_end") toolResultSessionMsgs.push(event.message);
					},
				},
			} as unknown as AgentSession;
			AgentRegistry.global().register({
				id: "tool-result-test",
				displayName: "tool-result-test",
				kind: "main",
				status: "idle",
				session: toolResultSession,
			});
			await runner.emitSessionStart(toolResultCtx);
			const trailingToolResult: AgentMessage = {
				role: "toolResult",
				toolCallId: "tr1",
				toolName: "read",
				content: [],
				isError: false,
				timestamp: 3,
			} as unknown as AgentMessage;
			const promptAfterToolResult: AgentMessage = { role: "user", content: "after tool", timestamp: 4 };
			const toolLoopContext = { messages: [...toolResultSessionMsgs, trailingToolResult, promptAfterToolResult] };
			for (const hook of hooks) await hook(undefined, toolLoopContext);
			expect(toolLoopContext.messages.length).toBe(5);
			expect(toolLoopContext.messages[2]).toBe(trailingToolResult);
			expect(toolLoopContext.messages[3]?.role).toBe("custom");
			expect(toolLoopContext.messages[4]).toBe(promptAfterToolResult);
			await runner.emitSessionShutdown(toolResultCtx);
			expect(hooks.size).toBe(0);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	test("request-head dueAfterCompaction supersedes kept block using liveMessages without hasEffectiveBlock suppression", () => {
		expect(REQUEST_HEAD_REVISION).toBe(4);
		const head = getSharedRequestHead();
		const ctx = makeContext([]);
		head.store.sessions.set(ctx.sessionManager, {
			deltas: createDeltaStream(REQUEST_HEAD_SOURCE),
			offered: undefined,
			returned: undefined,
			later: undefined,
			intended: undefined,
			told: undefined,
			continuedDelta: { kind: "text", body: "head-v2" },
			dispatched: undefined,
			request: "recorded",
			detach: undefined,
		});
		const liveV1: AgentMessage[] = [
			{
				role: "custom",
				customType: REQUEST_HEAD_SOURCE,
				content: `<system-reminder source="${REQUEST_HEAD_SOURCE}">\nhead-v1\n</system-reminder>`,
				display: false,
				attribution: "agent",
				timestamp: 1,
			},
		];
		const updated = head.dueAfterCompaction(ctx, liveV1);
		expect(updated.length).toBe(1);
		expect(updated[0]).toContain("This reminder supersedes every earlier reminder");
		expect(updated[0]).toContain("head-v2");

		const liveV2: AgentMessage[] = [
			{
				role: "custom",
				customType: REQUEST_HEAD_SOURCE,
				content: updated[0] ?? "",
				display: false,
				attribution: "agent",
				timestamp: 2,
			},
		];
		expect(head.dueAfterCompaction(ctx, liveV2)).toEqual([]);
	});
});
