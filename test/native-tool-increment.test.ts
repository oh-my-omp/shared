import { beforeAll, expect, test } from "bun:test";
import { z } from "@oh-my-pi/omptype/zod";
import { BUILTIN_TOOLS, type ExtensionContext, Settings, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { stubExtensionContext } from "../src/host-stub.ts";
import { addSessionToolTopics, type ToolTopicSession } from "../src/internal-url.ts";
import { nativeToolIncrement, omompTool, TOPIC_INDEX_HEADER } from "../src/tool-entry.ts";

const CALL_FIELDS = z.object({
	path: z.string().describe("path"),
	mode: z.string().optional().describe("mode"),
});

const OWNER_A = "tests/alpha";
const OWNER_B = "tests/beta";

let settings: Settings;

beforeAll(() => {
	settings = Settings.isolated();
});

type LiveSession = ToolSession & ToolTopicSession & { register(loadOrder: number, definition: object): void };

async function liveSession(): Promise<LiveSession> {
	const tools = new Map<string, Tool>();
	const registrants = new Map<string, number>();
	const session = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
		isToolActive: (name: string) => tools.has(name),
		getToolByName: (name: string) => tools.get(name),
		register: (loadOrder: number, definition: object) => {
			const tool: Tool = Object.create(definition);
			if (loadOrder < (registrants.get(tool.name) ?? 0)) return;
			registrants.set(tool.name, loadOrder);
			tools.set(tool.name, wrapToolWithMetaNotice(tool));
		},
	};
	for (const name of ["read", "edit", "grep"] as const) {
		const tool = await BUILTIN_TOOLS[name](session);
		if (tool === null) throw new Error(`omp built no ${name} tool`);
		tools.set(name, wrapToolWithMetaNotice(tool));
	}
	return session;
}

function nativeRun(): { ctx: ExtensionContext; calls: Record<string, unknown>[] } {
	const calls: Record<string, unknown>[] = [];
	const ctx = stubExtensionContext({
		invokeTool: async (params: Record<string, unknown>) => {
			calls.push(params);
			return { content: [{ type: "text", text: "native" }] };
		},
	});
	return { ctx, calls };
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }] };
}

test("an increment of one field keeps every other field of the native tool, streaming aside", async () => {
	const session = await liveSession();
	const native = session.getToolByName("edit");
	const copy = nativeToolIncrement(session, OWNER_A, "edit", { label: "Changed" });
	expect(copy.label).toBe("Changed");
	expect(copy.description).toBe(String(native?.description));
	expect(copy.description.length).toBeGreaterThan(100);
	const approvalOf = (tool: unknown) => Reflect.get(Object(tool), "approval")({ path: "a.ts" });
	expect(approvalOf(copy)).toEqual(approvalOf(native));
	for (const field of ["name", "parameters", "loadMode", "strict", "lenientArgValidation", "intent", "summary"]) {
		expect([field, Reflect.get(copy, field)]).toEqual([field, Reflect.get(native ?? {}, field)]);
	}
	expect(Reflect.get(native ?? {}, "openArgStream")).toBeFunction();
	expect(Reflect.get(copy, "openArgStream")).toBeUndefined();
	expect(Reflect.get(copy, "speculation")).toBeUndefined();
});

test("without an execute, a call goes to the built-in tool with its arguments unchanged", async () => {
	const session = await liveSession();
	const copy = nativeToolIncrement(session, OWNER_A, "read", { label: "Changed" });
	const { ctx, calls } = nativeRun();
	expect(await copy.execute("call-1", { path: "a", extra: "" }, undefined, undefined, ctx)).toEqual(text("native"));
	expect(calls).toEqual([{ path: "a", extra: "" }]);
});

test("an execute handles its own calls and passes the rest on; its parameters drop empty values", async () => {
	const session = await liveSession();
	const copy = nativeToolIncrement(session, OWNER_A, "read", {
		parameters: CALL_FIELDS,
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			if (params.mode !== undefined) return text(`own ${params.mode}`);
			if (ctx.invokeTool === undefined) throw new Error("no built-in tool");
			return ctx.invokeTool(params);
		},
	});
	const { ctx, calls } = nativeRun();
	expect(await copy.execute("call-1", { path: "a", mode: "x" }, undefined, undefined, ctx)).toEqual(text("own x"));
	expect(await copy.execute("call-2", { path: "a", mode: " " }, undefined, undefined, ctx)).toEqual(text("native"));
	expect(calls).toEqual([{ path: "a" }]);
});

test("a second owner's execute is refused, naming the tool and both owners; its other increments reach the first execute", async () => {
	const session = await liveSession();
	const execute = async () => text("alpha");
	nativeToolIncrement(session, OWNER_A, "read", { execute });
	expect(() => nativeToolIncrement(session, OWNER_B, "read", { execute })).toThrow(
		`nativeToolIncrement(read): ${OWNER_B} declares execute, and ${OWNER_A} already runs this tool in the session`,
	);
	expect(() => nativeToolIncrement(session, OWNER_A, "read", { execute })).not.toThrow();
	const labelled = nativeToolIncrement(session, OWNER_B, "read", { label: "Beta" });
	const { ctx, calls } = nativeRun();
	expect(await labelled.execute("call-1", { path: "a" }, undefined, undefined, ctx)).toEqual(text("alpha"));
	expect(calls).toEqual([]);
	const other = await liveSession();
	expect(() => nativeToolIncrement(other, OWNER_B, "read", { execute })).not.toThrow();
});

test("a later owner's increment keeps the earlier one's fields, and its parameters still check every call", async () => {
	const session = await liveSession();
	nativeToolIncrement(session, OWNER_A, "read", { parameters: CALL_FIELDS, docTopics: () => ({ alpha: "alpha body" }) });
	const labelled = nativeToolIncrement(session, OWNER_B, "read", { label: "Beta", docTopics: () => ({ beta: "beta body" }) });
	expect(labelled.label).toBe("Beta");
	expect(Reflect.get(labelled, "parameters")).toBe(CALL_FIELDS);
	expect(Object.keys(Reflect.get(labelled, "docTopics")())).toEqual(["sources", "urls", "alpha", "beta"]);
	const { ctx, calls } = nativeRun();
	await labelled.execute("call-1", { path: "a", mode: "" }, undefined, undefined, ctx);
	expect(calls).toEqual([{ path: "a" }]);
	await expect(labelled.execute("call-2", { mode: "x" }, undefined, undefined, ctx)).rejects.toThrow("path");
	expect(calls).toHaveLength(1);
});

test("omp caps a large result of the increment's own execute, as it does for any other tool", async () => {
	const session = await liveSession();
	const large = "x\n".repeat(200_000);
	const execute = async () => text(large);
	const context = { sessionManager: SessionManager.inMemory(process.cwd()), settings };
	const size = async (definition: object): Promise<number> => {
		const tool = wrapToolWithMetaNotice(Object(definition));
		return JSON.stringify((await tool.execute("call-1", { path: "a" }, undefined, undefined, context)).content).length;
	};
	const copied = await size(nativeToolIncrement(session, OWNER_A, "read", { execute }));
	expect(copied).toBeLessThan(large.length / 2);
	expect(copied).toBe(await size(omompTool({ name: "read", label: "Own", description: "Own.", parameters: CALL_FIELDS, execute })));
});

test("topics of the increment follow the native ones, before the added ones, and its description lists only its own", async () => {
	const session = await liveSession();
	addSessionToolTopics(session, OWNER_B, [{ tool: "read", topic: "added", title: "Added", when: "in a test", body: "added body" }]);
	const description = `Short.\n\n${TOPIC_INDEX_HEADER}\n- \`help://read/own\` — before a test\n- \`help://read/sources\` — never`;
	const copy = nativeToolIncrement(session, OWNER_A, "read", {
		description,
		docTopics: () => ({ own: "own body", sources: "hijack" }),
	} as const);
	expect(() => copy.description).not.toThrow();
	const topics = Reflect.get(copy, "docTopics").call(copy);
	expect(Object.keys(topics)).toEqual(["sources", "urls", "own", "added"]);
	expect(topics.own).toBe("own body");
	expect(topics.sources).not.toBe("hijack");
});

test("topics added to a registered copy survive the next owner's increment, until their owner withdraws them", async () => {
	const session = await liveSession();
	const names = () => Object.keys(session.getToolByName("read")?.docTopics?.() ?? {}).sort();
	session.register(1, nativeToolIncrement(session, OWNER_A, "read", { docTopics: () => ({ alpha: "alpha body" }) }));
	addSessionToolTopics(session, "tests/topics", [{ tool: "read", topic: "added", title: "Added", when: "in a test", body: "added body" }]);
	session.register(2, nativeToolIncrement(session, OWNER_B, "read", { docTopics: () => ({ beta: "beta body" }) }));
	expect(names()).toEqual(["added", "alpha", "beta", "sources", "urls"]);
	addSessionToolTopics(session, "tests/topics", []);
	expect(names()).toEqual(["alpha", "beta", "sources", "urls"]);
});

test("an owner's new topics replace its earlier ones, though another owner's copy stays the live tool", async () => {
	const session = await liveSession();
	const topics = () => session.getToolByName("read")?.docTopics?.() ?? {};
	const declare = (own: Record<string, string>) => {
		session.register(1, nativeToolIncrement(session, OWNER_A, "read", { docTopics: () => own }));
		session.register(2, nativeToolIncrement(session, OWNER_B, "read", { docTopics: () => ({ beta: "beta body" }) }));
		addSessionToolTopics(session, "tests/topics", [
			{ tool: "read", topic: "added", title: "Added", when: "in a test", body: "added body" },
		]);
	};
	declare({ alpha: "first" });
	declare({ renamed: "other" });
	expect(Object.keys(topics()).sort()).toEqual(["added", "beta", "renamed", "sources", "urls"]);
	declare({ alpha: "second" });
	expect(Object.keys(topics()).sort()).toEqual(["added", "alpha", "beta", "sources", "urls"]);
	expect(topics().alpha).toBe("second");
});

test("a copy registered again as it was still serves the topics added since it was made", async () => {
	const session = await liveSession();
	const copy = nativeToolIncrement(session, OWNER_A, "read", { label: "Alpha" });
	session.register(1, copy);
	addSessionToolTopics(session, "tests/topics", [{ tool: "read", topic: "added", title: "Added", when: "in a test", body: "added body" }]);
	session.register(1, copy);
	expect(Object.keys(session.getToolByName("read")?.docTopics?.() ?? {})).toEqual(["sources", "urls", "added"]);
	addSessionToolTopics(session, "tests/topics", []);
	expect(Object.keys(session.getToolByName("read")?.docTopics?.() ?? {})).toEqual(["sources", "urls"]);
});

test("topics an owner first declares later appear on the live copy, which has none until then", async () => {
	const session = await liveSession();
	const topics = () => session.getToolByName("grep")?.docTopics?.();
	session.register(1, nativeToolIncrement(session, OWNER_A, "grep", { label: "Alpha" }));
	session.register(2, nativeToolIncrement(session, OWNER_B, "grep", { label: "Beta" }));
	expect(topics()).toBeUndefined();
	session.register(1, nativeToolIncrement(session, OWNER_A, "grep", { docTopics: () => ({ alpha: "alpha body" }) }));
	expect(topics()).toEqual({ alpha: "alpha body" });
});

test("a description that breaks the omompTool rules, and a tool the session lacks, are refused", async () => {
	const session = await liveSession();
	expect(() => nativeToolIncrement(session, OWNER_A, "read", { description: "x".repeat(100) })).toThrow(
		"the description body is 100 characters",
	);
	expect(() => nativeToolIncrement(session, OWNER_A, "absent", {})).toThrow("the session has no tool of this name");
});
