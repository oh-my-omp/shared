import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractToolManifest, reconcileManifestWithWire, type ToolManifest } from "../lib/harness/manifest.ts";
import { checkPrefixTimeline, checkPrefixTransition, MAIN_LANE } from "../lib/harness/prefix-oracle.ts";
import { matches } from "../lib/harness/scenario.ts";
import { parseTernTranscript, TernLineError, ternLine } from "../lib/harness/tern-driver.ts";
import { createTriggerKit, generateTriggersModule, TriggerSchemaError } from "../lib/harness/trigger-gen.ts";
import { encodeModelAction, snapshotRequest, trailingToolResults } from "../lib/harness/wire-codecs.ts";
import type { WireApi, WireRequestSnapshot } from "../lib/harness/wire-schema.ts";

type Frame = { readonly event: string | undefined; readonly data: string };

const CACHE = { type: "ephemeral" };
const TSC = path.join(import.meta.dir, "..", "node_modules", ".bin", "tsc");

function anthropicBody(options: {
	readonly system?: string;
	readonly billingHeader?: string;
	readonly tools?: readonly Record<string, unknown>[];
	readonly messages: readonly Record<string, unknown>[];
	readonly cacheControl?: Record<string, unknown>;
	readonly thinking?: unknown;
	readonly outputConfig?: unknown;
	readonly serviceTier?: string;
	readonly compaction?: Record<string, unknown>;
}): string {
	const cacheControl = options.cacheControl ?? CACHE;
	const systemBlocks: Record<string, unknown>[] = [];
	if (options.billingHeader !== undefined) systemBlocks.push({ type: "text", text: options.billingHeader });
	systemBlocks.push(
		{ type: "text", text: options.system ?? "You are omp. 缓存前缀A" },
		{ type: "text", text: "<project-context>cwd</project-context>", cache_control: cacheControl },
	);
	return JSON.stringify({
		model: "scenario-model",
		stream: true,
		system: systemBlocks,
		tools: options.tools ?? [
			{ name: "read", description: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } },
			{
				name: "todo",
				description: "Todo",
				input_schema: { type: "object", properties: { add: { type: "array" } } },
				cache_control: cacheControl,
			},
		],
		messages: options.messages,
		...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
		...(options.outputConfig !== undefined ? { output_config: options.outputConfig } : {}),
		...(options.serviceTier !== undefined ? { service_tier: options.serviceTier } : {}),
		...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
	});
}

const TURN_ZERO = [{ role: "user", content: [{ type: "text", text: "first", cache_control: CACHE }] }];

function turnOne(options: { readonly resultText?: string; readonly callerRole?: string } = {}): Record<string, unknown>[] {
	return [
		{ role: "user", content: "first" },
		{ role: options.callerRole ?? "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "todo", input: { add: [] } }] },
		{
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "toolu_1",
					content: [{ type: "text", text: options.resultText ?? "planned 1 item", cache_control: CACHE }],
				},
				{ type: "text", text: "second" },
			],
		},
	];
}

const TURN_ONE = turnOne();

function anthropic(turnIndex: number, body: string): WireRequestSnapshot {
	return snapshotRequest("anthropic-messages", turnIndex, body);
}

function frames(body: string): Frame[] {
	return body
		.split("\n\n")
		.filter((block) => block.trim() !== "")
		.map((block) => {
			const lines = block.split("\n");
			const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
			return { event, data: lines.find((line) => line.startsWith("data: "))?.slice(6) ?? "" };
		});
}

function payloads(body: string): Record<string, unknown>[] {
	return frames(body)
		.filter((frame) => frame.data !== "[DONE]")
		.map((frame) => JSON.parse(frame.data));
}

async function encoded(api: WireApi, action: Parameters<typeof encodeModelAction>[1]): Promise<{ status: number; body: string }> {
	const response = encodeModelAction(api, action, { model: "scenario-model", turnIndex: 3, inputBytes: 400 });
	return { status: response.status, body: await response.text() };
}

describe("wire codecs: inbound snapshots", () => {
	test("anthropic strips cache_control from system, tools and nested tool_result blocks and records every breakpoint", () => {
		const snapshot = anthropic(1, anthropicBody({ messages: TURN_ONE }));
		expect(snapshot.systemBlocks).toEqual(["You are omp. 缓存前缀A", "<project-context>cwd</project-context>"]);
		expect(snapshot.tools.map((tool) => tool.name)).toEqual(["read", "todo"]);
		expect(snapshot.tools[1]?.rawSchemaJson).not.toContain("cache_control");
		expect(snapshot.cacheBreakpoints).toEqual(["system[1]", "tools[1]", "messages[2].content[0].content[0]"]);
		expect(snapshot.messages[2]?.rawJson).toContain("cache_control");
		expect(snapshot.messages[2]?.contentWithoutCacheControlJson).not.toContain("cache_control");
		expect(snapshot.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
	});

	test("anthropic string content and a single cached text block snapshot to the same bytes", () => {
		const blocks = anthropic(0, anthropicBody({ messages: TURN_ZERO }));
		const text = anthropic(1, anthropicBody({ messages: TURN_ONE }));
		expect(text.messages[0]?.contentWithoutCacheControlJson).toBe(blocks.messages[0]?.contentWithoutCacheControlJson ?? "");
	});

	test("openai-completions takes the leading system and developer messages as system blocks", () => {
		const snapshot = snapshotRequest(
			"openai-completions",
			0,
			JSON.stringify({
				model: "scenario-model",
				messages: [
					{ role: "system", content: "base" },
					{ role: "developer", content: [{ type: "text", text: "dev" }] },
					{ role: "user", content: "hello" },
				],
				tools: [{ type: "function", function: { name: "todo", parameters: { type: "object", properties: {} } } }],
			}),
		);
		expect(snapshot.systemBlocks).toEqual(["base", '[{"type":"text","text":"dev"}]']);
		expect(snapshot.tools.map((tool) => tool.name)).toEqual(["todo"]);
		expect(snapshot.messages.map((message) => [message.index, message.role])).toEqual([[0, "user"]]);
	});

	test("openai-responses takes instructions and leading developer items as system blocks and keeps input items in order", () => {
		const snapshot = snapshotRequest(
			"openai-responses",
			2,
			JSON.stringify({
				model: "scenario-model",
				instructions: "base",
				input: [
					{ role: "developer", content: "dev" },
					{ role: "user", content: [{ type: "input_text", text: "hello" }] },
					{ type: "function_call", call_id: "call_1", name: "todo", arguments: "{}" },
					{ type: "function_call_output", call_id: "call_1", output: "done" },
				],
				tools: [{ type: "function", name: "todo", parameters: { type: "object", properties: {} } }],
			}),
		);
		expect(snapshot.systemBlocks).toEqual(["base", "dev"]);
		expect(snapshot.messages.map((message) => message.role)).toEqual(["user", "function_call", "function_call_output"]);
		expect(trailingToolResults(snapshot)).toEqual([{ callId: "call_1", toolName: "todo", isError: false, text: "done" }]);
	});

	test("trailing tool results resolve tool names from the calling assistant turn on anthropic and chat", () => {
		expect(trailingToolResults(anthropic(1, anthropicBody({ messages: TURN_ONE })))).toEqual([
			{ callId: "toolu_1", toolName: "todo", isError: false, text: "planned 1 item" },
		]);
		const chat = snapshotRequest(
			"openai-completions",
			1,
			JSON.stringify({
				model: "scenario-model",
				messages: [
					{ role: "user", content: "go" },
					{
						role: "assistant",
						content: null,
						tool_calls: [{ id: "call_9", type: "function", function: { name: "todo", arguments: "{}" } }],
					},
					{ role: "tool", tool_call_id: "call_9", content: "ok" },
				],
			}),
		);
		expect(trailingToolResults(chat)).toEqual([{ callId: "call_9", toolName: "todo", isError: false, text: "ok" }]);
	});
});

describe("wire codecs: outbound SSE", () => {
	test("anthropic text with thinking follows the message envelope and ends with end_turn", async () => {
		const { status, body } = await encoded("anthropic-messages", { kind: "emit_text", text: "hi", thinking: "hmm" });
		expect(status).toBe(200);
		expect(frames(body).map((frame) => frame.event)).toEqual([
			"message_start",
			"content_block_start",
			"content_block_delta",
			"content_block_delta",
			"content_block_stop",
			"content_block_start",
			"content_block_delta",
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		const events = payloads(body);
		expect(events.map((event) => (event.delta as { type?: string } | undefined)?.type).filter(Boolean)).toEqual(
			["thinking_delta", "signature_delta", "text_delta", undefined].filter(Boolean),
		);
		expect(events.at(-2)).toMatchObject({ type: "message_delta", delta: { stop_reason: "end_turn" } });
	});

	test("anthropic tool calls stream input_json_delta, raw arguments pass through verbatim, stop with tool_use", async () => {
		const typed = payloads(
			(await encoded("anthropic-messages", { kind: "emit_tool_calls", calls: [{ name: "todo", args: { view: "all" } }] })).body,
		);
		expect(typed[1]).toMatchObject({ content_block: { type: "tool_use", id: "toolu_harness_3_0", name: "todo" } });
		expect(typed[2]).toMatchObject({ delta: { type: "input_json_delta", partial_json: '{"view":"all"}' } });
		expect(typed.at(-2)).toMatchObject({ delta: { stop_reason: "tool_use" } });
		const raw = payloads(
			(await encoded("anthropic-messages", { kind: "emit_tool_calls_raw", calls: [{ id: "x", name: "todo", rawArguments: "{bad" }] })).body,
		);
		expect(raw[2]).toMatchObject({ delta: { partial_json: "{bad" } });
	});

	test("openai-completions streams fragmented tool_calls, a tool_calls finish, usage and [DONE]", async () => {
		const { body } = await encoded("openai-completions", { kind: "emit_tool_calls", calls: [{ id: "c1", name: "todo", args: { a: 1 } }] });
		const parsed = payloads(body);
		expect(frames(body).at(-1)?.data).toBe("[DONE]");
		expect(parsed[1]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "todo" } }] } }] });
		expect(parsed[2]).toMatchObject({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] } }] });
		expect(parsed[3]).toMatchObject({ choices: [{ finish_reason: "tool_calls" }] });
		expect(parsed[4]).toMatchObject({ choices: [], usage: { prompt_tokens: 100 } });
	});

	test("openai-responses wraps text, function calls and remote compaction in output items and completes", async () => {
		const text = frames((await encoded("openai-responses", { kind: "emit_text", text: "hi" })).body).map((frame) => frame.event);
		expect(text).toEqual([
			"response.created",
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_text.done",
			"response.content_part.done",
			"response.output_item.done",
			"response.completed",
		]);
		const call = payloads((await encoded("openai-responses", { kind: "emit_tool_calls", calls: [{ name: "todo", args: {} }] })).body);
		expect(call.find((event) => event.type === "response.function_call_arguments.done")).toMatchObject({ arguments: "{}" });
		const compaction = payloads(
			(await encoded("openai-responses", { kind: "emit_remote_compaction", replacementHistory: [{ role: "user" }], text: "kept" })).body,
		);
		const completed = compaction.at(-1) as { response: { output: { type: string }[]; status: string } };
		expect(completed.response.status).toBe("completed");
		expect(completed.response.output.map((item) => item.type)).toEqual(["compaction", "message"]);
	});

	test("errors use each wire's error envelope and status, and remote compaction is refused outside responses", async () => {
		const error = { kind: "emit_error", status: 529, errorType: "overloaded_error", message: "busy" } as const;
		const anthropicError = await encoded("anthropic-messages", error);
		expect(anthropicError.status).toBe(529);
		expect(JSON.parse(anthropicError.body)).toEqual({ type: "error", error: { type: "overloaded_error", message: "busy" } });
		const chatError = await encoded("openai-completions", error);
		expect(JSON.parse(chatError.body)).toMatchObject({ error: { message: "busy", type: "overloaded_error" } });
		expect((await encoded("anthropic-messages", { kind: "emit_remote_compaction", replacementHistory: [] })).status).toBe(400);
		expect((await encoded("openai-completions", { kind: "emit_anthropic_compaction", content: "sum" })).status).toBe(400);
		expect((await encoded("openai-responses", { kind: "emit_anthropic_compaction", content: "sum" })).status).toBe(400);
		const compact = await encoded("anthropic-messages", {
			kind: "emit_anthropic_compaction",
			content: "compact summary",
			signature: "sig_1",
		});
		expect(compact.status).toBe(200);
		const compactEvents = payloads(compact.body);
		expect(compactEvents[1]).toMatchObject({
			content_block: { type: "compaction", content: "compact summary", signature: "sig_1" },
		});
		expect(compactEvents.at(-2)).toMatchObject({ delta: { stop_reason: "compaction" } });
	});
});

describe("prefix oracle", () => {
	const base = anthropic(0, anthropicBody({ messages: TURN_ZERO }));

	test("tolerates cache_control moving along the tail and the string/block form of the same text", () => {
		expect(checkPrefixTransition(base, anthropic(1, anthropicBody({ messages: TURN_ONE })), "strict-append")).toBeUndefined();
	});

	test("reports a one-byte system change at its UTF-8 byte offset with a 24-byte lead-in snippet", () => {
		const next = anthropic(1, anthropicBody({ system: "You are omp. 缓存前缀B", messages: TURN_ONE }));
		expect(checkPrefixTransition(base, next, "strict-append")).toEqual({
			betweenTurns: [0, 1],
			segment: "system[0]",
			firstDiffByteOffset: Buffer.byteLength("You are omp. 缓存前缀"),
			expectedSnippet: "ou are omp. 缓存前缀A",
			actualSnippet: "ou are omp. 缓存前缀B",
		});
	});

	test("reports reordered tools and a changed tool schema", () => {
		const swapped = anthropic(
			1,
			anthropicBody({
				tools: [
					{ name: "todo", description: "Todo", input_schema: { type: "object", properties: { add: { type: "array" } } } },
					{ name: "read", description: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } },
				],
				messages: TURN_ONE,
			}),
		);
		expect(checkPrefixTransition(base, swapped, "strict-append")).toMatchObject({ segment: "tools[0].name", firstDiffByteOffset: 0 });
		const schema = anthropic(
			1,
			anthropicBody({
				tools: [
					{ name: "read", description: "Read", input_schema: { type: "object", properties: { path: { type: "number" } } } },
					{ name: "todo", description: "Todo", input_schema: { type: "object", properties: { add: { type: "array" } } } },
				],
				messages: TURN_ONE,
			}),
		);
		const prevSchema = base.tools[0]?.rawSchemaJson ?? "";
		expect(checkPrefixTransition(base, schema, "strict-append")).toMatchObject({
			segment: "tools[0].schema",
			firstDiffByteOffset: prevSchema.indexOf('"string"') + 1,
		});
	});

	test("reports a one-byte change inside an earlier tool_result, a rewritten role and dropped history", () => {
		const prev = anthropic(1, anthropicBody({ messages: TURN_ONE }));
		const edited = turnOne({ resultText: "planned 2 item" });
		const next = anthropic(2, anthropicBody({ messages: [...edited, { role: "assistant", content: "ok" }] }));
		const json = prev.messages[2]?.contentWithoutCacheControlJson ?? "";
		expect(checkPrefixTransition(prev, next, "strict-append")).toMatchObject({
			betweenTurns: [1, 2],
			segment: "messages[2]",
			firstDiffByteOffset: json.indexOf("planned 1") + "planned ".length,
		});
		const role = anthropic(2, anthropicBody({ messages: turnOne({ callerRole: "user" }) }));
		expect(checkPrefixTransition(prev, role, "strict-append")).toMatchObject({ segment: "messages[1]" });
		const dropped = anthropic(2, anthropicBody({ messages: TURN_ONE.slice(0, 2) }));
		expect(checkPrefixTransition(prev, dropped, "strict-append")).toMatchObject({
			segment: "messages.count",
			expectedSnippet: "3",
			actualSnippet: "2",
		});
	});

	test("reset-expected excuses only its own transition; the next one is strict-append again", () => {
		const changed = anthropic(1, anthropicBody({ system: "compacted", messages: TURN_ZERO }));
		const steady = anthropic(2, anthropicBody({ system: "compacted", messages: TURN_ONE }));
		const drift = anthropic(3, anthropicBody({ system: "compacted!", messages: TURN_ONE }));
		expect(
			checkPrefixTimeline([
				{ snapshot: base, policy: "strict-append", lane: MAIN_LANE },
				{ snapshot: changed, policy: "reset-expected", lane: MAIN_LANE },
				{ snapshot: steady, policy: "strict-append", lane: MAIN_LANE },
				{ snapshot: drift, policy: "strict-append", lane: MAIN_LANE },
			]),
		).toEqual([
			{
				betweenTurns: [2, 3],
				segment: "system[0]",
				firstDiffByteOffset: "compacted".length,
				expectedSnippet: "compacted",
				actualSnippet: "compacted!",
			},
		]);
	});

	test("interleaved lanes are compared only within their own lane", () => {
		const child = anthropic(1, anthropicBody({ system: "child", messages: TURN_ZERO }));
		const mainNext = anthropic(2, anthropicBody({ messages: TURN_ONE }));
		const childDrift = anthropic(3, anthropicBody({ system: "child!", messages: TURN_ONE }));
		expect(
			checkPrefixTimeline([
				{ snapshot: base, policy: "strict-append", lane: MAIN_LANE },
				{ snapshot: child, policy: "strict-append", lane: "child" },
				{ snapshot: mainNext, policy: "strict-append", lane: MAIN_LANE },
				{ snapshot: childDrift, policy: "strict-append", lane: "child" },
			]),
		).toEqual([
			{
				betweenTurns: [1, 3],
				segment: "system[0]",
				firstDiffByteOffset: "child".length,
				expectedSnippet: "child",
				actualSnippet: "child!",
			},
		]);
	});

	test("compaction-prefix accepts an aligned non-empty message prefix and tolerates billing-header changes, while catching TTL, thinking, outputConfig, serviceTier, promptCacheKey, empty and overflow drift", () => {
		const longCache = { type: "ephemeral", ttl: "1h" };
		const live = anthropic(
			1,
			anthropicBody({
				billingHeader: "x-anthropic-billing-header: turn=1",
				cacheControl: longCache,
				thinking: { type: "adaptive" },
				outputConfig: { effort: "high" },
				serviceTier: "priority",
				messages: TURN_ONE.map((message, index) =>
					index === 2
						? {
								...message,
								content: [{ type: "text", text: "tail", cache_control: longCache }],
							}
						: message,
				),
			}),
		);
		const alignedCompact = anthropic(
			2,
			anthropicBody({
				billingHeader: "x-anthropic-billing-header: turn=2",
				cacheControl: longCache,
				thinking: { type: "adaptive" },
				outputConfig: { effort: "high" },
				serviceTier: "priority",
				compaction: { type: "summarize" },
				messages: TURN_ONE.slice(0, 2),
			}),
		);
		expect(alignedCompact.isCompaction).toBe(true);
		expect(matches({ kind: "isCompaction" }, alignedCompact)).toBe(true);
		expect(checkPrefixTransition(live, alignedCompact, "compaction-prefix")).toBeUndefined();

		const ttlDrift = anthropic(
			2,
			anthropicBody({
				cacheControl: { type: "ephemeral" },
				thinking: { type: "adaptive" },
				outputConfig: { effort: "high" },
				serviceTier: "priority",
				compaction: { type: "summarize" },
				messages: TURN_ONE.slice(0, 2),
			}),
		);
		expect(checkPrefixTransition(live, ttlDrift, "compaction-prefix")).toMatchObject({ segment: "cacheTtls" });

		const thinkingDrift = anthropic(
			2,
			anthropicBody({
				cacheControl: longCache,
				thinking: { type: "disabled" },
				outputConfig: { effort: "high" },
				serviceTier: "priority",
				compaction: { type: "summarize" },
				messages: TURN_ONE.slice(0, 2),
			}),
		);
		expect(checkPrefixTransition(live, thinkingDrift, "compaction-prefix")).toMatchObject({ segment: "thinking" });

		const effortDrift = anthropic(
			2,
			anthropicBody({
				cacheControl: longCache,
				thinking: { type: "adaptive" },
				outputConfig: { effort: "medium" },
				serviceTier: "priority",
				compaction: { type: "summarize" },
				messages: TURN_ONE.slice(0, 2),
			}),
		);
		expect(checkPrefixTransition(live, effortDrift, "compaction-prefix")).toMatchObject({ segment: "outputConfig" });

		const tierDrift = anthropic(
			2,
			anthropicBody({
				cacheControl: longCache,
				thinking: { type: "adaptive" },
				outputConfig: { effort: "high" },
				serviceTier: "auto",
				compaction: { type: "summarize" },
				messages: TURN_ONE.slice(0, 2),
			}),
		);
		expect(checkPrefixTransition(live, tierDrift, "compaction-prefix")).toMatchObject({ segment: "serviceTier" });

		const emptyCompact = anthropic(
			2,
			anthropicBody({
				cacheControl: longCache,
				thinking: { type: "adaptive" },
				outputConfig: { effort: "high" },
				serviceTier: "priority",
				compaction: { type: "summarize" },
				messages: [],
			}),
		);
		expect(checkPrefixTransition(live, emptyCompact, "compaction-prefix")).toMatchObject({ segment: "messages.count" });

		const rewrittenMsg = anthropic(
			2,
			anthropicBody({
				cacheControl: longCache,
				thinking: { type: "adaptive" },
				outputConfig: { effort: "high" },
				serviceTier: "priority",
				compaction: { type: "summarize" },
				messages: [{ role: "user", content: "tampered" }],
			}),
		);
		expect(checkPrefixTransition(live, rewrittenMsg, "compaction-prefix")).toMatchObject({ segment: "messages[0]" });

		const respLive = snapshotRequest(
			"openai-responses",
			0,
			JSON.stringify({ model: "scenario-model", instructions: "sys", prompt_cache_key: "key-a", input: [{ role: "user", content: "hi" }] }),
		);
		const respKeyDrift = snapshotRequest(
			"openai-responses",
			1,
			JSON.stringify({ model: "scenario-model", instructions: "sys", prompt_cache_key: "key-b", input: [{ role: "user", content: "hi" }] }),
		);
		expect(checkPrefixTransition(respLive, respKeyDrift, "compaction-prefix")).toMatchObject({ segment: "promptCacheKey" });
	});
});

describe("scenario predicates", () => {
	test("match turn index, tool results, sourced reminders and scoped text", () => {
		const snapshot = anthropic(
			1,
			anthropicBody({
				messages: [
					...TURN_ONE,
					{ role: "user", content: [{ type: "text", text: '<system-reminder source="omp-config/rules">\nbody</system-reminder>' }] },
				],
			}),
		);
		expect(matches({ kind: "turnIndex", equals: 1 }, snapshot)).toBe(true);
		expect(matches({ kind: "lastToolResult", tool: "todo" }, snapshot)).toBe(true);
		expect(matches({ kind: "hasSystemReminder", source: "omp-config/rules" }, snapshot)).toBe(true);
		expect(matches({ kind: "hasSystemReminder", source: "other" }, snapshot)).toBe(false);
		expect(matches({ kind: "containsText", text: "缓存前缀", scope: "system" }, snapshot)).toBe(true);
		expect(matches({ kind: "containsText", text: "缓存前缀", scope: "messages" }, snapshot)).toBe(false);
		expect(
			matches({ kind: "all", of: [{ kind: "fallback" }, { kind: "not", predicate: { kind: "turnIndex", equals: 0 } }] }, snapshot),
		).toBe(true);
	});
});

describe("tern driver lines and transcripts", () => {
	test("steps become scenario lines, surface waits use plugins expect, and unwritable text is refused", () => {
		expect(ternLine({ kind: "type", text: "please ask me" })).toBe('type "please ask me"');
		expect(ternLine({ kind: "surface", text: "Which wire?" })).toBe('plugins expect "Which wire?"');
		expect(ternLine({ kind: "click", selector: "[data-role='omp.ask.option']" })).toBe("click [data-role='omp.ask.option']");
		expect(ternLine({ kind: "wait", ms: 99.6 })).toBe("wait 100");
		expect(() => ternLine({ kind: "type", text: 'say "hi"' })).toThrow(TernLineError);
		expect(() => ternLine({ kind: "surface", text: "two\nlines" })).toThrow(TernLineError);
		expect(() => ternLine({ kind: "shot", name: "../escape" })).toThrow(TernLineError);
	});

	test("replies are delimited by the scripted commands: multi-line replies parse whole, commands after a stop get none", () => {
		const output = ['> type "x"', '< {"ok":true,', ' "count": 2}', "> key Enter", '< {"ok":false,"error":"no focus"}', ""].join("\n");
		expect(parseTernTranscript(output, ['type "x"', "key Enter", "shot never"])).toEqual([
			{ command: 'type "x"', reply: { ok: true, count: 2 } },
			{ command: "key Enter", reply: { ok: false, error: "no focus" } },
		]);
	});
});

describe("tool manifest, trigger kit and generated triggers", () => {
	let fixture: string | undefined;
	let manifest: ToolManifest | undefined;

	const workspace = (): { readonly root: string; readonly manifest: ToolManifest } => {
		if (fixture === undefined || manifest === undefined) throw new Error("manifest fixture did not load");
		return { root: fixture, manifest };
	};

	beforeAll(async () => {
		fixture = await mkdtemp("/tmp/omomp-harness-unit-");
		await writeFile(path.join(fixture, "package.json"), JSON.stringify({ name: "harness-fixture", type: "module" }));
		await writeFile(
			path.join(fixture, "index.ts"),
			[
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
				"const empty = async () => ({ content: [] });",
				"export default function plugin(pi: ExtensionAPI): void {",
				"\tpi.registerTool({",
				'\t\tname: "note_write",',
				'\t\tlabel: "Note",',
				'\t\tdescription: "Write a note",',
				'\t\tparameters: z.object({ title: z.string(), priority: z.enum(["low", "high"]), tags: z.array(z.string()).optional() }),',
				"\t\texecute: empty,",
				"\t});",
				"\tpi.registerTool({",
				'\t\tname: "raw-json",',
				'\t\tlabel: "Raw",',
				'\t\tdescription: "Count",',
				'\t\tparameters: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false },',
				"\t\texecute: empty,",
				"\t} as never);",
				'\tpi.registerCommand("fixture-cmd", { description: "x", handler: async () => {} });',
				'\tpi.on("session_start", () => {});',
				"}",
			].join("\n"),
		);
		manifest = await extractToolManifest([path.join(fixture, "index.ts")]);
	});

	afterAll(async () => {
		if (fixture !== undefined) await rm(fixture, { recursive: true, force: true });
	});

	test("collects every registered tool as JSON Schema and every command, resolving host packages for a plugin without node_modules", () => {
		const { manifest } = workspace();
		expect(manifest.tools.map((tool) => tool.name)).toEqual(["note_write", "raw-json"]);
		expect(Object.keys((manifest.tools[0]?.parameters.properties as Record<string, unknown>) ?? {})).toEqual(["title", "priority", "tags"]);
		expect(manifest.tools[0]?.parameters.required).toEqual(["title", "priority"]);
		expect(manifest.tools[1]?.parameters).toMatchObject({ required: ["count"], properties: { count: { type: "integer" } } });
		expect(manifest.commands).toEqual(["fixture-cmd"]);
	});

	test("the trigger kit returns tool calls for valid arguments and throws TriggerSchemaError before anything is sent", () => {
		const kit = createTriggerKit(workspace().manifest);
		expect(kit.tool("note_write", { title: "a", priority: "low" })).toEqual({
			kind: "emit_tool_calls",
			calls: [{ name: "note_write", args: { title: "a", priority: "low" } }],
		});
		const invalid = (): unknown => kit.tool("note_write", { title: "a", priority: "urgent" });
		expect(invalid).toThrow(TriggerSchemaError);
		try {
			kit.tool("raw-json", {});
		} catch (error) {
			expect(error).toBeInstanceOf(TriggerSchemaError);
			expect(error).toMatchObject({ tool: "raw-json", reason: { kind: "invalid-arguments" } });
		}
		expect(() => kit.tool("missing", {})).toThrow(/not in the manifest/);
		expect(kit.toolRaw("raw-json", "{nope")).toEqual({ kind: "emit_tool_calls_raw", calls: [{ name: "raw-json", rawArguments: "{nope" }] });
	});

	test("reconciliation reports a missing wire tool and drifted top-level parameter keys", () => {
		const { manifest } = workspace();
		const wire = (properties: Record<string, unknown>) => ({
			name: "note_write",
			rawSchemaJson: JSON.stringify({ name: "note_write", input_schema: { type: "object", properties } }),
		});
		expect(reconcileManifestWithWire(manifest, [wire({ title: {}, priority: {}, tags: {} })])).toEqual([
			{ kind: "missing-on-wire", tool: "raw-json" },
		]);
		expect(reconcileManifestWithWire(manifest, [wire({ title: {}, priority: {} })])[0]).toEqual({
			kind: "parameter-keys",
			tool: "note_write",
			manifest: ["priority", "tags", "title"],
			wire: ["priority", "title"],
		});
	});

	test("the generated triggers module type-checks, and its argument types reject a schema violation", async () => {
		const { root, manifest } = workspace();
		await writeFile(path.join(root, "triggers.ts"), generateTriggersModule(manifest));
		await writeFile(
			path.join(root, "consumer.ts"),
			[
				'import { triggers } from "./triggers.ts";',
				'export const ok = triggers.tool.note_write({ title: "a", priority: "low", tags: ["x"] });',
				"export const raw = triggers.tool.raw_json({ count: 2 });",
				"// @ts-expect-error priority is limited to the schema enum",
				'export const bad = triggers.tool.note_write({ title: "a", priority: "urgent" });',
				'export const commands: readonly "fixture-cmd"[] = triggers.commands;',
			].join("\n"),
		);
		await writeFile(
			path.join(root, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					target: "esnext",
					module: "preserve",
					moduleResolution: "bundler",
					allowImportingTsExtensions: true,
				},
				files: ["triggers.ts", "consumer.ts"],
			}),
		);
		const tsc = Bun.spawnSync([TSC, "-p", path.join(root, "tsconfig.json")], { stdout: "pipe", stderr: "pipe" });
		expect(`${tsc.stdout.toString()}${tsc.stderr.toString()}`).toBe("");
		expect(tsc.exitCode).toBe(0);
	});

	test("the gen-triggers CLI writes the same module for the same entry", async () => {
		const { root, manifest } = workspace();
		const out = path.join(root, "cli-triggers.ts");
		const cli = Bun.spawnSync(
			["bun", path.join(import.meta.dir, "..", "lib", "harness", "gen-triggers.ts"), "--entry", path.join(root, "index.ts"), "--out", out],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(cli.exitCode).toBe(0);
		expect(await Bun.file(out).text()).toBe(generateTriggersModule(manifest));
	});
});
