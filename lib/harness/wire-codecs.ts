import { z } from "@oh-my-pi/omptype/zod";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ModelAction, RawToolCallSpec, WireApi, WireMessageSnapshot, WireRequestSnapshot, WireToolSnapshot } from "./wire-schema.ts";

type Json = Record<string, unknown>;

export type WireToolResult = {
	readonly callId: string;
	readonly toolName: string | undefined;
	readonly isError: boolean;
	readonly text: string;
};

export type EncodeContext = { readonly model: string; readonly turnIndex: number; readonly inputBytes: number };

const RecordList = z.array(z.record(z.unknown()));

const AnthropicBody = z.object({
	model: z.string(),
	system: z.union([z.string(), RecordList]).optional(),
	tools: RecordList.optional(),
	messages: RecordList,
	thinking: z.unknown().optional(),
	output_config: z.unknown().optional(),
	service_tier: z.string().optional(),
	compaction: z.record(z.unknown()).optional(),
});

const ChatBody = z.object({
	model: z.string(),
	tools: RecordList.optional(),
	messages: RecordList,
	service_tier: z.string().optional(),
	prompt_cache_key: z.string().optional(),
});

const ResponsesBody = z.object({
	model: z.string(),
	instructions: z.string().optional(),
	tools: RecordList.optional(),
	input: z.union([z.string(), RecordList]),
	reasoning: z.unknown().optional(),
	service_tier: z.string().optional(),
	prompt_cache_key: z.string().optional(),
	prompt_cache_retention: z.string().optional(),
});

const SYSTEM_ROLES: Readonly<Record<string, true>> = { system: true, developer: true };

function without(record: Json, key: string): Json {
	const { [key]: _dropped, ...rest } = record;
	return rest;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

type Stripped = { readonly value: unknown; readonly breakpoints: readonly string[]; readonly ttls: readonly string[] };

function cacheTtlOf(cacheControl: unknown): string | undefined {
	if (!isRecord(cacheControl)) return undefined;
	return typeof cacheControl.ttl === "string" ? cacheControl.ttl : "5m";
}

function recordCacheControl(record: Json, at: string, breakpoints: string[], ttls: Set<string>): void {
	if (!("cache_control" in record) || record.cache_control == null) return;
	breakpoints.push(at);
	const ttl = cacheTtlOf(record.cache_control);
	if (ttl !== undefined) ttls.add(ttl);
}

function stripBlocks(content: unknown, at: string): Stripped {
	if (!Array.isArray(content)) return { value: content, breakpoints: [], ttls: [] };
	const breakpoints: string[] = [];
	const ttls = new Set<string>();
	const value = content.map((block, index) => {
		if (!isRecord(block)) return block;
		const here = `${at}[${index}]`;
		recordCacheControl(block, here, breakpoints, ttls);
		const bare = without(block, "cache_control");
		if (block.type !== "tool_result" || !Array.isArray(bare.content)) return bare;
		const nested = stripBlocks(bare.content, `${here}.content`);
		breakpoints.push(...nested.breakpoints);
		for (const ttl of nested.ttls) ttls.add(ttl);
		return { ...bare, content: nested.value };
	});
	return { value, breakpoints, ttls: [...ttls] };
}

function canonicalContent(api: WireApi, content: unknown): unknown {
	if (api === "openai-responses" || typeof content !== "string") return content;
	return [{ type: "text", text: content }];
}

function messageSnapshot(
	api: WireApi,
	message: Json,
	index: number,
	role: string,
	breakpoints: string[],
	ttls: Set<string>,
): WireMessageSnapshot {
	const at = `messages[${index}]`;
	recordCacheControl(message, at, breakpoints, ttls);
	const content = stripBlocks(canonicalContent(api, message.content), `${at}.content`);
	breakpoints.push(...content.breakpoints);
	for (const ttl of content.ttls) ttls.add(ttl);
	const bare = "content" in message ? { ...without(message, "cache_control"), content: content.value } : without(message, "cache_control");
	return { index, role, rawJson: JSON.stringify(message), contentWithoutCacheControlJson: JSON.stringify(bare) };
}

function toolSnapshot(tool: Json, index: number, name: string, breakpoints: string[], ttls: Set<string>): WireToolSnapshot {
	recordCacheControl(tool, `tools[${index}]`, breakpoints, ttls);
	return { name, rawSchemaJson: JSON.stringify(without(tool, "cache_control")) };
}

function systemText(content: unknown, at: string, breakpoints: string[], ttls: Set<string>): string {
	if (typeof content === "string") return content;
	const stripped = stripBlocks(content, at);
	breakpoints.push(...stripped.breakpoints);
	for (const ttl of stripped.ttls) ttls.add(ttl);
	return JSON.stringify(stripped.value);
}

function anthropicSnapshot(turnIndex: number, raw: string, body: unknown): WireRequestSnapshot {
	const parsed = AnthropicBody.parse(body);
	const breakpoints: string[] = [];
	const ttls = new Set<string>();
	const system = parsed.system;
	const systemBlocks =
		system === undefined
			? []
			: typeof system === "string"
				? [system]
				: system.map((block, index) => {
						recordCacheControl(block, `system[${index}]`, breakpoints, ttls);
						return typeof block.text === "string" ? block.text : JSON.stringify(without(block, "cache_control"));
					});
	return {
		turnIndex,
		api: "anthropic-messages",
		model: parsed.model,
		rawBodyBytes: raw,
		systemBlocks,
		tools: (parsed.tools ?? []).map((tool, index) => toolSnapshot(tool, index, text(tool.name), breakpoints, ttls)),
		messages: parsed.messages.map((message, index) =>
			messageSnapshot("anthropic-messages", message, index, text(message.role), breakpoints, ttls),
		),
		cacheBreakpoints: breakpoints,
		cacheTtls: [...ttls].sort(),
		thinkingJson: parsed.thinking === undefined ? null : JSON.stringify(parsed.thinking),
		outputConfigJson: parsed.output_config === undefined ? null : JSON.stringify(parsed.output_config),
		serviceTier: parsed.service_tier ?? null,
		promptCacheKey: null,
		isCompaction: isRecord(parsed.compaction) && parsed.compaction.type === "summarize",
	};
}

function leadingSystem(items: readonly Json[]): number {
	const first = items.findIndex((item) => SYSTEM_ROLES[text(item.role)] !== true);
	return first < 0 ? items.length : first;
}

function chatSnapshot(turnIndex: number, raw: string, body: unknown): WireRequestSnapshot {
	const parsed = ChatBody.parse(body);
	const breakpoints: string[] = [];
	const ttls = new Set<string>();
	const head = leadingSystem(parsed.messages);
	return {
		turnIndex,
		api: "openai-completions",
		model: parsed.model,
		rawBodyBytes: raw,
		systemBlocks: parsed.messages
			.slice(0, head)
			.map((message, index) => systemText(message.content, `system[${index}]`, breakpoints, ttls)),
		tools: (parsed.tools ?? []).map((tool, index) => {
			const fn = isRecord(tool.function) ? tool.function : {};
			return toolSnapshot(tool, index, text(fn.name) || text(tool.name), breakpoints, ttls);
		}),
		messages: parsed.messages
			.slice(head)
			.map((message, index) => messageSnapshot("openai-completions", message, index, text(message.role), breakpoints, ttls)),
		cacheBreakpoints: breakpoints,
		cacheTtls: [...ttls].sort(),
		thinkingJson: null,
		outputConfigJson: null,
		serviceTier: parsed.service_tier ?? null,
		promptCacheKey: parsed.prompt_cache_key ?? null,
		isCompaction: false,
	};
}

function responsesSnapshot(turnIndex: number, raw: string, body: unknown): WireRequestSnapshot {
	const parsed = ResponsesBody.parse(body);
	const breakpoints: string[] = [];
	const ttls = new Set<string>();
	if (parsed.prompt_cache_retention !== undefined) ttls.add(parsed.prompt_cache_retention);
	const input: readonly Json[] = typeof parsed.input === "string" ? [{ role: "user", content: parsed.input }] : parsed.input;
	const head = leadingSystem(input);
	const instructions = parsed.instructions === undefined ? [] : [parsed.instructions];
	return {
		turnIndex,
		api: "openai-responses",
		model: parsed.model,
		rawBodyBytes: raw,
		systemBlocks: [
			...instructions,
			...input.slice(0, head).map((item, index) => systemText(item.content, `system[${index + instructions.length}]`, breakpoints, ttls)),
		],
		tools: (parsed.tools ?? []).map((tool, index) => toolSnapshot(tool, index, text(tool.name) || text(tool.type), breakpoints, ttls)),
		messages: input
			.slice(head)
			.map((item, index) => messageSnapshot("openai-responses", item, index, text(item.role) || text(item.type), breakpoints, ttls)),
		cacheBreakpoints: breakpoints,
		cacheTtls: [...ttls].sort(),
		thinkingJson: parsed.reasoning === undefined ? null : JSON.stringify(parsed.reasoning),
		outputConfigJson: null,
		serviceTier: parsed.service_tier ?? null,
		promptCacheKey: parsed.prompt_cache_key ?? null,
		isCompaction: false,
	};
}

export function wireApiOfPath(pathname: string): WireApi | undefined {
	if (pathname.endsWith("/messages")) return "anthropic-messages";
	if (pathname.endsWith("/chat/completions")) return "openai-completions";
	if (pathname.endsWith("/responses")) return "openai-responses";
	return undefined;
}

export function snapshotRequest(api: WireApi, turnIndex: number, raw: string): WireRequestSnapshot {
	const body: unknown = JSON.parse(raw);
	switch (api) {
		case "anthropic-messages":
			return anthropicSnapshot(turnIndex, raw, body);
		case "openai-completions":
			return chatSnapshot(turnIndex, raw, body);
		case "openai-responses":
			return responsesSnapshot(turnIndex, raw, body);
	}
}

type Entry =
	| { readonly kind: "assistant" }
	| { readonly kind: "results"; readonly results: readonly WireToolResult[] }
	| { readonly kind: "other" };

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (isRecord(part) ? text(part.text) || text(part.output) : "")).join("");
}

function anthropicEntry(message: Json, names: Map<string, string>): Entry {
	const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
	if (message.role === "assistant") {
		for (const block of blocks) if (block.type === "tool_use") names.set(text(block.id), text(block.name));
		return { kind: "assistant" };
	}
	const results = blocks
		.filter((block) => block.type === "tool_result")
		.map((block) => ({
			callId: text(block.tool_use_id),
			toolName: names.get(text(block.tool_use_id)),
			isError: block.is_error === true,
			text: contentText(block.content),
		}));
	return results.length > 0 ? { kind: "results", results } : { kind: "other" };
}

function chatEntry(message: Json, names: Map<string, string>): Entry {
	if (message.role === "assistant") {
		const calls = Array.isArray(message.tool_calls) ? message.tool_calls.filter(isRecord) : [];
		for (const call of calls) names.set(text(call.id), isRecord(call.function) ? text(call.function.name) : "");
		return { kind: "assistant" };
	}
	if (message.role !== "tool") return { kind: "other" };
	const callId = text(message.tool_call_id);
	return { kind: "results", results: [{ callId, toolName: names.get(callId), isError: false, text: contentText(message.content) }] };
}

function responsesEntry(item: Json, names: Map<string, string>): Entry {
	if (item.type === "function_call") {
		names.set(text(item.call_id), text(item.name));
		return { kind: "assistant" };
	}
	if (item.role === "assistant") return { kind: "assistant" };
	if (item.type !== "function_call_output") return { kind: "other" };
	const callId = text(item.call_id);
	return { kind: "results", results: [{ callId, toolName: names.get(callId), isError: false, text: contentText(item.output) }] };
}

const ENTRY_READERS: Readonly<Record<WireApi, (item: Json, names: Map<string, string>) => Entry>> = {
	"anthropic-messages": anthropicEntry,
	"openai-completions": chatEntry,
	"openai-responses": responsesEntry,
};

export function trailingToolResults(snapshot: WireRequestSnapshot): readonly WireToolResult[] {
	const names = new Map<string, string>();
	const entryOf = ENTRY_READERS[snapshot.api];
	const entries = snapshot.messages.map((message): Entry => {
		const parsed: unknown = JSON.parse(message.rawJson);
		return isRecord(parsed) ? entryOf(parsed, names) : { kind: "other" };
	});
	const collected: WireToolResult[][] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry === undefined || entry.kind === "assistant") break;
		if (entry.kind === "results") collected.unshift([...entry.results]);
		else if (collected.length > 0) break;
	}
	return collected.flat().map((result) => ({ ...result, toolName: result.toolName ?? names.get(result.callId) }));
}

function sse(event: string | undefined, data: unknown): string {
	return `${event === undefined ? "" : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`;
}

function eventStream(body: string): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

function jsonError(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function tokens(bytes: number): number {
	return Math.max(1, Math.ceil(bytes / 4));
}

type CallLike = { readonly id: string; readonly name: string; readonly arguments: string };

function callsOf(
	action: Extract<ModelAction, { kind: "emit_tool_calls" | "emit_tool_calls_raw" }>,
	prefix: string,
	turn: number,
): CallLike[] {
	const raw: readonly RawToolCallSpec[] =
		action.kind === "emit_tool_calls_raw"
			? action.calls
			: action.calls.map((call) => ({ id: call.id, name: call.name, rawArguments: JSON.stringify(call.args) }));
	return raw.map((call, index) => ({ id: call.id ?? `${prefix}${turn}_${index}`, name: call.name, arguments: call.rawArguments }));
}

function anthropicStream(action: ModelAction, context: EncodeContext): Response {
	if (action.kind === "emit_error") {
		return jsonError(action.status, { type: "error", error: { type: action.errorType, message: action.message } });
	}
	if (action.kind === "emit_remote_compaction") {
		return jsonError(400, {
			type: "error",
			error: { type: "invalid_request_error", message: "emit_remote_compaction is only encodable on openai-responses" },
		});
	}
	const frames: string[] = [];
	const input = tokens(context.inputBytes);
	frames.push(
		sse("message_start", {
			type: "message_start",
			message: {
				id: `msg_harness_${context.turnIndex}`,
				type: "message",
				role: "assistant",
				model: context.model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		}),
	);
	let index = 0;
	let output = 0;
	const block = (start: unknown, deltas: readonly unknown[]): void => {
		frames.push(sse("content_block_start", { type: "content_block_start", index, content_block: start }));
		for (const delta of deltas) frames.push(sse("content_block_delta", { type: "content_block_delta", index, delta }));
		frames.push(sse("content_block_stop", { type: "content_block_stop", index }));
		index++;
	};
	let stopReason = "end_turn";
	if (action.kind === "emit_anthropic_compaction") {
		stopReason = "compaction";
		const signature = action.signature ?? `harness-compact-sig-${context.turnIndex}`;
		block({ type: "compaction", content: action.content, signature }, []);
		output += tokens(action.content.length);
	} else if (action.kind === "emit_text") {
		if (action.thinking !== undefined) {
			block({ type: "thinking", thinking: "", signature: "" }, [
				{ type: "thinking_delta", thinking: action.thinking },
				{ type: "signature_delta", signature: `harness-signature-${context.turnIndex}` },
			]);
			output += tokens(action.thinking.length);
		}
		block({ type: "text", text: "" }, [{ type: "text_delta", text: action.text }]);
		output += tokens(action.text.length);
	} else {
		stopReason = "tool_use";
		for (const call of callsOf(action, "toolu_harness_", context.turnIndex)) {
			block({ type: "tool_use", id: call.id, name: call.name, input: {} }, [{ type: "input_json_delta", partial_json: call.arguments }]);
			output += tokens(call.arguments.length);
		}
	}
	frames.push(
		sse("message_delta", {
			type: "message_delta",
			delta: { stop_reason: stopReason, stop_sequence: null },
			usage:
				action.kind === "emit_anthropic_compaction"
					? {
							input_tokens: input,
							output_tokens: output,
							iterations: [
								{
									type: "compaction",
									input_tokens: input,
									output_tokens: output,
									cache_read_input_tokens: 0,
									cache_creation_input_tokens: 0,
								},
							],
						}
					: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		}),
	);
	frames.push(sse("message_stop", { type: "message_stop" }));
	return eventStream(frames.join(""));
}

function chatStream(action: ModelAction, context: EncodeContext): Response {
	if (action.kind === "emit_error") {
		return jsonError(action.status, { error: { message: action.message, type: action.errorType, code: action.errorType } });
	}
	if (action.kind === "emit_remote_compaction") {
		return jsonError(400, {
			error: { message: "emit_remote_compaction is only encodable on openai-responses", type: "invalid_request_error" },
		});
	}
	if (action.kind === "emit_anthropic_compaction") {
		return jsonError(400, {
			error: { message: "emit_anthropic_compaction is only encodable on anthropic-messages", type: "invalid_request_error" },
		});
	}
	const id = `chatcmpl-harness-${context.turnIndex}`;
	const chunk = (delta: unknown, finishReason: string | null): string =>
		sse(undefined, {
			id,
			object: "chat.completion.chunk",
			created: 0,
			model: context.model,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		});
	const frames: string[] = [chunk({ role: "assistant", content: "" }, null)];
	let output = 0;
	let finish = "stop";
	if (action.kind === "emit_text") {
		if (action.thinking !== undefined) {
			frames.push(chunk({ reasoning_content: action.thinking }, null));
			output += tokens(action.thinking.length);
		}
		frames.push(chunk({ content: action.text }, null));
		output += tokens(action.text.length);
	} else {
		finish = "tool_calls";
		callsOf(action, "call_harness_", context.turnIndex).forEach((call, index) => {
			frames.push(chunk({ tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }] }, null));
			frames.push(chunk({ tool_calls: [{ index, function: { arguments: call.arguments } }] }, null));
			output += tokens(call.arguments.length);
		});
	}
	frames.push(chunk({}, finish));
	const input = tokens(context.inputBytes);
	frames.push(
		sse(undefined, {
			id,
			object: "chat.completion.chunk",
			created: 0,
			model: context.model,
			choices: [],
			usage: {
				prompt_tokens: input,
				completion_tokens: output,
				total_tokens: input + output,
				prompt_tokens_details: { cached_tokens: 0 },
			},
		}),
	);
	frames.push("data: [DONE]\n\n");
	return eventStream(frames.join(""));
}

function responsesStream(action: ModelAction, context: EncodeContext): Response {
	if (action.kind === "emit_error") {
		return jsonError(action.status, { error: { message: action.message, type: action.errorType, code: action.errorType } });
	}
	if (action.kind === "emit_anthropic_compaction") {
		return jsonError(400, {
			error: { message: "emit_anthropic_compaction is only encodable on anthropic-messages", type: "invalid_request_error" },
		});
	}
	const responseId = `resp_harness_${context.turnIndex}`;
	let sequence = 0;
	const frames: string[] = [];
	const emit = (type: string, data: Json): void => {
		frames.push(sse(type, { type, sequence_number: sequence++, ...data }));
	};
	const envelope = (status: string, output: readonly unknown[], usage?: Json): Json => ({
		id: responseId,
		object: "response",
		created_at: 0,
		status,
		model: context.model,
		output,
		...(usage === undefined ? {} : { usage }),
	});
	emit("response.created", { response: envelope("in_progress", []) });
	const items: Json[] = [];
	let outputTokens = 0;
	const messageItem = (body: string): void => {
		const outputIndex = items.length;
		const id = `msg_harness_${context.turnIndex}_${outputIndex}`;
		emit("response.output_item.added", {
			output_index: outputIndex,
			item: { id, type: "message", role: "assistant", status: "in_progress", content: [] },
		});
		const part = { type: "output_text", text: "", annotations: [] };
		emit("response.content_part.added", { item_id: id, output_index: outputIndex, content_index: 0, part });
		emit("response.output_text.delta", { item_id: id, output_index: outputIndex, content_index: 0, delta: body });
		emit("response.output_text.done", { item_id: id, output_index: outputIndex, content_index: 0, text: body });
		emit("response.content_part.done", { item_id: id, output_index: outputIndex, content_index: 0, part: { ...part, text: body } });
		const done = {
			id,
			type: "message",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: body, annotations: [] }],
		};
		emit("response.output_item.done", { output_index: outputIndex, item: done });
		items.push(done);
		outputTokens += tokens(body.length);
	};
	switch (action.kind) {
		case "emit_text": {
			if (action.thinking !== undefined) {
				const outputIndex = items.length;
				const id = `rs_harness_${context.turnIndex}`;
				emit("response.output_item.added", { output_index: outputIndex, item: { id, type: "reasoning", summary: [] } });
				emit("response.reasoning_text.delta", { item_id: id, output_index: outputIndex, content_index: 0, delta: action.thinking });
				const done = { id, type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: action.thinking }] };
				emit("response.output_item.done", { output_index: outputIndex, item: done });
				items.push(done);
				outputTokens += tokens(action.thinking.length);
			}
			messageItem(action.text);
			break;
		}
		case "emit_tool_calls":
		case "emit_tool_calls_raw":
			for (const call of callsOf(action, "call_harness_", context.turnIndex)) {
				const outputIndex = items.length;
				const id = `fc_harness_${context.turnIndex}_${outputIndex}`;
				const base = { id, type: "function_call", call_id: call.id, name: call.name };
				emit("response.output_item.added", { output_index: outputIndex, item: { ...base, arguments: "", status: "in_progress" } });
				emit("response.function_call_arguments.delta", { item_id: id, output_index: outputIndex, delta: call.arguments });
				emit("response.function_call_arguments.done", { item_id: id, output_index: outputIndex, arguments: call.arguments });
				const done = { ...base, arguments: call.arguments, status: "completed" };
				emit("response.output_item.done", { output_index: outputIndex, item: done });
				items.push(done);
				outputTokens += tokens(call.arguments.length);
			}
			break;
		case "emit_remote_compaction": {
			const outputIndex = items.length;
			const item = {
				id: `cmp_harness_${context.turnIndex}`,
				type: "compaction",
				encrypted_content: JSON.stringify(action.replacementHistory),
			};
			emit("response.output_item.added", { output_index: outputIndex, item });
			emit("response.output_item.done", { output_index: outputIndex, item });
			items.push(item);
			if (action.text !== undefined) messageItem(action.text);
			break;
		}
	}
	const input = tokens(context.inputBytes);
	emit("response.completed", {
		response: envelope("completed", items, {
			input_tokens: input,
			input_tokens_details: { cached_tokens: 0 },
			output_tokens: outputTokens,
			output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: input + outputTokens,
		}),
	});
	return eventStream(frames.join(""));
}

export function encodeModelAction(api: WireApi, action: ModelAction, context: EncodeContext): Response {
	switch (api) {
		case "anthropic-messages":
			return anthropicStream(action, context);
		case "openai-completions":
			return chatStream(action, context);
		case "openai-responses":
			return responsesStream(action, context);
	}
}
