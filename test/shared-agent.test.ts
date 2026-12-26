import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { AuthStorage, ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionContext } from "../src/host-stub.ts";
import { modelsYaml, startScriptedProvider } from "../src/omp-trace.ts";
import { openIsolatedAgent, runIsolatedAgent } from "../src/shared-agent.ts";
import { omompTool } from "../src/tool-entry.ts";

const rootDir = mkdtempSync("/tmp/omomp-shared-agent-");
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

async function createEnv(baseUrl: string, modelIds: readonly string[], settingsInit: Record<string, unknown>) {
	const dir = mkdtempSync(join(rootDir, "agent-"));
	const modelsPath = join(dir, "models.yml");
	writeFileSync(
		modelsPath,
		modelsYaml(
			baseUrl,
			modelIds.map((id) => ({ id, reasoning: false })),
		),
	);
	const settings = Settings.isolated(settingsInit);
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	const registry = new ModelRegistry(auth, modelsPath, {
		settings,
		cacheDbPath: join(dir, "cache.db"),
	});
	const ctx = stubExtensionContext({
		cwd: dir,
		sessionManager: SessionManager.inMemory(dir),
		modelRegistry: registry,
		model: registry.find("scripted", modelIds[0] ?? ""),
	});
	return {
		dir,
		ctx,
		settings,
		dispose: () => {
			registry.dispose();
			auth.close();
		},
	};
}

describe("shared-agent", () => {
	test("runs isolated strategy agent with custom inline hook tool and disposes cleanly", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"advisor-m": [{ calls: [{ name: "record_verdict", arguments: { verdict: "pass" } }] }, { text: "Recorded verdict: pass" }],
			},
		});
		const env = await createEnv(provider.baseUrl, ["advisor-m"], {
			modelRoles: {
				advisor: "scripted/advisor-m",
			},
		});
		const seen: string[] = [];
		try {
			const result = await runIsolatedAgent(env.ctx, {
				agentId: "test-strategy-agent",
				slot: { kind: "advisor" },
				settings: env.settings,
				systemPrompt: "Call record_verdict then summarize.",
				toolNames: ["record_verdict"],
				allowRestrictedCustomTools: true,
				isolatedRegistry: true,
				noContextFiles: true,
				customTools: [
					omompTool({
						name: "record_verdict",
						label: "Record Verdict",
						description: "Record the strategy verdict.",
						parameters: z.object({ verdict: z.string().describe("Verdict text") }),
						execute: async (_id, params: { readonly verdict: string }) => {
							seen.push(params.verdict);
							return { content: [{ type: "text", text: `saved ${params.verdict}` }] };
						},
					}),
				],
				prompt: "Evaluate now.",
			});
			expect(result).toEqual({
				kind: "text",
				text: "Recorded verdict: pass",
				model: "scripted/advisor-m",
			});
			expect(seen).toEqual(["pass"]);
			expect(provider.requests.length).toBe(2);
			expect(provider.requests[0]?.toolNames).toContain("record_verdict");
		} finally {
			env.dispose();
			await provider.stop();
		}
	});

	test("returns no-model and canceled outcomes without spawning a session", async () => {
		const env = await createEnv("http://127.0.0.1:1/v1", ["main-m"], {});
		try {
			const noModel = await openIsolatedAgent(env.ctx, {
				agentId: "no-model-agent",
				slot: { kind: "smol" },
				settings: env.settings,
			});
			expect(noModel).toEqual({ kind: "no-model" });

			const controller = new AbortController();
			controller.abort();
			const canceled = await runIsolatedAgent(env.ctx, {
				agentId: "canceled-agent",
				slot: { kind: "session" },
				settings: env.settings,
				prompt: "Hello",
				signal: controller.signal,
			});
			expect(canceled).toEqual({ kind: "canceled" });
		} finally {
			env.dispose();
		}
	});
});
