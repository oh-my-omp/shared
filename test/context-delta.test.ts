import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionEntry, CustomMessageEntry, ExtensionContext, SessionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent";
import { createDeltaStream, type Delta, inMessages } from "../src/context-delta.ts";

const SOURCE = "probe/delta";
const BODY_ONE = "first body";
const BODY_TWO = "second body";

const text = (body: string): Delta => ({ kind: "text", body });

function block(source: string, inner: string): string {
	return `<system-reminder source="${source}">\n${inner}\n</system-reminder>`;
}

function firstBlock(source: string, body: string): string {
	return block(source, body);
}

function supersedeBlock(source: string, body: string): string {
	return block(source, `This reminder supersedes every earlier reminder from ${source}; only this one applies.\n\n${body}`);
}

function retractionBlock(source: string): string {
	return block(source, `The earlier reminders from ${source} no longer apply.`);
}

let ids = 0;

function base(parentId: string | null): { id: string; parentId: string | null; timestamp: string } {
	ids += 1;
	return { id: `e${ids}`, parentId, timestamp: "2026-11-19T00:00:00.000Z" };
}

function userEntry(parentId: string | null, content: string): SessionMessageEntry {
	const message: AgentMessage = { role: "user", content, timestamp: 0 };
	return { ...base(parentId), type: "message", message };
}

function developerEntry(parentId: string | null, content: string): SessionMessageEntry {
	const message: AgentMessage = { role: "developer", content, attribution: "agent", timestamp: 0 };
	return { ...base(parentId), type: "message", message };
}

function customEntry(parentId: string | null, source: string, content: string): CustomMessageEntry {
	return { ...base(parentId), type: "custom_message", customType: source, content, display: false, attribution: "agent" };
}

function compactionEntry(parentId: string | null, firstKeptEntryId: string): CompactionEntry {
	return { ...base(parentId), type: "compaction", summary: "summary", firstKeptEntryId, tokensBefore: 100 };
}

function remoteCompactionEntry(parentId: string, replayThroughId: string): CompactionEntry {
	return {
		...base(parentId),
		type: "compaction",
		summary: "remote summary",
		firstKeptEntryId: "",
		providerReplayThroughEntryId: replayThroughId,
		tokensBefore: 100,
		preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
	};
}

type Reads = { entries: number };

function contextOf(chain: SessionEntry[], model?: { provider: string; api: string }, reads: Reads = { entries: 0 }): ExtensionContext {
	const sessionManager = {
		getLeafId: () => chain.at(-1)?.id ?? null,
		getEntry: (id: string) => chain.find((entry) => entry.id === id),
		getEntries: () => {
			reads.entries += 1;
			return [...chain];
		},
	};
	return { sessionManager, model } as unknown as ExtensionContext;
}

describe("atPrompt", () => {
	test("first delivery renders one block with the given source", () => {
		const stream = createDeltaStream(SOURCE);
		const ctx = contextOf([userEntry(null, "hi")]);
		const result = stream.atPrompt(ctx, text(BODY_ONE));
		expect(result).toEqual({
			message: { customType: SOURCE, content: firstBlock(SOURCE, BODY_ONE), display: false, attribution: "agent" },
		});
	});

	test("a changed body supersedes, and the new body becomes the effective one", () => {
		const stream = createDeltaStream(SOURCE);
		const user = userEntry(null, "hi");
		const first = customEntry(user.id, SOURCE, firstBlock(SOURCE, BODY_ONE));
		const result = stream.atPrompt(contextOf([user, first]), text(BODY_TWO));
		expect(result?.message.content).toBe(supersedeBlock(SOURCE, BODY_TWO));
		const second = customEntry(first.id, SOURCE, result?.message.content ?? "");
		expect(stream.atPrompt(contextOf([user, first, second]), text(BODY_TWO))).toBeUndefined();
	});

	test("a body is delivered again after a retraction, marked as superseding", () => {
		const stream = createDeltaStream(SOURCE);
		const user = userEntry(null, "hi");
		const retraction = customEntry(user.id, SOURCE, retractionBlock(SOURCE));
		const result = stream.atPrompt(contextOf([user, retraction]), text(BODY_TWO));
		expect(result?.message.content).toBe(supersedeBlock(SOURCE, BODY_TWO));
	});

	test("a carrier behind a remote compaction the current model cannot replay is still in context", () => {
		const stream = createDeltaStream(SOURCE);
		const carrier = customEntry(null, SOURCE, firstBlock(SOURCE, BODY_ONE));
		const replayed = userEntry(carrier.id, "replayed through here");
		const chain = [carrier, replayed, remoteCompactionEntry(replayed.id, replayed.id)];
		expect(stream.atPrompt(contextOf(chain, { provider: "anthropic", api: "anthropic-messages" }), text(BODY_ONE))).toBeUndefined();
	});

	test("the same carrier is delivered again for a model that replays the remote compaction", () => {
		const stream = createDeltaStream(SOURCE);
		const carrier = customEntry(null, SOURCE, firstBlock(SOURCE, BODY_ONE));
		const replayed = userEntry(carrier.id, "replayed through here");
		const chain = [carrier, replayed, remoteCompactionEntry(replayed.id, replayed.id)];
		const result = stream.atPrompt(contextOf(chain, { provider: "openai", api: "openai-responses" }), text(BODY_ONE));
		expect(result?.message.content).toBe(firstBlock(SOURCE, BODY_ONE));
	});

	test("reads the session on every call instead of the baseline afterTools cached for the turn", () => {
		const stream = createDeltaStream(SOURCE);
		const reads = { entries: 0 };
		const user = userEntry(null, "hi");
		const persisted = developerEntry(user.id, firstBlock(SOURCE, BODY_ONE));
		const chain: SessionEntry[] = [user, persisted];
		const ctx = contextOf(chain, undefined, reads);
		expect(stream.afterTools(ctx, text(BODY_ONE))).toBeUndefined();
		chain.push(customEntry(persisted.id, SOURCE, supersedeBlock(SOURCE, BODY_TWO)));
		expect(stream.atPrompt(ctx, text(BODY_TWO))).toBeUndefined();
		expect(stream.atPrompt(ctx, text(BODY_ONE))).toEqual({
			message: { customType: SOURCE, content: supersedeBlock(SOURCE, BODY_ONE), display: false, attribution: "agent" },
		});
		expect(reads.entries).toBe(3);
	});

	test("a carrier inside the compaction's kept tail is still the effective delta", () => {
		const stream = createDeltaStream(SOURCE);
		const dropped = userEntry(null, "old");
		const kept = customEntry(dropped.id, SOURCE, firstBlock(SOURCE, BODY_ONE));
		const compaction = compactionEntry(kept.id, kept.id);
		expect(stream.atPrompt(contextOf([dropped, kept, compaction]), text(BODY_ONE))).toBeUndefined();
	});

	test("liveMessages overrides session context lookup for suppression, superseding, and retraction", () => {
		const stream = createDeltaStream(SOURCE);
		const reads = { entries: 0 };
		const ctx = contextOf([userEntry(null, "hi")], undefined, reads);
		const liveInitial: AgentMessage[] = [
			{ role: "user", content: "hi", timestamp: 0 },
			{ role: "custom", customType: SOURCE, content: firstBlock(SOURCE, BODY_ONE), display: false, attribution: "agent", timestamp: 1 },
		];
		expect(stream.atPrompt(ctx, text(BODY_ONE), liveInitial)).toBeUndefined();
		expect(stream.atPrompt(ctx, text(BODY_TWO), liveInitial)?.message.content).toBe(supersedeBlock(SOURCE, BODY_TWO));
		expect(stream.atPrompt(ctx, { kind: "none" }, liveInitial)?.message.content).toBe(retractionBlock(SOURCE));
		const liveRetracted: AgentMessage[] = [
			...liveInitial,
			{ role: "custom", customType: SOURCE, content: retractionBlock(SOURCE), display: false, attribution: "agent", timestamp: 2 },
		];
		expect(stream.atPrompt(ctx, { kind: "none" }, liveRetracted)).toBeUndefined();
		expect(reads.entries).toBe(0);
	});
});

describe("inMessages", () => {
	test("tracks absent, text, and retracted states while ignoring non-agent developer messages", () => {
		expect(inMessages([{ role: "user", content: "hi", timestamp: 0 }], SOURCE)).toEqual({ kind: "absent" });
		const userAttributedDev: AgentMessage = {
			role: "developer",
			content: firstBlock(SOURCE, BODY_ONE),
			attribution: "user",
			timestamp: 1,
		};
		expect(inMessages([userAttributedDev], SOURCE)).toEqual({ kind: "absent" });
		const agentDev: AgentMessage = {
			role: "developer",
			content: firstBlock(SOURCE, BODY_ONE),
			attribution: "agent",
			timestamp: 2,
		};
		expect(inMessages([agentDev], SOURCE)).toEqual({ kind: "text", body: BODY_ONE });
		const customSupersede: AgentMessage = {
			role: "custom",
			customType: "omomp.shared.compact-handoff",
			content: supersedeBlock(SOURCE, BODY_TWO),
			display: false,
			attribution: "agent",
			timestamp: 3,
		};
		expect(inMessages([agentDev, customSupersede], SOURCE)).toEqual({ kind: "text", body: BODY_TWO });
		const customRetract: AgentMessage = {
			role: "custom",
			customType: SOURCE,
			content: retractionBlock(SOURCE),
			display: false,
			attribution: "agent",
			timestamp: 4,
		};
		expect(inMessages([agentDev, customSupersede, customRetract], SOURCE)).toEqual({ kind: "retracted" });
	});
});

describe("afterTools", () => {
	test("first delivery renders one block as additionalContext", () => {
		const stream = createDeltaStream(SOURCE);
		const result = stream.afterTools(contextOf([userEntry(null, "hi")]), text(BODY_ONE));
		expect(result).toEqual({ additionalContext: firstBlock(SOURCE, BODY_ONE) });
	});

	test("a changed body supersedes", () => {
		const stream = createDeltaStream(SOURCE);
		const user = userEntry(null, "hi");
		const persisted = developerEntry(user.id, firstBlock(SOURCE, BODY_ONE));
		const result = stream.afterTools(contextOf([user, persisted]), text(BODY_TWO));
		expect(result?.additionalContext).toBe(supersedeBlock(SOURCE, BODY_TWO));
	});

	test("an unchanged delta reads the session once per turn", () => {
		const stream = createDeltaStream(SOURCE);
		const reads = { entries: 0 };
		const user = userEntry(null, "hi");
		const ctx = contextOf([user, developerEntry(user.id, firstBlock(SOURCE, BODY_ONE))], undefined, reads);
		expect(stream.afterTools(ctx, text(BODY_ONE))).toBeUndefined();
		expect(stream.afterTools(ctx, text(BODY_ONE))).toBeUndefined();
		expect(stream.afterTools(ctx, text(BODY_ONE))).toBeUndefined();
		expect(reads.entries).toBe(1);
	});

	const changes: readonly { name: string; persisted: string | undefined; unchanged: Delta; changed: Delta; rendered: string }[] = [
		{
			name: "a new body",
			persisted: undefined,
			unchanged: { kind: "none" },
			changed: text(BODY_ONE),
			rendered: firstBlock(SOURCE, BODY_ONE),
		},
		{
			name: "a changed body",
			persisted: firstBlock(SOURCE, BODY_ONE),
			unchanged: text(BODY_ONE),
			changed: text(BODY_TWO),
			rendered: supersedeBlock(SOURCE, BODY_TWO),
		},
		{
			name: "a retraction",
			persisted: firstBlock(SOURCE, BODY_ONE),
			unchanged: text(BODY_ONE),
			changed: { kind: "none" },
			rendered: retractionBlock(SOURCE),
		},
	];

	for (const change of changes) {
		test(`${change.name} after an unchanged delta renders from the turn's baseline and then repeats nothing`, () => {
			const stream = createDeltaStream(SOURCE);
			const reads = { entries: 0 };
			const user = userEntry(null, "hi");
			const chain = change.persisted === undefined ? [user] : [user, developerEntry(user.id, change.persisted)];
			const ctx = contextOf(chain, undefined, reads);
			expect(stream.afterTools(ctx, change.unchanged)).toBeUndefined();
			expect(stream.afterTools(ctx, change.changed)).toEqual({ additionalContext: change.rendered });
			expect(stream.afterTools(ctx, change.changed)).toBeUndefined();
			expect(reads.entries).toBe(1);
		});
	}

	test("a new turn reads the session again and sees the blocks persisted since", () => {
		const stream = createDeltaStream(SOURCE);
		const reads = { entries: 0 };
		const user = userEntry(null, "hi");
		const persisted = developerEntry(user.id, firstBlock(SOURCE, BODY_ONE));
		const chain: SessionEntry[] = [user, persisted];
		const ctx = contextOf(chain, undefined, reads);
		expect(stream.afterTools(ctx, text(BODY_ONE))).toBeUndefined();
		chain.push(developerEntry(persisted.id, supersedeBlock(SOURCE, BODY_TWO)));
		stream.turnStarted();
		expect(stream.afterTools(ctx, text(BODY_TWO))).toBeUndefined();
		expect(reads.entries).toBe(2);
	});
});
