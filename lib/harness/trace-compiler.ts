import { type AgentMessage, createAdditionalContextMessage, joinAdditionalContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, DeveloperMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { isRecord } from "@oh-my-pi/pi-utils";
import { canonicalToolOrder } from "../../src/active-tools.ts";
import { type CompactHostContext, defineStatefulHarnessHandoff, getSharedCompactCoordinator } from "../../src/compact-handoff.ts";
import { createDeltaStream, type Delta, type DeltaStream } from "../../src/context-delta.ts";
import type { PrefixPolicy } from "./prefix-oracle.ts";
import { type DriverStep, messageTexts, type Predicate, type RpcScenarioSpec, type ScenarioRule } from "./scenario.ts";
import { PROBE_SOURCE, type ProbePlan, probeHandoffSource, TRACE_PLAN_ENV, TRACE_TOOLS_COMMAND } from "./trace-probe.ts";
import type { ModelAction, ToolCallSpec, WireApi, WireRequestSnapshot } from "./wire-schema.ts";

export type Emit = { readonly kind: "silent" } | { readonly kind: "retract" } | { readonly kind: "body"; readonly body: string };

export type SourceDelta = { readonly source: string; readonly delta: Delta };

export type ProtocolAction =
	| { readonly kind: "prompt"; readonly text: string; readonly deltas: readonly SourceDelta[] }
	| { readonly kind: "tool_call"; readonly calls: readonly string[] }
	| { readonly kind: "tool_result_delta"; readonly call: string; readonly source: string; readonly delta: Delta }
	| { readonly kind: "abort" }
	| { readonly kind: "branch_switch"; readonly keepUnits: number }
	| { readonly kind: "local_compact" }
	| { readonly kind: "remote_compact"; readonly keepReminders: boolean }
	| { readonly kind: "set_active_tools"; readonly names: readonly string[] };

export type HandoffRegistration = { readonly pluginId: string; readonly source: string };

export type ExpectedEmit = { readonly step: number; readonly source: string; readonly emit: Emit };

export type ProtocolTrace = {
	readonly name: string;
	readonly handoffs: readonly HandoffRegistration[];
	readonly handoffBody: string;
	readonly actions: readonly ProtocolAction[];
	readonly expected: readonly ExpectedEmit[];
};

export type ItfCompileOutcome =
	| { readonly kind: "compiled"; readonly trace: ProtocolTrace }
	| { readonly kind: "skipped"; readonly reason: "misaligned-branch"; readonly state: number };

export type ReplayFinding =
	| { readonly kind: "prefix"; readonly step: number; readonly request: number; readonly part: "tools" | "messages"; readonly at: number }
	| {
			readonly kind: "agreement";
			readonly step: number;
			readonly request: number;
			readonly source: string;
			readonly wanted: string | null;
			readonly effective: string | null;
	  }
	| {
			readonly kind: "handoff-lost";
			readonly step: number;
			readonly request: number;
			readonly source: string;
			readonly effective: string | null;
	  }
	| { readonly kind: "conformance"; readonly step: number; readonly source: string; readonly expected: Emit; readonly actual: Emit };

export type ReplayReport = {
	readonly name: string;
	readonly requests: number;
	readonly emits: number;
	readonly findings: readonly ReplayFinding[];
};

export type WireExpectation = { readonly rule: number; readonly source: string; readonly effective: string | null };

export type ChannelBOptions = {
	readonly id: string;
	readonly api: WireApi;
	readonly probeEntry: string;
	readonly toolNames: Readonly<Record<string, string>>;
};

export type CompactionPlan =
	| { readonly kind: "none" }
	| { readonly kind: "local" | "provider-native"; readonly rule: number; readonly count: number };

export type BranchCut = { readonly rule: number; readonly dropped: string };

export type CompiledScenario = {
	readonly spec: RpcScenarioSpec;
	readonly env: Readonly<Record<string, string>>;
	readonly plan: ProbePlan;
	readonly expectations: readonly WireExpectation[];
	readonly compaction: CompactionPlan;
	readonly branchCuts: readonly BranchCut[];
};

export class ItfShapeError extends Error {
	override readonly name = "ItfShapeError";
}

export class TraceCompileError extends Error {
	override readonly name = "TraceCompileError";
}

export const TRACE_TOOL_REGISTRY: readonly { readonly name: string; readonly sourceInfo: { readonly source: string } }[] = [
	{ name: "read", sourceInfo: { source: "builtin" } },
	{ name: "todo", sourceInfo: { source: "extension" } },
	{ name: "term", sourceInfo: { source: "extension" } },
];

export const SUMMARIZER_SYSTEM = "Summarize user";

export const COMPACTION_TRIGGER = "compaction_trigger";

const MODEL = {
	toolCalls: ["t1", "t2"],
	handoffBody: "handoff",
	aborted: "aborted",
	summary: "summary",
	remoteSummary: "remote-summary",
	assistantText: "assistant-text",
	assistantTools: "assistant-tools",
	retract: "retract",
} as const;

const SILENT: Emit = { kind: "silent" };
const RETRACT: Emit = { kind: "retract" };
const NONE: Delta = { kind: "none" };
const REMINDER_BLOCK = /<system-reminder source="([^"]*)">\n([\s\S]*?)\n<\/system-reminder>/g;
const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const REPLAY_CWD = "/tmp/omomp-trace-replay";
const MAIN_AGENT: CompactHostContext["agent"] = { kind: "main", id: "Main", name: "main", depth: 0 };
const SUMMARY_REPLY = "<summary>trace replay summary</summary>";
const FAST_TOOL = "bash";
const SLOW_COMMAND = "sleep 30";

type Block = { readonly kind: "absent" } | { readonly kind: "retracted" } | { readonly kind: "text"; readonly body: string };

type AbstractMsg = { readonly source: string; readonly body: string };

type Unit = readonly AbstractMsg[];

type Carrier =
	| { readonly kind: "custom"; readonly customType: string; readonly content: string }
	| { readonly kind: "developer"; readonly message: DeveloperMessage };

type PathUnit = { readonly entryId: string; readonly carrier: Carrier | null };

type SentRequest = { readonly gen: number; readonly tools: readonly string[]; readonly messages: readonly string[] };

type Batch = { readonly index: number; readonly open: Set<string>; readonly results: string[]; readonly contexts: string[] };

function blockIn(text: string, source: string): Block {
	let inner: string | undefined;
	for (const match of text.matchAll(REMINDER_BLOCK)) if (match[1] === source) inner = match[2] ?? "";
	if (inner === undefined) return { kind: "absent" };
	if (inner === `The earlier reminders from ${source} no longer apply.`) return { kind: "retracted" };
	const supersede = `This reminder supersedes every earlier reminder from ${source}; only this one applies.\n\n`;
	return { kind: "text", body: inner.startsWith(supersede) ? inner.slice(supersede.length) : inner };
}

export function effectiveReminder(texts: readonly string[], source: string): string | null {
	let effective: Block = { kind: "absent" };
	for (const text of texts) {
		const block = blockIn(text, source);
		if (block.kind !== "absent") effective = block;
	}
	return effective.kind === "text" ? effective.body : null;
}

export function wireEffectiveReminder(snapshot: WireRequestSnapshot, source: string): string | null {
	return effectiveReminder(messageTexts(snapshot, "messages"), source);
}

function emitOf(text: string | undefined, source: string): Emit {
	const block: Block = text === undefined ? { kind: "absent" } : blockIn(text, source);
	switch (block.kind) {
		case "absent":
			return SILENT;
		case "retracted":
			return RETRACT;
		case "text":
			return { kind: "body", body: block.body };
	}
}

function sameEmit(left: Emit, right: Emit): boolean {
	return left.kind === right.kind && (left.kind !== "body" || (right.kind === "body" && left.body === right.body));
}

function carrierTexts(messages: readonly AgentMessage[]): string[] {
	const texts: string[] = [];
	for (const message of messages) {
		if (message.role !== "custom" && message.role !== "developer") continue;
		if (typeof message.content === "string") texts.push(message.content);
		else for (const block of message.content) if (block.type === "text") texts.push(block.text);
	}
	return texts;
}

function at(value: unknown, key: string): unknown {
	if (!isRecord(value) || !(key in value)) throw new ItfShapeError(`ITF value has no "${key}"`);
	return value[key];
}

function itfString(value: unknown): string {
	if (typeof value !== "string") throw new ItfShapeError(`expected an ITF string, got ${JSON.stringify(value)}`);
	return value;
}

function itfBool(value: unknown): boolean {
	if (typeof value !== "boolean") throw new ItfShapeError(`expected an ITF boolean, got ${JSON.stringify(value)}`);
	return value;
}

function itfList(value: unknown): readonly unknown[] {
	if (!Array.isArray(value)) throw new ItfShapeError(`expected an ITF list, got ${JSON.stringify(value)}`);
	return value;
}

function itfInt(value: unknown): number {
	return Number(itfString(at(value, "#bigint")));
}

function itfSet(value: unknown): readonly unknown[] {
	return itfList(at(value, "#set"));
}

function itfVariant(value: unknown): { readonly tag: string; readonly value: unknown } {
	return { tag: itfString(at(value, "tag")), value: at(value, "value") };
}

function picked(picks: unknown, name: string): unknown {
	const pick = itfVariant(at(picks, name));
	if (pick.tag !== "Some") throw new ItfShapeError(`nondet pick "${name}" is ${pick.tag}`);
	return pick.value;
}

function optionalBody(value: unknown): Delta {
	const option = itfVariant(value);
	if (option.tag === "Nil") return NONE;
	if (option.tag === "Some") return { kind: "text", body: itfString(option.value) };
	throw new ItfShapeError(`unknown Opt tag ${option.tag}`);
}

function deltaCall(lastCall: unknown, operation: "atPrompt" | "afterTools"): Emit {
	const box = itfVariant(lastCall);
	if (box.tag !== "omomp_extensions_deltaStream") throw new ItfShapeError(`expected a deltaStream call, got ${box.tag}`);
	const call = itfVariant(box.value);
	if (call.tag !== operation) throw new ItfShapeError(`expected ${operation}, got ${call.tag}`);
	const result = itfVariant(at(call.value, "result"));
	switch (result.tag) {
		case "Emit_Silent":
			return SILENT;
		case "Emit_Retract":
			return RETRACT;
		case "Emit_Body":
			return { kind: "body", body: itfString(result.value) };
		default:
			throw new ItfShapeError(`unknown Emit tag ${result.tag}`);
	}
}

function registration(lastCall: unknown): HandoffRegistration {
	const box = itfVariant(lastCall);
	const call = itfVariant(box.value);
	if (box.tag !== "omomp_extensions_compactRegistry" || call.tag !== "register") throw new ItfShapeError("expected a register call");
	return { pluginId: itfString(at(call.value, "p")), source: itfString(at(call.value, "src")) };
}

function historyOf(state: unknown): AbstractMsg[] {
	return itfList(at(state, "history")).map((message) => ({
		source: itfString(at(message, "source")),
		body: itfString(at(message, "body")),
	}));
}

function projection(messages: readonly AbstractMsg[]): string {
	const bySource = new Map<string, string[]>();
	for (const message of messages) bySource.set(message.source, [...(bySource.get(message.source) ?? []), message.body]);
	return JSON.stringify([...bySource.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

function emitted(source: string, emit: Emit): AbstractMsg | undefined {
	switch (emit.kind) {
		case "silent":
			return undefined;
		case "retract":
			return { source, body: MODEL.retract };
		case "body":
			return { source, body: emit.body };
	}
}

type TurnDraft = {
	readonly text: string;
	readonly deltas: SourceDelta[];
	readonly expected: { readonly source: string; readonly emit: Emit }[];
	readonly plugin: Unit[];
	readonly handoff: AbstractMsg[];
};

type BatchDraft = { readonly calls: AbstractMsg[]; readonly reminders: AbstractMsg[] };

function openTurn(turn: TurnDraft | undefined, state: number): TurnDraft {
	if (turn === undefined) throw new ItfShapeError(`state ${state} acts on a turn that has not started`);
	return turn;
}

export function compileItfTrace(name: string, document: unknown): ItfCompileOutcome {
	const states = itfList(at(document, "states"));
	const actions: ProtocolAction[] = [];
	const expected: ExpectedEmit[] = [];
	const handoffs: HandoffRegistration[] = [];
	let units: Unit[] = [];
	let turn: TurnDraft | undefined;
	let batch: BatchDraft = { calls: [], reminders: [] };
	for (const [index, state] of states.entries()) {
		if (index === 0) continue;
		const picks = at(state, "mbt::nondetPicks");
		const lastCall = at(state, "lastCall");
		const action = itfString(at(state, "mbt::actionTaken"));
		switch (action) {
			case "prompt":
				turn = { text: itfString(picked(picks, "t")), deltas: [], expected: [], plugin: [], handoff: [] };
				break;
			case "startTurn":
			case "registryAtStart":
				break;
			case "pluginAtPrompt": {
				const draft = openTurn(turn, index);
				const source = itfString(picked(picks, "s"));
				const emit = deltaCall(lastCall, "atPrompt");
				draft.deltas.push({ source, delta: optionalBody(picked(picks, "w")) });
				draft.expected.push({ source, emit });
				const message = emitted(source, emit);
				if (message !== undefined) draft.plugin.push([message]);
				break;
			}
			case "handoffAtPrompt": {
				const draft = openTurn(turn, index);
				const source = itfString(picked(picks, "h"));
				const emit = deltaCall(lastCall, "atPrompt");
				draft.expected.push({ source, emit });
				const message = emitted(source, emit);
				if (message !== undefined) draft.handoff.push(message);
				break;
			}
			case "sendPrompt": {
				const draft = openTurn(turn, index);
				const step = actions.length;
				actions.push({ kind: "prompt", text: draft.text, deltas: draft.deltas });
				for (const entry of draft.expected) expected.push({ step, ...entry });
				units.push([{ source: "", body: draft.text }], ...draft.plugin, ...(draft.handoff.length > 0 ? [draft.handoff] : []));
				turn = undefined;
				break;
			}
			case "respond": {
				const withTools = itfBool(picked(picks, "withTools"));
				actions.push({ kind: "tool_call", calls: withTools ? MODEL.toolCalls : [] });
				units.push([{ source: "", body: withTools ? MODEL.assistantTools : MODEL.assistantText }]);
				batch = { calls: [], reminders: [] };
				break;
			}
			case "toolResult": {
				const call = itfString(picked(picks, "call"));
				const source = itfString(picked(picks, "s"));
				const emit = deltaCall(lastCall, "afterTools");
				expected.push({ step: actions.length, source, emit });
				actions.push({ kind: "tool_result_delta", call, source, delta: optionalBody(picked(picks, "w")) });
				batch.calls.push({ source: "", body: call });
				const message = emitted(source, emit);
				if (message !== undefined) batch.reminders.push(message);
				break;
			}
			case "sendBatch":
				units.push(...batch.calls.map((call) => [call]), ...(batch.reminders.length > 0 ? [batch.reminders] : []));
				batch = { calls: [], reminders: [] };
				break;
			case "abort":
				actions.push({ kind: "abort" });
				batch = { calls: [], reminders: [] };
				units.push([{ source: "", body: MODEL.aborted }]);
				break;
			case "branchSwitch": {
				const kept = projection(historyOf(states[index - 1]).slice(0, itfInt(picked(picks, "k"))));
				const keepUnits = units.findIndex((_, cut) => projection(units.slice(0, cut).flat()) === kept);
				const whole = projection(units.flat()) === kept ? units.length : -1;
				const cut = keepUnits >= 0 ? keepUnits : whole;
				if (cut < 0) return { kind: "skipped", reason: "misaligned-branch", state: index };
				actions.push({ kind: "branch_switch", keepUnits: cut });
				units = units.slice(0, cut);
				break;
			}
			case "localCompact":
				actions.push({ kind: "local_compact" });
				units = [[{ source: "", body: MODEL.summary }]];
				break;
			case "remoteCompact": {
				const keep = itfBool(picked(picks, "keep"));
				actions.push({ kind: "remote_compact", keepReminders: keep });
				units = [
					[{ source: "", body: MODEL.remoteSummary }],
					...(keep ? units.filter((unit) => unit.every((message) => message.source !== "")) : []),
				];
				break;
			}
			case "setActiveTools":
				actions.push({ kind: "set_active_tools", names: itfSet(picked(picks, "names")).map(itfString).sort() });
				break;
			case "registerHandoff":
				handoffs.push(registration(lastCall));
				break;
			default:
				throw new ItfShapeError(`unknown Quint action ${action} at state ${index}`);
		}
		if (projection(units.flat()) !== projection(historyOf(state))) {
			throw new ItfShapeError(`state ${index} (${action}): the compiled history no longer matches the Quint history`);
		}
	}
	return { kind: "compiled", trace: { name, handoffs, handoffBody: MODEL.handoffBody, actions, expected } };
}

function emitKey(step: number, source: string): string {
	return `${step}\u0000${source}`;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((name) => right.includes(name));
}

function firstDifference(previous: readonly string[], next: readonly string[]): number {
	const index = previous.findIndex((item, at) => next[at] !== item);
	return index >= 0 ? index : previous.length > next.length ? next.length : -1;
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "harness",
		model: "trace-replay",
		usage: ZERO_USAGE,
		stopReason,
		timestamp,
	};
}

function developerMessage(text: string): DeveloperMessage {
	const message = createAdditionalContextMessage(text);
	if (message.role !== "developer") throw new Error("the host built a non-developer additional-context message");
	return message;
}

export function replayProtocol(trace: ProtocolTrace): ReplayReport {
	const session = SessionManager.inMemory(REPLAY_CWD);
	const ctx: CompactHostContext = { cwd: REPLAY_CWD, sessionManager: session, model: undefined, agent: MAIN_AGENT };
	const coordinator = getSharedCompactCoordinator();
	coordinator.resetForTest();
	for (const handoff of trace.handoffs) {
		coordinator.register(
			defineStatefulHarnessHandoff<string>({
				pluginId: handoff.pluginId,
				captureState: () => handoff.source,
				renderCompactPromptClaim: (source) => `${source} hands off its state`,
				renderPostCompactInjection: (source) => ({ source, delivery: "delta-stream", content: trace.handoffBody }),
			}),
		);
	}
	const streams = new Map<string, DeltaStream>();
	const streamOf = (source: string): DeltaStream => {
		const existing = streams.get(source);
		if (existing !== undefined) return existing;
		const created = createDeltaStream(source);
		streams.set(source, created);
		return created;
	};
	const findings: ReplayFinding[] = [];
	const actual = new Map<string, Emit>();
	const requests: SentRequest[] = [];
	const wanted = new Map<string, Delta>();
	let path: PathUnit[] = [];
	let gen = 0;
	let compactGen = -1;
	let clock = 1_700_000_000_000;
	let tools: readonly string[] = [];
	let compactedSincePrompt = false;
	let turnHandoffs: readonly string[] = [];
	let batches = 0;
	let batch: Batch = { index: -1, open: new Set(), results: [], contexts: [] };

	const tick = (): number => {
		clock += 1;
		return clock;
	};
	const appendCarrier = (carrier: Carrier): PathUnit => {
		switch (carrier.kind) {
			case "custom":
				return { entryId: session.appendCustomMessageEntry(carrier.customType, carrier.content, false, undefined, "agent"), carrier };
			case "developer":
				return { entryId: session.appendMessage(carrier.message), carrier };
		}
	};
	const send = (step: number): void => {
		const messages = buildSessionContext(session.getEntries(), session.getLeafId(), undefined, { model: undefined }).messages;
		const request: SentRequest = { gen, tools, messages: messages.map((message) => JSON.stringify(message)) };
		const number = requests.length;
		const previous = requests.at(-1);
		if (previous !== undefined && previous.gen === gen) {
			if (previous.tools.join("\n") !== request.tools.join("\n")) {
				findings.push({ kind: "prefix", step, request: number, part: "tools", at: firstDifference(previous.tools, request.tools) });
			} else {
				const at = firstDifference(previous.messages, request.messages);
				if (at >= 0) findings.push({ kind: "prefix", step, request: number, part: "messages", at });
			}
		}
		const texts = carrierTexts(messages);
		const wants = new Map(wanted);
		for (const source of turnHandoffs) wants.set(source, { kind: "text", body: trace.handoffBody });
		for (const [source, delta] of wants) {
			const effective = effectiveReminder(texts, source);
			const want = delta.kind === "text" ? delta.body : null;
			if (effective !== want) findings.push({ kind: "agreement", step, request: number, source, wanted: want, effective });
		}
		if (compactGen >= 0 && gen === compactGen) {
			for (const { source } of trace.handoffs) {
				const effective = effectiveReminder(texts, source);
				if (effective !== trace.handoffBody) findings.push({ kind: "handoff-lost", step, request: number, source, effective });
			}
		}
		requests.push(request);
	};
	const sendBatch = (step: number): void => {
		for (const call of batch.results) {
			const entryId = session.appendMessage({
				role: "toolResult",
				toolCallId: `${call}#${batch.index}`,
				toolName: "read",
				content: [{ type: "text", text: call }],
				isError: false,
				timestamp: tick(),
			});
			path.push({ entryId, carrier: null });
		}
		const joined = joinAdditionalContext(batch.contexts);
		if (joined !== undefined) path.push(appendCarrier({ kind: "developer", message: developerMessage(joined) }));
		batch = { index: batch.index, open: new Set(), results: [], contexts: [] };
		send(step);
	};
	const compact = (summary: string, keep: readonly PathUnit[]): void => {
		const entryId = session.appendCompaction(summary, undefined, "", 1);
		const compactionEntry = session.getEntries().find((entry) => entry.id === entryId);
		if (compactionEntry?.type !== "compaction") throw new Error("the session did not record the compaction entry");
		path = [{ entryId, carrier: null }, ...keep.flatMap((unit) => (unit.carrier === null ? [] : [appendCarrier(unit.carrier)]))];
		gen += 1;
		compactGen = gen;
		compactedSincePrompt = true;
		coordinator.handleSessionCompact({ type: "session_compact", compactionEntry, fromExtension: false }, ctx);
	};

	for (const [step, action] of trace.actions.entries()) {
		const batchComplete = batch.open.size === 0 && batch.results.length > 0;
		if (batchComplete && action.kind !== "abort" && action.kind !== "tool_result_delta") sendBatch(step);
		switch (action.kind) {
			case "prompt": {
				for (const stream of streams.values()) stream.turnStarted();
				const carriers: Carrier[] = [];
				for (const { source, delta } of action.deltas) {
					wanted.set(source, delta);
					const result = streamOf(source).atPrompt(ctx, delta);
					actual.set(emitKey(step, source), emitOf(result?.message.content, source));
					if (result !== undefined)
						carriers.push({ kind: "custom", customType: result.message.customType, content: result.message.content });
				}
				turnHandoffs = compactedSincePrompt ? trace.handoffs.map((handoff) => handoff.source) : [];
				const delivered = coordinator.handleBeforeAgentStart(ctx);
				for (const source of turnHandoffs) actual.set(emitKey(step, source), emitOf(delivered?.message.content, source));
				coordinator.handleAgentStart(ctx);
				compactedSincePrompt = false;
				path.push({
					entryId: session.appendMessage({ role: "user", content: [{ type: "text", text: action.text }], timestamp: tick() }),
					carrier: null,
				});
				for (const carrier of carriers) path.push(appendCarrier(carrier));
				if (delivered !== undefined) {
					path.push(appendCarrier({ kind: "custom", customType: delivered.message.customType, content: delivered.message.content }));
				}
				send(step);
				break;
			}
			case "tool_call": {
				batches += 1;
				batch = { index: batches, open: new Set(action.calls), results: [], contexts: [] };
				const content: AssistantMessage["content"] =
					action.calls.length === 0
						? [{ type: "text", text: MODEL.assistantText }]
						: action.calls.map((call) => ({ type: "toolCall", id: `${call}#${batches}`, name: "read", arguments: { path: call } }));
				const message = assistantMessage(content, action.calls.length === 0 ? "stop" : "toolUse", tick());
				path.push({ entryId: session.appendMessage(message), carrier: null });
				break;
			}
			case "tool_result_delta": {
				wanted.set(action.source, action.delta);
				const result = streamOf(action.source).afterTools(ctx, action.delta);
				actual.set(emitKey(step, action.source), emitOf(result?.additionalContext, action.source));
				batch.open.delete(action.call);
				batch.results.push(action.call);
				if (result !== undefined) batch.contexts.push(result.additionalContext);
				break;
			}
			case "abort": {
				batch = { index: batch.index, open: new Set(), results: [], contexts: [] };
				const marker = { ...assistantMessage([], "aborted", tick()), errorMessage: MODEL.aborted };
				path.push({ entryId: session.appendMessage(marker), carrier: null });
				break;
			}
			case "branch_switch": {
				path = path.slice(0, action.keepUnits);
				const last = path.at(-1);
				if (last === undefined) session.resetLeaf();
				else session.branch(last.entryId);
				gen += 1;
				break;
			}
			case "local_compact":
				compact(MODEL.summary, []);
				break;
			case "remote_compact":
				compact(MODEL.remoteSummary, action.keepReminders ? path : []);
				break;
			case "set_active_tools": {
				const next = canonicalToolOrder(TRACE_TOOL_REGISTRY, action.names);
				if (!sameSet(next, tools)) gen += 1;
				tools = next;
				break;
			}
		}
	}
	if (batch.open.size === 0 && batch.results.length > 0) sendBatch(trace.actions.length);
	for (const entry of trace.expected) {
		const seen = actual.get(emitKey(entry.step, entry.source)) ?? SILENT;
		if (!sameEmit(seen, entry.emit))
			findings.push({ kind: "conformance", step: entry.step, source: entry.source, expected: entry.emit, actual: seen });
	}
	return { name: trace.name, requests: requests.length, emits: actual.size, findings };
}

function promptMarker(index: number): string {
	return `trace prompt ${index}`;
}

function realDelta(delta: Delta): string | null {
	return delta.kind === "text" ? delta.body : null;
}

function compactionPlan(trace: ProtocolTrace, api: WireApi): CompactionPlan {
	const local = trace.actions.filter((action) => action.kind === "local_compact").length;
	const remote = trace.actions.filter((action) => action.kind === "remote_compact").length;
	if (local > 0 && remote > 0) {
		throw new TraceCompileError("channel B drives one compaction kind per trace: omp picks the /compact method from the model config");
	}
	if (remote > 0 && api !== "openai-responses" && api !== "anthropic-messages") {
		throw new TraceCompileError(
			`channel B drives remote_compact on openai-responses and anthropic-messages only: omp has no provider-native compaction for ${api}`,
		);
	}
	if (remote > 0) return { kind: "provider-native", rule: 0, count: remote };
	if (local > 0) return { kind: "local", rule: 0, count: local };
	return { kind: "none" };
}

function remoteCompactionResets(trace: ProtocolTrace): boolean {
	let active: readonly string[] | undefined;
	let resetPending = false;
	for (const action of trace.actions) {
		switch (action.kind) {
			case "prompt":
				resetPending = false;
				break;
			case "set_active_tools":
				if (active !== undefined && action.names.join("\u0000") !== active.join("\u0000")) resetPending = true;
				else if (active === undefined) resetPending = true;
				active = action.names;
				break;
			case "branch_switch":
				resetPending = true;
				break;
			case "remote_compact":
				if (resetPending) return true;
				break;
			case "local_compact":
			case "tool_call":
			case "tool_result_delta":
			case "abort":
				break;
		}
	}
	return false;
}

function compactionRules(compaction: CompactionPlan, api: WireApi, remoteReset: boolean): ScenarioRule[] {
	switch (compaction.kind) {
		case "none":
			return [];
		case "local":
			return [
				{
					when: { kind: "containsText", text: SUMMARIZER_SYSTEM, scope: "system" },
					action: { kind: "emit_text", text: SUMMARY_REPLY },
					prefixPolicy: "reset-expected",
				},
			];
		case "provider-native":
			if (api === "anthropic-messages") {
				return [
					{
						when: { kind: "isCompaction" },
						action: { kind: "emit_anthropic_compaction", content: "harness remote summary" },
						prefixPolicy: remoteReset ? "reset-expected" : "compaction-prefix",
					},
				];
			}
			return [
				{
					when: { kind: "containsText", text: COMPACTION_TRIGGER, scope: "last-message" },
					action: { kind: "emit_remote_compaction", replacementHistory: [] },
					prefixPolicy: "reset-expected",
				},
			];
	}
}

export function compileScenario(trace: ProtocolTrace, options: ChannelBOptions): CompiledScenario {
	const pluginSources = new Set(
		trace.actions.flatMap((action) =>
			action.kind === "prompt" ? action.deltas.map((entry) => entry.source) : action.kind === "tool_result_delta" ? [action.source] : [],
		),
	);
	if (pluginSources.size > 1)
		throw new TraceCompileError(`channel B drives one plugin source, the trace has ${[...pluginSources].join(", ")}`);
	const compaction = compactionPlan(trace, options.api);
	const prompts: Delta[] = [];
	const toolResults: { toolCallId: string; delta: Delta }[] = [];
	const toolSets: string[][] = [];
	const driverSteps: DriverStep[] = [];
	const branchCuts: BranchCut[] = [];
	const rules: ScenarioRule[] = compactionRules(compaction, options.api, remoteCompactionResets(trace));
	const replies = new Map<number, ModelAction>();
	let cutPending: string | undefined;
	const expectations: WireExpectation[] = [];
	const wanted = new Map<string, string | null>();
	let policy: PrefixPolicy = "strict-append";
	let active: readonly string[] | undefined;
	let handoffArmed = false;
	let handoffHeld = false;
	let batch = -1;
	let open = new Set<string>();
	let completed = new Set<string>();

	const request = (when: Predicate): number => {
		const rule = rules.length;
		rules.push({ when, action: { kind: "emit_text", text: "ok" }, prefixPolicy: policy, times: 1 });
		policy = "strict-append";
		for (const [source, effective] of wanted) expectations.push({ rule, source, effective });
		if (handoffHeld) {
			for (const handoff of trace.handoffs) {
				expectations.push({ rule, source: probeHandoffSource(handoff.pluginId), effective: trace.handoffBody });
			}
		}
		return rule;
	};
	const realTool = (name: string): string => {
		const real = Object.hasOwn(options.toolNames, name) ? options.toolNames[name] : undefined;
		if (real === undefined) throw new TraceCompileError(`no real tool for ${name}`);
		return real;
	};

	for (const [step, action] of trace.actions.entries()) {
		switch (action.kind) {
			case "prompt": {
				const [only, ...rest] = action.deltas;
				if (only === undefined || rest.length > 0) throw new TraceCompileError(`prompt at step ${step} must declare exactly one delta`);
				prompts.push(only.delta);
				wanted.set(PROBE_SOURCE, realDelta(only.delta));
				const text = `${promptMarker(prompts.length)}: ${action.text}`;
				const abortAt = trace.actions.findIndex((next, index) => index > step && (next.kind === "prompt" || next.kind === "abort"));
				const aborts = abortAt >= 0 && trace.actions[abortAt]?.kind === "abort";
				const results = trace.actions
					.slice(step + 1, aborts ? abortAt : step + 1)
					.filter((next) => next.kind === "tool_result_delta").length;
				driverSteps.push(aborts ? { kind: "prompt_abort", text, afterToolResults: results } : { kind: "prompt", text });
				handoffHeld = handoffHeld || handoffArmed;
				handoffArmed = false;
				const rule = request({ kind: "containsText", text: promptMarker(prompts.length), scope: "messages" });
				if (cutPending !== undefined) branchCuts.push({ rule, dropped: cutPending });
				cutPending = undefined;
				break;
			}
			case "tool_call": {
				const rule = rules.length - 1;
				batch += 1;
				open = new Set(action.calls);
				completed = new Set();
				const batchEnd = trace.actions.findIndex((next, index) => index > step && next.kind !== "tool_result_delta");
				const finished = trace.actions
					.slice(step + 1, batchEnd >= 0 ? batchEnd : undefined)
					.flatMap((next) => (next.kind === "tool_result_delta" ? [next.call] : []));
				const callOf = (call: string, command: string): ToolCallSpec => ({ id: `${call}-${batch}`, name: FAST_TOOL, args: { command } });
				const calls = [
					...finished.map((call) => callOf(call, `printf ${call}-${batch}`)),
					...action.calls.filter((call) => !finished.includes(call)).map((call) => callOf(call, SLOW_COMMAND)),
				];
				replies.set(rule, calls.length === 0 ? { kind: "emit_text", text: "ok" } : { kind: "emit_tool_calls", calls });
				break;
			}
			case "tool_result_delta": {
				if (!open.has(action.call)) throw new TraceCompileError(`step ${step} answers ${action.call}, which the batch did not call`);
				toolResults.push({ toolCallId: `${action.call}-${batch}`, delta: action.delta });
				wanted.set(PROBE_SOURCE, realDelta(action.delta));
				completed.add(action.call);
				if (completed.size === open.size) {
					request({ kind: "lastToolResult", tool: FAST_TOOL, contains: `${[...open].at(-1)}-${batch}` });
				}
				break;
			}
			case "abort":
				if (completed.size === open.size)
					throw new TraceCompileError(`abort at step ${step} follows a finished batch, which omp sends at once`);
				open = new Set();
				break;
			case "local_compact":
			case "remote_compact":
				driverSteps.push({ kind: "command", command: "/compact" });
				policy = "reset-expected";
				handoffArmed = true;
				handoffHeld = false;
				break;
			case "branch_switch":
				if (action.keepUnits !== 0) {
					throw new TraceCompileError(
						`channel B drives branch_switch back to the session start only: step ${step} keeps ${action.keepUnits} units, which name no omp session entry`,
					);
				}
				driverSteps.push({ kind: "branch_to_start" });
				policy = "reset-expected";
				handoffHeld = false;
				cutPending = prompts.length === 0 ? undefined : `${promptMarker(prompts.length)}: `;
				break;
			case "set_active_tools": {
				const names = action.names.map(realTool);
				toolSets.push(names);
				driverSteps.push({ kind: "command", command: `/${TRACE_TOOLS_COMMAND} ${toolSets.length - 1}` });
				if (active === undefined || !sameSet(active, names)) {
					policy = "reset-expected";
					handoffHeld = false;
				}
				active = names;
				break;
			}
		}
	}
	const finalRules = rules.map((rule, index) => {
		const reply = replies.get(index);
		return reply === undefined ? rule : { ...rule, action: reply };
	});
	const plan: ProbePlan = {
		prompts,
		toolResults,
		toolSets,
		handoffs: trace.handoffs.map((handoff) => ({ pluginId: handoff.pluginId, body: trace.handoffBody })),
	};
	return {
		spec: {
			id: options.id,
			api: options.api,
			extensions: [options.probeEntry],
			settings: { compaction: { keepRecentTokens: 1 } },
			compaction: compaction.kind === "provider-native" ? "provider-native" : "local",
			driverSteps,
			rules: [...finalRules, { when: { kind: "fallback" }, action: { kind: "emit_text", text: "unplanned" } }],
		},
		env: { [TRACE_PLAN_ENV]: JSON.stringify(plan) },
		plan,
		expectations,
		compaction,
		branchCuts,
	};
}
