import type { WireRequestSnapshot } from "./wire-schema.ts";

export type PrefixPolicy = "strict-append" | "reset-expected";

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

export function checkPrefixTransition(
	prev: WireRequestSnapshot,
	next: WireRequestSnapshot,
	policy: PrefixPolicy,
): PrefixViolation | undefined {
	switch (policy) {
		case "reset-expected":
			return undefined;
		case "strict-append":
			break;
	}
	const systemCount = compareCount(prev, next, "system.count", prev.systemBlocks.length, next.systemBlocks.length);
	if (systemCount !== undefined) return systemCount;
	for (const [index, block] of prev.systemBlocks.entries()) {
		const found = compareBytes(prev, next, `system[${index}]`, block, next.systemBlocks[index] ?? "");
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
