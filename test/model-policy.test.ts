import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, ModelRegistry, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionContext } from "../src/host-stub.ts";
import {
	bindingProviders,
	modelLabel,
	normalizeRoleName,
	parseThinkingChoice,
	reasoningOptionsFor,
	resolveExplicitRoleChain,
	resolveModelSlot,
	resolveOnlineRoleModels,
	roleBinding,
} from "../src/model-policy.ts";
import { modelsYaml } from "../src/omp-trace.ts";

const rootDir = mkdtempSync("/tmp/omomp-model-policy-");
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

async function createRegistry(settings: Settings, modelIds: readonly string[]) {
	const dir = mkdtempSync(join(rootDir, "reg-"));
	const modelsPath = join(dir, "models.yml");
	writeFileSync(
		modelsPath,
		modelsYaml(
			"http://127.0.0.1:1/v1",
			modelIds.map((id) => ({ id, reasoning: true })),
		),
	);
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	const registry = new ModelRegistry(auth, modelsPath, {
		settings,
		cacheDbPath: join(dir, "cache.db"),
	});
	return { auth, registry };
}

describe("model-policy", () => {
	test("normalizes role names, parses thinking choices, and builds reasoning options", () => {
		expect(normalizeRoleName(" @smol ")).toBe("smol");
		expect(normalizeRoleName("advisor")).toBe("advisor");
		expect(parseThinkingChoice("off")).toBe("off");
		expect(parseThinkingChoice(ThinkingLevel.High)).toBe(ThinkingLevel.High);
		expect(parseThinkingChoice(ThinkingLevel.Max)).toBe(ThinkingLevel.Max);
		expect(parseThinkingChoice("bogus")).toBeUndefined();
		expect(reasoningOptionsFor("off", ThinkingLevel.Low)).toEqual({ disableReasoning: true });
		expect(reasoningOptionsFor(undefined, ThinkingLevel.Medium)).toEqual({ reasoning: ThinkingLevel.Medium });
		expect(reasoningOptionsFor(ThinkingLevel.High, ThinkingLevel.Low)).toEqual({ reasoning: ThinkingLevel.High });
		expect(reasoningOptionsFor(undefined)).toEqual({});
	});

	test("resolves smol and memory slots without silently falling back to default", async () => {
		const settings = Settings.isolated({
			modelRoles: {
				default: "scripted/main-model",
				smol: "scripted/fast-model:low",
				memory: "scripted/mem-model:medium",
			},
		});
		const { auth, registry } = await createRegistry(settings, ["main-model", "fast-model", "mem-model"]);
		try {
			const ctx = stubExtensionContext({
				cwd: rootDir,
				sessionManager: SessionManager.inMemory(rootDir),
				modelRegistry: registry,
				model: registry.find("scripted", "main-model"),
			});

			const smol = resolveModelSlot(ctx, { kind: "smol" }, { settings });
			expect(smol.map((m) => [m.role, modelLabel(m.model), m.level])).toEqual([["smol", "scripted/fast-model", ThinkingLevel.Low]]);

			const memory = resolveModelSlot(ctx, { kind: "memory" }, { settings });
			expect(memory.map((m) => [m.role, modelLabel(m.model), m.level])).toEqual([
				["memory", "scripted/mem-model", ThinkingLevel.Medium],
				["smol", "scripted/fast-model", ThinkingLevel.Low],
			]);

			const customNoBind = resolveOnlineRoleModels(ctx, ["custom-unbound"], { settings });
			expect(customNoBind).toEqual([]);

			const emptySettings = Settings.isolated({
				modelRoles: {
					default: "scripted/main-model",
				},
			});
			const noSmol = resolveModelSlot(ctx, { kind: "smol" }, { settings: emptySettings });
			expect(noSmol.some((m) => modelLabel(m.model) === "scripted/main-model" && m.role === "default")).toBe(false);
		} finally {
			registry.dispose();
			auth.close();
		}
	});

	test("resolves advisor slot with override, explicit selector, role chain, and session fallback", async () => {
		const settings = Settings.isolated({
			modelRoles: {
				advisor: "scripted/adv-model:high",
				slow: "scripted/slow-model",
				"omp-ask-ng": "scripted/override-model:off",
			},
		});
		const { auth, registry } = await createRegistry(settings, [
			"session-model",
			"adv-model",
			"slow-model",
			"override-model",
			"direct-model",
		]);
		try {
			const sessionModel = registry.find("scripted", "session-model");
			const ctx = stubExtensionContext({
				cwd: rootDir,
				sessionManager: SessionManager.inMemory(rootDir),
				modelRegistry: registry,
				model: sessionModel,
			});

			const explicit = resolveModelSlot(ctx, { kind: "advisor", explicitModel: "scripted/direct-model:xhigh" }, { settings });
			expect(explicit.map((m) => [m.role, modelLabel(m.model), m.level])).toEqual([
				["explicit", "scripted/direct-model", ThinkingLevel.XHigh],
			]);

			const withOverride = resolveModelSlot(ctx, { kind: "advisor", overrideRole: "omp-ask-ng" }, { settings });
			expect(withOverride.map((m) => [m.role, modelLabel(m.model), m.level])).toEqual([
				["omp-ask-ng", "scripted/override-model", "off"],
				["advisor", "scripted/adv-model", ThinkingLevel.High],
				["slow", "scripted/slow-model", undefined],
			]);

			const sessionOnly = resolveModelSlot(ctx, { kind: "session" }, { settings });
			expect(sessionOnly.map((m) => [m.role, modelLabel(m.model)])).toEqual([["session", "scripted/session-model"]]);
		} finally {
			registry.dispose();
			auth.close();
		}
	});

	test("extracts roleBinding, bindingProviders, and runs lazy discover for explicit-role", async () => {
		const settings = Settings.isolated({
			modelRoles: {
				"omp-thinking-translator": "scripted/translator-model:off",
			},
			retry: {
				fallbackChains: {
					"omp-thinking-translator": ["backup/second-model", "scripted/third-model"],
				},
			},
		});
		const binding = roleBinding(settings, "@omp-thinking-translator");
		expect(binding).toEqual({
			role: "omp-thinking-translator",
			primary: "scripted/translator-model:off",
			fallbacks: ["backup/second-model", "scripted/third-model"],
		});
		expect(binding !== undefined ? bindingProviders(binding) : []).toEqual(["scripted", "backup"]);
		expect(roleBinding(settings, "unbound-role")).toBeUndefined();

		const { auth, registry } = await createRegistry(settings, ["translator-model"]);
		try {
			const ctx = stubExtensionContext({
				cwd: rootDir,
				sessionManager: SessionManager.inMemory(rootDir),
				modelRegistry: registry,
				model: undefined,
			});
			const discovered: string[][] = [];
			const unbound = await resolveExplicitRoleChain(ctx, "unbound-role", {
				settings,
				discover: async (providers) => {
					discovered.push([...providers]);
				},
			});
			expect(unbound).toEqual([]);
			expect(discovered).toEqual([]);

			const resolved = await resolveExplicitRoleChain(ctx, "omp-thinking-translator", {
				settings,
				discover: async (providers) => {
					discovered.push([...providers]);
				},
			});
			expect(resolved.map((m) => [m.role, modelLabel(m.model), m.level])).toEqual([
				["omp-thinking-translator", "scripted/translator-model", "off"],
			]);
		} finally {
			registry.dispose();
			auth.close();
		}
	});
});
