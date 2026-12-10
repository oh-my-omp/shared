import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { AuthStorage, completeSimple } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	modelsYaml,
	type OmpRunSpec,
	prefixViolations,
	runOmpRpc,
	SCRIPTED_PROVIDER,
	type ScriptedProvider,
	startScriptedProvider,
	UNSCRIPTED_TEXT,
	wireMessage,
} from "../src/omp-trace.ts";

const scratch = mkdtempSync("/tmp/omp-trace-test-");
const providers: ScriptedProvider[] = [];

afterAll(async () => {
	for (const provider of providers) await provider.stop();
	rmSync(scratch, { recursive: true, force: true });
});

function started(provider: ScriptedProvider): ScriptedProvider {
	providers.push(provider);
	return provider;
}

async function hostModels(provider: ScriptedProvider): Promise<ModelRegistry> {
	const dir = mkdtempSync(path.join(scratch, "models-"));
	const file = path.join(dir, "models.yml");
	writeFileSync(file, modelsYaml(provider.baseUrl, [{ id: "main", reasoning: true }, { id: "aux" }]));
	return new ModelRegistry(await AuthStorage.create(path.join(dir, "agent.db")), file, { settings: Settings.isolated() });
}

async function ask(registry: ModelRegistry, id: string, text: string) {
	const model = registry.find(SCRIPTED_PROVIDER, id);
	if (model === undefined) throw new Error(`the host registry has no ${SCRIPTED_PROVIDER}/${id}`);
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error(auth.error);
	return completeSimple(
		model,
		{ messages: [{ role: "user", content: text, timestamp: 0 }] },
		{ apiKey: auth.apiKey, headers: auth.headers, reasoning: model.thinking?.efforts[0] },
	);
}

describe("startScriptedProvider", () => {
	test("the host registry accepts modelsYaml, and each model streams its own turns as text, thinking and tool calls the host decodes", async () => {
		const provider = started(
			startScriptedProvider({
				kind: "by-model",
				turns: {
					main: [
						{ thinking: "weigh the notes", text: "reading", calls: [{ name: "read", arguments: { path: "notes.txt", limit: 2 } }] },
						{ text: "main done" },
					],
					aux: [{ text: "aux answer" }],
				},
			}),
		);
		const registry = await hostModels(provider);
		const first = await ask(registry, "main", "first");
		const aux = await ask(registry, "aux", "side");
		const second = await ask(registry, "main", "second");
		const unscripted = await ask(registry, "main", "third");
		expect(first.stopReason).toBe("toolUse");
		expect(
			first.content.map((block) =>
				block.type === "thinking"
					? ["thinking", block.thinking]
					: block.type === "text"
						? ["text", block.text]
						: block.type === "toolCall"
							? ["toolCall", block.id, block.name, block.arguments]
							: [block.type],
			),
		).toEqual([
			["thinking", "weigh the notes"],
			["text", "reading"],
			["toolCall", "call_1_0", "read", { path: "notes.txt", limit: 2 }],
		]);
		expect([aux, second, unscripted].map((message) => [message.stopReason, message.content])).toEqual([
			["stop", [{ type: "text", text: "aux answer" }]],
			["stop", [{ type: "text", text: "main done" }]],
			["stop", [{ type: "text", text: UNSCRIPTED_TEXT }]],
		]);
		expect(provider.requests.map((request) => [request.index, request.model, request.stream, request.reply.kind])).toEqual([
			[1, "main", true, "scripted"],
			[2, "aux", true, "scripted"],
			[3, "main", true, "scripted"],
			[4, "main", true, "unscripted"],
		]);
		expect(provider.requests.map((request) => request.messages.map((message) => wireMessage(message)?.text))).toEqual([
			["first"],
			["side"],
			["second"],
			["third"],
		]);
		expect(JSON.parse(provider.requests[0]?.body ?? "{}").model).toBe("main");
	});

	test("a dynamic script answers from each request, and a request it leaves unanswered gets the unscripted reply", async () => {
		const provider = started(
			startScriptedProvider({
				kind: "dynamic",
				reply: (request) =>
					request.messages.some((message) => wireMessage(message)?.text === "use the tool")
						? { calls: [{ name: request.toolNames[0] ?? "none", arguments: {} }] }
						: undefined,
			}),
		);
		const call = await fetch(`${provider.baseUrl}/chat/completions`, {
			method: "POST",
			body: JSON.stringify({
				model: "main",
				messages: [{ role: "user", content: "use the tool" }],
				tools: [{ type: "function", function: { name: "probe", parameters: {} } }],
			}),
		});
		const plain = await fetch(`${provider.baseUrl}/chat/completions`, {
			method: "POST",
			body: JSON.stringify({ model: "main", messages: [{ role: "user", content: "just talk" }] }),
		});
		const Completion = z.object({
			choices: z.array(
				z.object({
					message: z.object({
						content: z.string(),
						tool_calls: z
							.array(z.object({ id: z.string(), type: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) }))
							.optional(),
					}),
					finish_reason: z.string(),
				}),
			),
		});
		const [called, talked] = [Completion.parse(await call.json()).choices[0], Completion.parse(await plain.json()).choices[0]];
		expect([called?.finish_reason, called?.message.tool_calls]).toEqual([
			"tool_calls",
			[{ id: "call_1_0", type: "function", function: { name: "probe", arguments: "{}" } }],
		]);
		expect([talked?.finish_reason, talked?.message.content]).toEqual(["stop", UNSCRIPTED_TEXT]);
		expect(provider.requests.map((request) => [request.stream, request.toolNames, request.reply])).toEqual([
			[false, ["probe"], { kind: "scripted", turn: { calls: [{ name: "probe", arguments: {} }] } }],
			[false, [], { kind: "unscripted" }],
		]);
	});

	test("the observe endpoint records each posted record, and other paths are not served", async () => {
		const provider = started(startScriptedProvider({ kind: "by-model", turns: {} }));
		const observed = await fetch(provider.observeUrl, { method: "POST", body: JSON.stringify({ event: "compacted", n: 1 }) });
		const stray = await fetch(`${provider.baseUrl}/responses`, { method: "POST", body: "{}" });
		const read = await fetch(`${provider.baseUrl}/chat/completions`);
		expect([observed.status, stray.status, read.status]).toEqual([204, 404, 404]);
		expect(provider.observations).toEqual([{ event: "compacted", n: 1 }]);
		expect(provider.requests).toEqual([]);
	});
});

const FAKE_OMP = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";
const recordFile = process.env.FAKE_OMP_RECORD ?? "";
const record = {
	argv: process.argv.slice(2),
	cwd: process.cwd(),
	env: Object.fromEntries(["HOME", "PI_CODING_AGENT_DIR", "OMP_DAEMON_DIR", "OMOMP_LANG", "FAKE_EXTRA"].map((key) => [key, process.env[key]])),
	models: readFileSync(path.join(agentDir, "models.yml"), "utf8"),
	config: JSON.parse(readFileSync(path.join(agentDir, "config.yml"), "utf8")),
	agents: existsSync(path.join(agentDir, "agents", "helper.md")) ? readFileSync(path.join(agentDir, "agents", "helper.md"), "utf8") : null,
	prompts: [],
};
const save = () => writeFileSync(recordFile, JSON.stringify(record));
const out = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
save();
if (process.env.FAKE_MODE !== "silent") {
	process.stdout.write("starting up\\n");
	out({ type: "ready" });
}
for await (const line of console) {
	if (line.trim() === "") continue;
	const command = JSON.parse(line);
	const marker = path.join(process.cwd(), "before.txt");
	record.prompts.push({ id: command.id, message: command.message, before: existsSync(marker) ? readFileSync(marker, "utf8") : null });
	save();
	if (command.message === "stall") continue;
	if (command.message === "chunked") {
		const bytes = Buffer.from(JSON.stringify({ type: "echo", id: command.id, payload: "x".repeat(5000) }), "utf8");
		const parts = [bytes.subarray(0, 2000), bytes.subarray(2000)];
		parts.forEach((part, index) => out({ type: "rpc_chunk", chunkId: "c1", index, count: parts.length, byteLength: bytes.length, data: part.toString("base64") }));
	}
	out({ type: "prompt_result", id: command.id, status: "completed" });
	if (command.message === "late") setTimeout(() => out({ type: "late_done", id: command.id }), 100);
}
process.exit(0);
`;

const RecordSchema = z.object({
	argv: z.array(z.string()),
	cwd: z.string(),
	env: z.object({
		HOME: z.string(),
		PI_CODING_AGENT_DIR: z.string(),
		OMP_DAEMON_DIR: z.string(),
		OMOMP_LANG: z.string(),
		FAKE_EXTRA: z.string().optional(),
	}),
	models: z.string(),
	config: z.unknown(),
	agents: z.union([z.string(), z.null()]),
	prompts: z.array(z.object({ id: z.string(), message: z.string(), before: z.union([z.string(), z.null()]) })),
});

function fakeOmp(name: string): { readonly omp: string; readonly record: () => z.infer<typeof RecordSchema> } {
	const dir = mkdtempSync(path.join(scratch, `${name}-`));
	const omp = path.join(dir, "omp");
	writeFileSync(omp, FAKE_OMP, { mode: 0o755 });
	return { omp, record: () => RecordSchema.parse(JSON.parse(readFileSync(path.join(dir, "record.json"), "utf8"))) };
}

function fakeSpec(omp: string, recordDir: string): Omit<OmpRunSpec, "steps"> {
	return {
		omp,
		modelsYaml: modelsYaml("http://127.0.0.1:9/v1", [{ id: "main" }]),
		model: `${SCRIPTED_PROVIDER}/main`,
		extensions: ["/plugins/a.ts", "/plugins/b.ts"],
		timeoutMs: 5_000,
		env: { FAKE_OMP_RECORD: path.join(recordDir, "record.json") },
	};
}

describe("runOmpRpc", () => {
	test("isolates HOME, agent dir, sessions and daemon under one temp root it removes after the run", async () => {
		const fake = fakeOmp("isolation");
		const base = fakeSpec(fake.omp, path.dirname(fake.omp));
		const run = await runOmpRpc({
			...base,
			config: { models: { noSpotlight: false }, async: { enabled: false } },
			agents: [{ name: "helper", markdown: "---\nname: helper\n---\nhelp\n" }],
			env: { ...base.env, FAKE_EXTRA: "kept", HOME: "/not-isolated", PI_CODING_AGENT_DIR: "/not-isolated" },
			steps: [{ prompt: "plain" }],
		});
		const record = fake.record();
		const root = path.dirname(record.env.HOME);
		expect(run.outcome).toEqual({ kind: "settled" });
		expect(run.exit).toEqual({ kind: "exited", code: 0 });
		expect(root.startsWith("/tmp/omp-trace-")).toBe(true);
		expect(record.env).toEqual({
			HOME: path.join(root, "home"),
			PI_CODING_AGENT_DIR: path.join(root, "home", ".omp", "agent"),
			OMP_DAEMON_DIR: path.join(root, "home", ".omp", "agent", "daemon"),
			OMOMP_LANG: "en",
			FAKE_EXTRA: "kept",
		});
		expect(record.argv).toEqual([
			"--mode",
			"rpc",
			"--no-extensions",
			"-e",
			"/plugins/a.ts",
			"-e",
			"/plugins/b.ts",
			"--no-title",
			"--session-dir",
			path.join(root, "sessions"),
			"--model",
			"scripted/main",
		]);
		expect(record.cwd.endsWith(path.join(path.basename(root), "work"))).toBe(true);
		expect(record.models).toBe(base.modelsYaml);
		expect(record.config).toEqual({
			skills: { enabled: false },
			startup: { showSplash: false, setupWizard: false },
			models: { noSpotlight: false },
			async: { enabled: false },
		});
		expect(record.agents).toBe("---\nname: helper\n---\nhelp\n");
		expect(existsSync(root)).toBe(false);
	});

	test("runs each step after its before hook, settles on its prompt_result or its own condition, and reassembles chunked frames", async () => {
		const fake = fakeOmp("steps");
		const cwd = mkdtempSync(path.join(scratch, "cwd-"));
		const run = await runOmpRpc({
			...fakeSpec(fake.omp, path.dirname(fake.omp)),
			cwd,
			steps: [
				{ prompt: "chunked", before: () => writeFileSync(path.join(cwd, "before.txt"), "one") },
				{
					prompt: "late",
					before: async () => writeFileSync(path.join(cwd, "before.txt"), "two"),
					settled: (frames) => frames.some((frame) => frame.type === "late_done"),
				},
			],
		});
		expect(run.outcome).toEqual({ kind: "settled" });
		expect(fake.record().prompts).toEqual([
			{ id: "omp-trace-0", message: "chunked", before: "one" },
			{ id: "omp-trace-1", message: "late", before: "two" },
		]);
		expect(run.frames.map((frame) => [frame.type, frame.id])).toEqual([
			["ready", undefined],
			["echo", "omp-trace-0"],
			["prompt_result", "omp-trace-0"],
			["prompt_result", "omp-trace-1"],
			["late_done", "omp-trace-1"],
		]);
		expect(run.frames[1]?.payload).toBe("x".repeat(5000));
		expect(run.strayLines).toEqual(["starting up"]);
		expect(existsSync(path.join(cwd, "before.txt"))).toBe(true);
	});

	test("a step that never settles ends the run there, and a host that never reports ready sends no prompt", async () => {
		const stalled = fakeOmp("stalled");
		const unsettled = await runOmpRpc({
			...fakeSpec(stalled.omp, path.dirname(stalled.omp)),
			timeoutMs: 300,
			steps: [{ prompt: "plain" }, { prompt: "stall" }, { prompt: "never sent" }],
		});
		expect(unsettled.outcome).toEqual({ kind: "unsettled", step: 1 });
		expect(stalled.record().prompts.map((prompt) => prompt.message)).toEqual(["plain", "stall"]);
		const silent = fakeOmp("silent");
		const base = fakeSpec(silent.omp, path.dirname(silent.omp));
		const notReady = await runOmpRpc({ ...base, timeoutMs: 300, env: { ...base.env, FAKE_MODE: "silent" }, steps: [{ prompt: "plain" }] });
		expect(notReady.outcome).toEqual({ kind: "not-ready" });
		expect(silent.record().prompts).toEqual([]);
	});
});

describe("wireMessage and prefixViolations", () => {
	test("wireMessage reads string, part-list and empty content, and nothing that is not a message", () => {
		expect([
			wireMessage({ role: "system", content: "rules" }),
			wireMessage({ role: "user", content: [{ type: "text", text: "a" }, { type: "image_url" }, { type: "text", text: "b" }] }),
			wireMessage({ role: "assistant", content: null, tool_calls: [] }),
			wireMessage({ content: "no role" }),
			wireMessage(undefined),
		]).toEqual([
			{ role: "system", text: "rules" },
			{ role: "user", text: "a\n\nb" },
			{ role: "assistant", text: "" },
			undefined,
			undefined,
		]);
	});

	test("an append-only sequence passes; a changed tool list, a rewritten message and a dropped tail each fail at the request that broke it", () => {
		const system = { role: "system", content: "rules\nversion 1" };
		const first = { role: "user", content: "first" };
		const tools = [{ type: "function", function: { name: "read" } }];
		const grown = [
			{ messages: [system, first], tools },
			{ messages: [system, first, { role: "assistant", content: "ok" }, { role: "user", content: "second" }], tools },
		];
		expect(prefixViolations(grown)).toEqual([]);
		expect(
			prefixViolations([
				...grown,
				{ messages: [{ role: "system", content: "rules\nversion 2" }, first], tools: [] },
				{ messages: [{ role: "system", content: "rules\nversion 2" }], tools: [] },
			]),
		).toEqual([
			{ kind: "tools-changed", request: 3 },
			{ kind: "message-changed", request: 3, message: 0, before: "version 1", after: "version 2" },
			{ kind: "message-changed", request: 4, message: 1, before: "first", after: "" },
		]);
	});
});
