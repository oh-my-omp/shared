import type { WireRequestSnapshot } from "./wire-schema.ts";

export type PrefixPolicy = "strict-append" | "compaction-prefix" | "reset-expected";

export type PrefixViolation = {
	readonly betweenTurns: readonly [number, number];
	readonly segment: string;
	readonly firstDiffByteOffset: number;
	readonly expectedSnippet: string;
	readonly actualSnippet: string;
};

export const MAIN_LANE = "main";

export type PolicedSnapshot = { readonly snapshot: WireRequestSnapshot; readonly policy: PrefixPolicy; readonly lane: string };

const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 72;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function firstDiff(expected: Uint8Array, actual: Uint8Array): number | undefined {
	const shared = Math.min(expected.length, actual.length);
	for (let offset = 0; offset < shared; offset++) if (expected[offset] !== actual[offset]) return offset;
	return expected.length === actual.length ? undefined : shared;
}

function window(bytes: Uint8Array, offset: number): string {
	return decoder.decode(bytes.subarray(Math.max(0, offset - SNIPPET_BEFORE), offset + SNIPPET_AFTER));
}

function compareBytes(prev: WireRequestSnapshot, next: WireRequestSnapshot, segment: string, expected: string, actual: string) {
	const expectedBytes = encoder.encode(expected);
	const actualBytes = encoder.encode(actual);
	const offset = firstDiff(expectedBytes, actualBytes);
	if (offset === undefined) return undefined;
	return {
		betweenTurns: [prev.turnIndex, next.turnIndex] as const,
		segment,
		firstDiffByteOffset: offset,
		expectedSnippet: window(expectedBytes, offset),
		actualSnippet: window(actualBytes, offset),
	} satisfies PrefixViolation;
}

function compareCount(prev: WireRequestSnapshot, next: WireRequestSnapshot, segment: string, expected: number, actual: number) {
	return compareBytes(prev, next, segment, String(expected), String(actual));
}

function comparableSystemBlocks(blocks: readonly string[]): readonly string[] {
	return blocks.filter((block) => !block.startsWith("x-anthropic-billing-header:"));
}

function compareOptional(
	prev: WireRequestSnapshot,
	next: WireRequestSnapshot,
	segment: string,
	expected: string | null,
	actual: string | null,
) {
	return compareBytes(prev, next, segment, expected ?? "", actual ?? "");
}

export function checkPrefixTransition(
	prev: WireRequestSnapshot,
	next: WireRequestSnapshot,
	policy: PrefixPolicy,
): PrefixViolation | undefined {
	switch (policy) {
		case "reset-expected":
			return undefined;
		case "strict-append":
		case "compaction-prefix":
			break;
	}
	const prevSystem = comparableSystemBlocks(prev.systemBlocks);
	const nextSystem = comparableSystemBlocks(next.systemBlocks);
	const systemCount = compareCount(prev, next, "system.count", prevSystem.length, nextSystem.length);
	if (systemCount !== undefined) return systemCount;
	for (const [index, block] of prevSystem.entries()) {
		const found = compareBytes(prev, next, `system[${index}]`, block, nextSystem[index] ?? "");
		if (found !== undefined) return found;
	}
	const toolCount = compareCount(prev, next, "tools.count", prev.tools.length, next.tools.length);
	if (toolCount !== undefined) return toolCount;
	for (const [index, tool] of prev.tools.entries()) {
		const actual = next.tools[index];
		const name = compareBytes(prev, next, `tools[${index}].name`, tool.name, actual?.name ?? "");
		if (name !== undefined) return name;
		const schema = compareBytes(prev, next, `tools[${index}].schema`, tool.rawSchemaJson, actual?.rawSchemaJson ?? "");
		if (schema !== undefined) return schema;
	}
	const cacheTtls = compareBytes(prev, next, "cacheTtls", JSON.stringify(prev.cacheTtls), JSON.stringify(next.cacheTtls));
	if (cacheTtls !== undefined) return cacheTtls;
	const thinking = compareOptional(prev, next, "thinking", prev.thinkingJson, next.thinkingJson);
	if (thinking !== undefined) return thinking;
	const outputConfig = compareOptional(prev, next, "outputConfig", prev.outputConfigJson, next.outputConfigJson);
	if (outputConfig !== undefined) return outputConfig;
	const serviceTier = compareOptional(prev, next, "serviceTier", prev.serviceTier, next.serviceTier);
	if (serviceTier !== undefined) return serviceTier;
	const promptCacheKey = compareOptional(prev, next, "promptCacheKey", prev.promptCacheKey, next.promptCacheKey);
	if (promptCacheKey !== undefined) return promptCacheKey;
	if (policy === "compaction-prefix") {
		if (next.messages.length === 0 || next.messages.length > prev.messages.length) {
			return compareCount(prev, next, "messages.count", prev.messages.length, next.messages.length);
		}
		for (const [index, message] of next.messages.entries()) {
			const expected = prev.messages[index]?.contentWithoutCacheControlJson ?? "";
			const found = compareBytes(prev, next, `messages[${index}]`, expected, message.contentWithoutCacheControlJson);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	if (next.messages.length < prev.messages.length) {
		return compareCount(prev, next, "messages.count", prev.messages.length, next.messages.length);
	}
	for (const [index, message] of prev.messages.entries()) {
		const actual = next.messages[index]?.contentWithoutCacheControlJson ?? "";
		const found = compareBytes(prev, next, `messages[${index}]`, message.contentWithoutCacheControlJson, actual);
		if (found !== undefined) return found;
	}
	return undefined;
}

export function checkPrefixTimeline(timeline: readonly PolicedSnapshot[]): readonly PrefixViolation[] {
	const violations: PrefixViolation[] = [];
	const last = new Map<string, WireRequestSnapshot>();
	for (const next of timeline) {
		const prev = last.get(next.lane);
		last.set(next.lane, next.snapshot);
		if (prev === undefined) continue;
		const found = checkPrefixTransition(prev, next.snapshot, next.policy);
		if (found !== undefined) violations.push(found);
	}
	return violations;
}
