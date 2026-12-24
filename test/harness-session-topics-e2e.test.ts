import { expect, test } from "bun:test";
import path from "node:path";
import { modelsYaml, runOmpRpc, startScriptedProvider, wireMessage } from "../src/omp-trace.ts";

const FIXTURE = path.join(import.meta.dir, "fixtures", "session-tool-topics");
const TIMEOUT_MS = 90_000;

async function readHelp(topics: "on" | "off", urls: readonly string[]): Promise<{ tools: string; results: string[] }> {
	const provider = startScriptedProvider({
		kind: "dynamic",
		reply: (request) => {
			const last = wireMessage(request.messages.at(-1));
			const url = last?.role === "user" ? /READ (\S+)/.exec(last.text)?.[1] : undefined;
			return url === undefined ? { text: "done" } : { calls: [{ name: "read", arguments: { path: url } }] };
		},
	});
	try {
		const run = await runOmpRpc({
			omp: "omp",
			modelsYaml: modelsYaml(provider.baseUrl, [{ id: "topics" }]),
			model: "scripted/topics",
			extensions: [FIXTURE],
			timeoutMs: TIMEOUT_MS,
			env: { FIXTURE_TOPICS: topics },
			steps: urls.map((url) => ({ prompt: `READ ${url}` })),
		});
		expect(run.outcome).toEqual({ kind: "settled" });
		const results = provider.requests.flatMap((request) => {
			const last = wireMessage(request.messages.at(-1));
			return last?.role === "tool" ? [last.text] : [];
		});
		return { tools: JSON.stringify(provider.requests[0]?.tools), results };
	} finally {
		await provider.stop();
	}
}

test(
	"in a real omp session the model reads native and added topics, and its tool list does not change",
	async () => {
		const plain = await readHelp("off", ["help://read"]);
		const added = await readHelp("on", ["help://read", "help://read/sources", "help://read/extra", "help://grep/extra"]);
		expect(plain.results[0]).not.toContain("help://read/extra");
		expect(added.results[0]).toContain("help://read/sources");
		expect(added.results[0]).toContain("help://read/urls");
		expect(added.results[0]).toContain("help://read/extra");
		expect(added.results[1]).toContain("selectors");
		expect(added.results[2]).toContain("FIXTURE_READ_BODY");
		expect(added.results[3]).toContain("FIXTURE_GREP_BODY");
		expect(added.tools).toBe(plain.tools);
	},
	TIMEOUT_MS * 2,
);
