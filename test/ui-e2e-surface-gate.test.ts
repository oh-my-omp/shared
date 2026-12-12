import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkUiE2eGate, describeUiE2eFailure, discoverUiSurfaces } from "../lib/ui-e2e/surface-gate.ts";

const SHARED_ROOT = path.resolve(import.meta.dir, "..");
const SHARED_SDK = path.join(SHARED_ROOT, "src", "ui-e2e.ts");
const SHARED_NODE_MODULES = path.join(SHARED_ROOT, "node_modules");

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixtureRepo(files: Readonly<Record<string, string>>): Promise<string> {
	const dir = await mkdtemp("/tmp/omomp-ui-e2e-gate-");
	dirs.push(dir);
	await symlink(SHARED_NODE_MODULES, path.join(dir, "node_modules"));
	await mkdir(path.join(dir, "omomp-shared"), { recursive: true });
	await writeFile(path.join(dir, "omomp-shared", "ui-e2e.ts"), await Bun.file(SHARED_SDK).text());
	const baseFiles: Readonly<Record<string, string>> = {
		"package.json": JSON.stringify({ name: "omp-fixture", type: "module", omp: { extensions: ["./index.ts"] } }),
		"tsconfig.json": JSON.stringify({
			compilerOptions: {
				target: "ESNext",
				module: "Preserve",
				moduleResolution: "bundler",
				strict: true,
				allowImportingTsExtensions: true,
				noEmit: true,
			},
		}),
		...files,
	};
	for (const [relative, content] of Object.entries(baseFiles)) {
		const target = path.join(dir, relative);
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, content);
	}
	return dir;
}

describe("UI/E2E surface discovery and coverage gate", () => {
	test("passes when every discovered surface is covered on both backends", async () => {
		const repo = await fixtureRepo({
			"index.ts": [
				'import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";',
				'const CMD = "demo-cmd";',
				"const ext: ExtensionFactory = (pi) => {",
				"	pi.registerAssistantThinkingRenderer(() => undefined);",
				"	pi.registerCommand(CMD, { description: 'demo', handler: async () => {} });",
				"};",
				"export default ext;",
			].join("\n"),
			"tests/ui-e2e.suite.ts": [
				'import { defineUiE2eSuite } from "../omomp-shared/ui-e2e.ts";',
				"export default defineUiE2eSuite({",
				"	scenarios: [",
				"		{",
				'			id: "demo",',
				'			covers: [{ kind: "thinking-renderer", file: "index.ts" }, { kind: "command", file: "index.ts", name: "demo-cmd" }],',
				'			provider: { kind: "by-model", turns: {} },',
				"			steps: [],",
				'			activationMarkers: ["ok"],',
				"		},",
				"	],",
				"});",
			].join("\n"),
		});
		const report = await checkUiE2eGate(repo);
		expect(report.failures).toEqual([]);
		expect(report.surfaces.map((s) => `${s.kind}:${s.name ?? ""}`)).toEqual(["thinking-renderer:", "command:demo-cmd"]);
	});

	test("catches direct, destructured, aliased, and Pick-typed host UI calls while ignoring non-host setStatus and clears", async () => {
		const repo = await fixtureRepo({
			"index.ts": [
				'import type { ExtensionAPI, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";',
				'type StatusUi = Pick<ExtensionUIContext, "setStatus" | "setWidget">;',
				"const localApi = { setStatus(_k: string, _v: string) {} };",
				"export default function ext(pi: ExtensionAPI) {",
				"	const { registerMessageRenderer } = pi;",
				'	registerMessageRenderer("m1", () => undefined);',
				"	const addCmd = pi.registerCommand;",
				'	addCmd("c1", { description: "d", handler: async () => {} });',
				"	const toolDef = {",
				'		name: "t1",',
				'		description: "d",',
				"		parameters: {},",
				"		execute: async () => ({ content: [] }),",
				"		renderResult: () => undefined,",
				"	};",
				"	pi.registerTool(toolDef as never);",
				'	localApi.setStatus("ignored", "v");',
				"	const touch = (ui: StatusUi, full: ExtensionUIContext) => {",
				'		ui.setStatus("s1", undefined);',
				'		ui.setStatus("s2", "active");',
				'		ui.setWidget("w1", undefined);',
				'		ui.setWidget("w2", () => undefined);',
				"		void full.custom(() => undefined as never);",
				"	};",
				"	void touch;",
				"}",
			].join("\n"),
			"tern/demo.css": "[data-role='x'] { color: red; }\n",
		});
		const discovered = await discoverUiSurfaces(repo);
		const summary = discovered.surfaces.map((s) => `${s.kind}:${s.file}:${s.name ?? ""}:${s.requiredBackends.join("+")}`);
		expect(summary).toEqual([
			"message-renderer:index.ts:m1:tui+tern",
			"command:index.ts:c1:tui+tern",
			"tool-render:index.ts:t1:tui+tern",
			"status:index.ts:s2:tui+tern",
			"widget:index.ts:w2:tui+tern",
			"custom-ui:index.ts::tui+tern",
			"tern-stylesheet:tern/demo.css:demo.css:tern",
		]);
		const gate = await checkUiE2eGate(repo);
		expect(gate.failures.map((f) => f.kind)).toEqual(["suite-missing"]);
	});

	test("rejects missing backend coverage, empty activationMarkers, bare non-SDK export, and orphan covers/exemptions", async () => {
		const repo = await fixtureRepo({
			"index.ts": [
				'import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";',
				"const ext: ExtensionFactory = (pi) => {",
				"	pi.registerAssistantThinkingRenderer(() => undefined);",
				"};",
				"export default ext;",
			].join("\n"),
			"tests/ui-e2e.suite.ts": [
				"export default {",
				"	scenarios: [",
				"		{",
				'			id: "only-tui",',
				'			backends: ["tui"],',
				'			covers: [{ kind: "thinking-renderer", file: "index.ts" }, { kind: "command", file: "index.ts", name: "ghost" }],',
				'			provider: { kind: "by-model", turns: {} },',
				"			steps: [],",
				"			activationMarkers: [],",
				"		},",
				"	],",
				"	exemptions: [",
				'		{ kind: "widget", file: "index.ts", name: "gone", reason: "removed" },',
				"	],",
				"};",
			].join("\n"),
		});
		const report = await checkUiE2eGate(repo);
		expect(report.failures.map((f) => f.kind)).toEqual([
			"suite-not-sdk",
			"empty-activation-markers",
			"uncovered-surface",
			"orphan-cover",
			"orphan-exemption",
		]);
		const uncovered = report.failures.find((f) => f.kind === "uncovered-surface");
		expect(uncovered?.kind === "uncovered-surface" ? uncovered.missingBackends : []).toEqual(["tern"]);
		expect(report.failures.map(describeUiE2eFailure).every((line) => line.length > 0)).toBe(true);
	});

	test("accepts reasoned backend exemption and rejects blank exemption reason", async () => {
		const okRepo = await fixtureRepo({
			"index.ts": [
				'import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";',
				"const ext: ExtensionFactory = (pi) => {",
				'	pi.registerMessageRenderer("notice", () => undefined);',
				"};",
				"export default ext;",
			].join("\n"),
			"tests/ui-e2e.suite.ts": [
				'import { defineUiE2eSuite } from "../omomp-shared/ui-e2e.ts";',
				"export default defineUiE2eSuite({",
				"	scenarios: [",
				"		{",
				'			id: "tui-only",',
				'			backends: ["tui"],',
				'			covers: [{ kind: "message-renderer", file: "index.ts", name: "notice" }],',
				'			provider: { kind: "by-model", turns: {} },',
				"			steps: [],",
				'			activationMarkers: ["notice"],',
				"		},",
				"	],",
				'	exemptions: [{ kind: "message-renderer", file: "index.ts", name: "notice", backends: ["tern"], reason: "terminal-only fallback" }],',
				"});",
			].join("\n"),
		});
		expect((await checkUiE2eGate(okRepo)).failures).toEqual([]);

		const badRepo = await fixtureRepo({
			"index.ts": [
				'import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";',
				"const ext: ExtensionFactory = (pi) => {",
				'	pi.registerMessageRenderer("notice", () => undefined);',
				"};",
				"export default ext;",
			].join("\n"),
			"tests/ui-e2e.suite.ts": [
				'import { defineUiE2eSuite } from "../omomp-shared/ui-e2e.ts";',
				"export default defineUiE2eSuite({",
				"	scenarios: [],",
				'	exemptions: [{ kind: "message-renderer", file: "index.ts", name: "notice", reason: "   " }],',
				"});",
			].join("\n"),
		});
		expect((await checkUiE2eGate(badRepo)).failures.map((f) => f.kind)).toEqual(["suite-invalid"]);
	});
});
