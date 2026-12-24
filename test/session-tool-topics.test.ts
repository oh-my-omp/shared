import { beforeAll, expect, test } from "bun:test";
import { BUILTIN_TOOLS, Settings, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { addSessionToolTopics, type ToolTopicDoc, type ToolTopicSession } from "../src/internal-url.ts";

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
