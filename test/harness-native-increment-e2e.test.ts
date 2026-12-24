import { expect, test } from "bun:test";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { modelsYaml, runOmpRpc, type ScriptedCall, startScriptedProvider, wireMessage } from "../src/omp-trace.ts";

const FIXTURE = path.join(import.meta.dir, "fixtures", "native-tool-increment");
const TIMEOUT_MS = 90_000;

const CALLS: readonly ScriptedCall[] = [
	{ name: "read", arguments: { path: "help://read" } },
	{ name: "read", arguments: { path: "help://read/extra" } },
	{ name: "bash", arguments: { command: "echo native-$((20 + 22))" } },
	{ name: "bash", arguments: { command: "fixture-own" } },
	{ name: "bash", arguments: { command: "fixture-large" } },
];

const WireTools = z.array(z.object({ function: z.object({ name: z.string() }).passthrough() }).passthrough());

async function run(increment: "on" | "off"): Promise<{ tools: Record<string, unknown>; results: string[] }> {
	const provider = startScriptedProvider({
		kind: "dynamic",
		reply: (request) => {
			const last = wireMessage(request.messages.at(-1));
			const step = last?.role === "user" ? /STEP (\d)/.exec(last.text)?.[1] : undefined;
			const call = step === undefined ? undefined : CALLS[Number(step)];
			return call === undefined ? { text: "done" } : { calls: [call] };
		},
	});
	try {
		const outcome = await runOmpRpc({
			omp: "omp",
			modelsYaml: modelsYaml(provider.baseUrl, [{ id: "increment" }]),
			model: "scripted/increment",
			extensions: [FIXTURE],
			timeoutMs: TIMEOUT_MS,
			env: { FIXTURE_INCREMENT: increment },
			steps: CALLS.map((_, index) => ({ prompt: `STEP ${index}` })),
		});
		expect(outcome.outcome).toEqual({ kind: "settled" });
		const results = provider.requests.flatMap((request) => {
			const last = wireMessage(request.messages.at(-1));
			return last?.role === "tool" ? [last.text] : [];
		});
		const tools = WireTools.parse(provider.requests[0]?.tools);
		return { tools: Object.fromEntries(tools.map((tool) => [tool.function.name, tool])), results };
	} finally {
		await provider.stop();
	}
}

test(
	"in a real omp session copies of native tools keep their definition and run the built-in tool for calls they do not handle",
	async () => {
		const native = await run("off");
		const copied = await run("on");
		expect(Object.keys(copied.tools).sort()).toEqual(Object.keys(native.tools).sort());
		for (const name of ["read", "bash"]) {
			expect(native.tools).toHaveProperty(name);
			expect(copied.tools[name]).toEqual(native.tools[name]);
		}
		expect(copied.results[0]).toContain("help://read/sources");
		expect(copied.results[0]).toContain("help://read/extra");
		expect(copied.results[1]).toContain("FIXTURE_READ_BODY");
		expect(copied.results[2]).toBe(String(native.results[2]));
		expect(copied.results[2]).toContain("native-42");
		expect(copied.results[3]).toContain("FIXTURE_OWN_RESULT");
		expect(copied.results[4]).toContain("large");
		expect(copied.results[4]?.length).toBeLessThan(100_000);
	},
	TIMEOUT_MS * 2,
);
