import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage, ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionContext } from "../src/host-stub.ts";
import { modelsYaml, startScriptedProvider } from "../src/omp-trace.ts";
import { runSharedCompletion, streamSharedCompletion } from "../src/shared-llm.ts";

const rootDir = mkdtempSync("/tmp/omomp-shared-llm-");
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

async function createEnv(baseUrl: string, modelIds: readonly string[], settingsInit: Record<string, unknown>) {
	const dir = mkdtempSync(join(rootDir, "env-"));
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
		ctx,
		settings,
		dispose: () => {
			registry.dispose();
			auth.close();
		},
	};
}

describe("shared-llm", () => {
	test("runs completion, retries next candidate on unparseable output, and returns parsed value", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"override-m": [{ text: "not valid json" }],
				"smol-m": [{ text: '{"accepted":true}' }],
			},
		});
		const env = await createEnv(provider.baseUrl, ["override-m", "smol-m"], {
			modelRoles: {
				"omp-todo-ng": "scripted/override-m",
				smol: "scripted/smol-m",
			},
		});
		try {
			const res = await runSharedCompletion<{ readonly accepted: boolean }>(env.ctx, {
				slot: { kind: "smol", overrideRole: "omp-todo-ng" },
				systemPrompt: "Return JSON.",
				prompt: "Check completion.",
				settings: env.settings,
				parse: (text) => {
					try {
						const parsed: unknown = JSON.parse(text);
						if (typeof parsed === "object" && parsed !== null && "accepted" in parsed && typeof parsed.accepted === "boolean") {
							return { accepted: parsed.accepted };
						}
						return undefined;
					} catch {
						return undefined;
					}
				},
			});
			expect(res.kind).toBe("ok");
			if (res.kind !== "ok") throw new Error("expected ok");
			expect(res.value).toEqual({ accepted: true });
			expect(res.model).toBe("scripted/smol-m");
			expect(res.role).toBe("smol");
			expect(res.failures).toEqual([{ model: "scripted/override-m", reason: "unparseable answer" }]);
			expect(provider.requests.map((r) => r.model)).toEqual(["override-m", "smol-m"]);
		} finally {
			env.dispose();
			await provider.stop();
		}
	});

	test("returns no-model and cancelled outcomes cleanly", async () => {
		const env = await createEnv("http://127.0.0.1:1/v1", ["main-m"], {});
		try {
			const noModel = await runSharedCompletion(env.ctx, {
				slot: { kind: "smol" },
				systemPrompt: "sys",
				prompt: "hi",
				settings: env.settings,
			});
			expect(noModel).toEqual({ kind: "no-model" });

			const controller = new AbortController();
			controller.abort();
			const cancelled = await runSharedCompletion(env.ctx, {
				slot: { kind: "session" },
				systemPrompt: "sys",
				prompt: "hi",
				signal: controller.signal,
				settings: env.settings,
			});
			expect(cancelled).toEqual({ kind: "cancelled" });
		} finally {
			env.dispose();
		}
	});

	test("streams completion with explicit-role and returns text deltas", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"trans-m": [{ text: "translated summary" }],
			},
		});
		const env = await createEnv(provider.baseUrl, ["trans-m"], {
			modelRoles: {
				"omp-thinking-translator": "scripted/trans-m",
			},
		});
		try {
			const streamRes = await streamSharedCompletion(env.ctx, {
				slot: { kind: "explicit-role", role: "omp-thinking-translator" },
				systemPrompt: "Translate.",
				prompt: "Hello world.",
				settings: env.settings,
			});
			expect(streamRes.kind).toBe("ok");
			if (streamRes.kind !== "ok") throw new Error("expected ok");
			let collected = "";
			for await (const event of streamRes.events) {
				if (event.type === "text_delta") collected += event.delta;
			}
			expect(collected).toBe("translated summary");
			expect(streamRes.model.id).toBe("trans-m");
		} finally {
			env.dispose();
			await provider.stop();
		}
	});
});
