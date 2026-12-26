import { beforeAll, expect, test } from "bun:test";
import { BUILTIN_TOOLS, Settings, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import {
	addSessionToolTopics,
	clearSessionToolTopics,
	removeSessionToolTopic,
	removeSessionToolTopicSource,
	setSessionToolTopicSource,
	type ToolTopicDoc,
	type ToolTopicSession,
	upsertSessionToolTopic,
} from "../src/internal-url.ts";

const OWNER_A = "tests/alpha";
const OWNER_B = "tests/beta";

let settings: Settings;

beforeAll(() => {
	settings = Settings.isolated();
});

async function liveSession(): Promise<ToolSession & ToolTopicSession> {
	const tools = new Map<string, Tool>();
	const session = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
		isToolActive: (name: string) => tools.has(name),
		getToolByName: (name: string) => tools.get(name),
	};
	for (const name of ["read", "grep"] as const) {
		const tool = await BUILTIN_TOOLS[name](session);
		if (tool === null) throw new Error(`omp built no ${name} tool`);
		tools.set(name, tool);
	}
	return session;
}

function doc(tool: string, topic: string, body: string | (() => string)): ToolTopicDoc {
	return { tool, topic, title: topic, when: "in a test", body };
}

async function help(session: ToolSession, url: string): Promise<string> {
	const resource = await InternalUrlRouter.instance().resolve(url, { session });
	return String(resource.content);
}

test("a tool with native topics lists them first, then the added one, and serves every body", async () => {
	const session = await liveSession();
	const nativeSources = await help(session, "help://read/sources");
	expect(await help(session, "help://read")).toBe("help://read/sources\nhelp://read/urls");

	expect(addSessionToolTopics(session, OWNER_A, [doc("read", "extra", "extra body")])).toEqual({
		missingTools: [],
		rejectedTopics: [],
	});

	expect(await help(session, "help://read")).toBe("help://read/sources\nhelp://read/urls\nhelp://read/extra");
	expect(await help(session, "help://read/sources")).toBe(nativeSources);
	expect(await help(session, "help://read/urls")).toContain("://");
	expect(await help(session, "help://read/extra")).toBe("extra body");
});

test("a tool without native topics serves the added one, rendered when it is read", async () => {
	const session = await liveSession();
	await expect(help(session, "help://grep")).rejects.toThrow("has no doc topics");
	let renders = 0;
	addSessionToolTopics(session, OWNER_A, [
		doc("grep", "extra", () => {
			renders += 1;
			return `render ${renders}`;
		}),
	]);
	expect(await help(session, "help://grep")).toBe("help://grep/extra");
	expect(renders).toBe(0);
	expect(await help(session, "help://grep/extra")).toBe("render 1");
});

test("two owners coexist across module copies, and an owner's next call replaces only its own topics", async () => {
	const secondInstance = "../src/internal-url.ts?v=session-topics";
	const copyB: { addSessionToolTopics: typeof addSessionToolTopics } = await import(secondInstance);
	expect(copyB.addSessionToolTopics).not.toBe(addSessionToolTopics);
	const session = await liveSession();
	addSessionToolTopics(session, OWNER_A, [doc("read", "alpha", "first"), doc("grep", "alpha", "grep first")]);
	copyB.addSessionToolTopics(session, OWNER_B, [doc("read", "beta", "beta body")]);

	expect(addSessionToolTopics(session, OWNER_A, [doc("read", "alpha", "second")]).rejectedTopics).toEqual([]);

	expect((await help(session, "help://read")).split("\n").sort()).toEqual([
		"help://read/alpha",
		"help://read/beta",
		"help://read/sources",
		"help://read/urls",
	]);
	expect(await help(session, "help://read/alpha")).toBe("second");
	expect(await help(session, "help://read/beta")).toBe("beta body");
	expect(await help(session, "help://grep")).toBe("");
});

test("a topic name already taken keeps its body and is reported", async () => {
	const session = await liveSession();
	const nativeSources = await help(session, "help://read/sources");
	addSessionToolTopics(session, OWNER_A, [doc("read", "alpha", "alpha body")]);
	expect(addSessionToolTopics(session, OWNER_B, [doc("read", "sources", "hijack"), doc("read", "alpha", "hijack")])).toEqual({
		missingTools: [],
		rejectedTopics: [
			{ tool: "read", topic: "sources" },
			{ tool: "read", topic: "alpha" },
		],
	});
	expect(await help(session, "help://read/sources")).toBe(nativeSources);
	expect(await help(session, "help://read/alpha")).toBe("alpha body");
});

test("a tool the session lacks is reported and the others are still extended", async () => {
	const session = await liveSession();
	expect(addSessionToolTopics(session, OWNER_A, [doc("absent", "extra", "x"), doc("grep", "extra", "grep body")])).toEqual({
		missingTools: ["absent"],
		rejectedTopics: [],
	});
	expect(await help(session, "help://grep/extra")).toBe("grep body");
});

test("another session's tools stay unchanged", async () => {
	const session = await liveSession();
	const other = await liveSession();
	addSessionToolTopics(session, OWNER_A, [doc("read", "extra", "extra body")]);
	expect(await help(other, "help://read")).toBe("help://read/sources\nhelp://read/urls");
});

test("upsertSessionToolTopic writes and updates a single topic in place without disturbing siblings", async () => {
	const session = await liveSession();
	expect(upsertSessionToolTopic(session, OWNER_A, doc("read", "alpha", "v1"))).toEqual({ kind: "written" });
	expect(upsertSessionToolTopic(session, OWNER_A, doc("read", "beta", "b1"))).toEqual({ kind: "written" });
	expect(await help(session, "help://read")).toBe("help://read/sources\nhelp://read/urls\nhelp://read/alpha\nhelp://read/beta");
	expect(await help(session, "help://read/alpha")).toBe("v1");

	expect(upsertSessionToolTopic(session, OWNER_A, doc("read", "alpha", "v2"))).toEqual({ kind: "written" });
	expect(await help(session, "help://read")).toBe("help://read/sources\nhelp://read/urls\nhelp://read/alpha\nhelp://read/beta");
	expect(await help(session, "help://read/alpha")).toBe("v2");
	expect(await help(session, "help://read/beta")).toBe("b1");

	expect(upsertSessionToolTopic(session, OWNER_A, doc("absent", "alpha", "x"))).toEqual({ kind: "missing-tool", tool: "absent" });
});

test("removeSessionToolTopic and clearSessionToolTopics remove only the owner's topics", async () => {
	const session = await liveSession();
	upsertSessionToolTopic(session, OWNER_A, doc("read", "alpha", "a1"));
	upsertSessionToolTopic(session, OWNER_A, doc("read", "beta", "b1"));
	upsertSessionToolTopic(session, OWNER_A, doc("grep", "only", "g1"));
	upsertSessionToolTopic(session, OWNER_B, doc("read", "other", "o1"));

	expect(removeSessionToolTopic(session, OWNER_A, "read", "alpha")).toBe(true);
	expect(removeSessionToolTopic(session, OWNER_A, "read", "alpha")).toBe(false);
	expect(await help(session, "help://read")).toBe("help://read/sources\nhelp://read/urls\nhelp://read/beta\nhelp://read/other");
	await expect(help(session, "help://read/alpha")).rejects.toThrow("Unknown topic 'alpha'");

	clearSessionToolTopics(session, OWNER_A, "read");
	expect(await help(session, "help://read")).toBe("help://read/sources\nhelp://read/urls\nhelp://read/other");
	expect(await help(session, "help://grep/only")).toBe("g1");

	clearSessionToolTopics(session, OWNER_A);
	expect(await help(session, "help://grep")).toBe("");
	await expect(help(session, "help://grep/only")).rejects.toThrow("Unknown topic 'only'");
	expect(await help(session, "help://read/other")).toBe("o1");
});

test("setSessionToolTopicSource exposes a live key set lazily and reflects additions and removals immediately", async () => {
	const session = await liveSession();
	const entries = new Map<string, string>([["models", "initial models"]]);
	let bodyRenders = 0;

	expect(
		setSessionToolTopicSource(session, OWNER_A, {
			tool: "grep",
			topics: () => {
				const out: Record<string, () => string> = {};
				for (const [key, value] of entries) {
					out[key] = () => {
						bodyRenders += 1;
						return value;
					};
				}
				return out;
			},
		}),
	).toEqual({ kind: "registered" });

	expect(await help(session, "help://grep")).toBe("help://grep/models");
	expect(bodyRenders).toBe(0);
	expect(await help(session, "help://grep/models")).toBe("initial models");
	expect(bodyRenders).toBe(1);

	entries.set("models", "updated models");
	entries.set("model-sonnet", "sonnet notes");
	expect(await help(session, "help://grep")).toBe("help://grep/models\nhelp://grep/model-sonnet");
	expect(await help(session, "help://grep/models")).toBe("updated models");
	expect(await help(session, "help://grep/model-sonnet")).toBe("sonnet notes");

	entries.delete("model-sonnet");
	expect(await help(session, "help://grep")).toBe("help://grep/models");
	await expect(help(session, "help://grep/model-sonnet")).rejects.toThrow("Unknown topic 'model-sonnet'");

	expect(removeSessionToolTopicSource(session, OWNER_A, "grep")).toBe(true);
	expect(removeSessionToolTopicSource(session, OWNER_A, "grep")).toBe(false);
	expect(await help(session, "help://grep")).toBe("");
	expect(setSessionToolTopicSource(session, OWNER_A, { tool: "absent", topics: () => ({}) })).toEqual({
		kind: "missing-tool",
		tool: "absent",
	});
});

test("runtime upsert and dynamic sources enforce conflict isolation across module copies and sessions", async () => {
	const secondInstance = "../src/internal-url.ts?v=runtime-dynamic-topics";
	const copyB: {
		upsertSessionToolTopic: typeof upsertSessionToolTopic;
		setSessionToolTopicSource: typeof setSessionToolTopicSource;
	} = await import(secondInstance);
	expect(copyB.upsertSessionToolTopic).not.toBe(upsertSessionToolTopic);

	const session = await liveSession();
	const otherSession = await liveSession();
	const nativeSources = await help(session, "help://read/sources");

	expect(upsertSessionToolTopic(session, OWNER_A, doc("read", "sources", "hijack"))).toEqual({
		kind: "rejected",
		tool: "read",
		topic: "sources",
	});
	expect(upsertSessionToolTopic(session, OWNER_A, doc("read", "owned", "owner-a"))).toEqual({ kind: "written" });
	expect(copyB.upsertSessionToolTopic(session, OWNER_B, doc("read", "owned", "owner-b"))).toEqual({
		kind: "rejected",
		tool: "read",
		topic: "owned",
	});

	copyB.setSessionToolTopicSource(session, OWNER_B, {
		tool: "read",
		topics: () => ({ sources: "hijack-native", owned: "hijack-static", live: "from-b" }),
	});

	expect(upsertSessionToolTopic(session, OWNER_A, doc("read", "live", "hijack-dynamic"))).toEqual({
		kind: "rejected",
		tool: "read",
		topic: "live",
	});

	expect(await help(session, "help://read/sources")).toBe(nativeSources);
	expect(await help(session, "help://read/owned")).toBe("owner-a");
	expect(await help(session, "help://read/live")).toBe("from-b");
	expect(await help(otherSession, "help://read")).toBe("help://read/sources\nhelp://read/urls");
});
