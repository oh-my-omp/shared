import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage, createAgentSession, ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionContext } from "../src/host-stub.ts";
import { modelsYaml, startScriptedProvider } from "../src/omp-trace.ts";
import { openSharedJudge } from "../src/shared-judge.ts";

const rootDir = mkdtempSync("/tmp/omomp-shared-judge-");
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

async function openLiveSession(
	baseUrl: string,
	modelIds: readonly string[],
	settingsInit: Record<string, unknown>,
	sessionModelId: string,
) {
	const dir = mkdtempSync(join(rootDir, "sess-"));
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
	const sessionModel = registry.find("scripted", sessionModelId);
	const sessionManager = SessionManager.inMemory(dir);
	const { session } = await createAgentSession({
		cwd: dir,
		settings,
		modelRegistry: registry,
		model: sessionModel,
		sessionManager,
		toolNames: [],
		restrictToolNames: true,
		cacheWarming: "off",
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		skipPythonPreflight: true,
		skills: [],
		rules: [],
		contextFiles: [],
		noContextFiles: true,
		promptTemplates: [],
		slashCommands: [],
	});
	const ctx = stubExtensionContext({
		cwd: dir,
		sessionManager,
		modelRegistry: registry,
		model: sessionModel,
	});
	return {
		ctx,
		dispose: async () => {
			await session.dispose();
			registry.dispose();
			auth.close();
		},
	};
}

describe("shared-judge", () => {
	test("returns inactive when session is not registered in AgentRegistry", () => {
		const ctx = stubExtensionContext({
			cwd: rootDir,
			sessionManager: SessionManager.inMemory(rootDir),
		});
		expect(openSharedJudge(ctx, { purpose: "unregistered" })).toEqual({ kind: "inactive" });
	});

	test("uses overrideRole first and runs TextJudge against the override model", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"override-m": [{ text: "yes" }],
			},
		});
		const live = await openLiveSession(
			provider.baseUrl,
			["main-m", "judge-m", "smol-m", "override-m"],
			{
				modelRoles: {
					judge: "scripted/judge-m",
					smol: "scripted/smol-m",
					"lang-nag": "scripted/override-m",
				},
			},
			"main-m",
		);
		try {
			const opened = openSharedJudge(live.ctx, { purpose: "lang-nag", overrideRole: "lang-nag" });
			expect(opened.kind).toBe("ready");
			if (opened.kind !== "ready") throw new Error("expected ready");
			expect(opened.source).toBe("override");
			expect(opened.judge.label).toBe("@lang-nag");
			const result = await opened.judge.judge({
				state: "Reply is in Chinese.",
				questions: { ok: { type: "noul", instructions: "Is it in Chinese?" } },
			});
			expect(result.answers.ok.noul).toBeGreaterThan(0.5);
			expect(provider.requests.map((r) => r.model)).toEqual(["override-m"]);
		} finally {
			await live.dispose();
			await provider.stop();
		}
	});

	test("uses host-judge when judge role is configured and does not fall back to smol", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"judge-m": [{ text: "yes" }],
			},
		});
		const live = await openLiveSession(
			provider.baseUrl,
			["main-m", "judge-m", "smol-m"],
			{
				modelRoles: {
					judge: "scripted/judge-m",
					smol: "scripted/smol-m",
				},
			},
			"main-m",
		);
		try {
			const opened = openSharedJudge(live.ctx, { purpose: "turn-judge", overrideRole: "turn-judge" });
			expect(opened.kind).toBe("ready");
			if (opened.kind !== "ready") throw new Error("expected ready");
			expect(opened.source).toBe("host-judge");
			const result = await opened.judge.judge({
				state: "All done.",
				questions: { done: { type: "noul", instructions: "Is it complete?" } },
			});
			expect(result.answers.done.noul).toBeGreaterThan(0.5);
			expect(provider.requests.map((r) => r.model)).toEqual(["judge-m"]);
		} finally {
			await live.dispose();
			await provider.stop();
		}
	});

	test("Plan B: falls back to @smol only when host judge has no candidate, and stays inactive when fallbackToSmol is false", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"smol-m": [{ text: "yes" }],
			},
		});
		const live = await openLiveSession(
			provider.baseUrl,
			["main-m", "smol-m"],
			{
				modelRoles: {
					smol: "scripted/smol-m",
				},
			},
			"main-m",
		);
		try {
			const strict = openSharedJudge(live.ctx, { purpose: "stop-gate", fallbackToSmol: false });
			expect(strict).toEqual({ kind: "inactive" });

			const fallback = openSharedJudge(live.ctx, { purpose: "stop-gate", fallbackToSmol: true });
			expect(fallback.kind).toBe("ready");
			if (fallback.kind !== "ready") throw new Error("expected ready");
			expect(fallback.source).toBe("smol-fallback");
			expect(fallback.judge.label).toBe("@smol");
			const result = await fallback.judge.judge({
				state: "Task finished cleanly.",
				questions: { stop: { type: "noul", instructions: "Can we stop?" } },
			});
			expect(result.answers.stop.noul).toBeGreaterThan(0.5);
			expect(provider.requests.map((r) => r.model)).toEqual(["smol-m"]);
		} finally {
			await live.dispose();
			await provider.stop();
		}
	});

	test("falls back to session model only when includeSessionFallback is true and neither judge nor smol exists", async () => {
		const provider = await startScriptedProvider({
			kind: "by-model",
			turns: {
				"main-m": [{ text: "no" }],
			},
		});
		const live = await openLiveSession(provider.baseUrl, ["main-m"], {}, "main-m");
		try {
			expect(openSharedJudge(live.ctx, { purpose: "ask-readability", fallbackToSmol: true })).toEqual({ kind: "inactive" });
			const opened = openSharedJudge(live.ctx, {
				purpose: "ask-readability",
				fallbackToSmol: true,
				includeSessionFallback: true,
			});
			expect(opened.kind).toBe("ready");
			if (opened.kind !== "ready") throw new Error("expected ready");
			expect(opened.source).toBe("session-fallback");
			const result = await opened.judge.judge({
				state: "Plain text.",
				questions: { confusing: { type: "noul", instructions: "Is it confusing?" } },
			});
			expect(result.answers.confusing.noul).toBeLessThan(0.5);
			expect(provider.requests.map((r) => r.model)).toEqual(["main-m"]);
		} finally {
			await live.dispose();
			await provider.stop();
		}
	});
});
