import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DEPS = path.join(import.meta.dir, "..", "deps.ts");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-deps-cli-")));

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function fixture(name: string, files: Readonly<Record<string, string>>): string {
	const root = path.join(scratch, name);
	for (const [relative, text] of Object.entries(files)) {
		const file = path.join(root, relative);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	for (const args of [
		["init", "-q"],
		["add", "-A"],
	]) {
		const git = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
		if (git.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${git.stderr.toString()}`);
	}
	return root;
}

function deps(...args: string[]): { readonly exitCode: number; readonly lines: string[] } {
	const run = Bun.spawnSync(["bun", DEPS, ...args], { stdout: "pipe", stderr: "pipe" });
	const lines = `${run.stdout.toString()}${run.stderr.toString()}`.split("\n").filter((line) => line !== "");
	return { exitCode: run.exitCode, lines };
}

const PLUGIN_SOURCE = [
	`import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";`,
	`import { logger } from "@oh-my-pi/pi-utils";`,
	`import type { Component } from "@oh-my-pi/pi-tui";`,
	`export default async function plugin(pi: ExtensionAPI): Promise<Component | undefined> {`,
	`	logger.debug("loaded", { tools: pi.getAllTools().length });`,
	`	const catalog = await import("@oh-my-pi/pi-catalog");`,
	`	return catalog === undefined ? undefined : undefined;`,
	`}`,
	``,
].join("\n");

function pluginManifest(extra: Readonly<Record<string, unknown>>): string {
	return JSON.stringify({
		name: "omp-deps-fixture",
		omp: { extensions: ["./index.ts"] },
		dependencies: { "@oh-my-pi/pi-utils": "latest" },
		devDependencies: { "@oh-my-pi/pi-coding-agent": "latest" },
		...extra,
	});
}

describe("deps.ts host", () => {
	const root = fixture("host", {
		"package.json": JSON.stringify({
			name: "omp-host-fixture",
			dependencies: { "@oh-my-pi/pi-utils": "latest" },
			devDependencies: { "@oh-my-pi/pi-coding-agent": "latest", typescript: "latest" },
			peerDependencies: { "@oh-my-pi/pi-tui": "*" },
		}),
		"node_modules/@oh-my-pi/pi-catalog/package.json": JSON.stringify({ name: "@oh-my-pi/pi-catalog", version: "1.0.0" }),
		"node_modules/@oh-my-pi/pi-utils/package.json": JSON.stringify({ name: "@oh-my-pi/pi-utils", version: "1.0.0" }),
		"node_modules/@oh-my-pi/stray/readme.md": "not a package\n",
	});

	test("lists the installable direct host packages without --all", () => {
		expect(deps("host", root)).toEqual({ exitCode: 0, lines: ["@oh-my-pi/pi-coding-agent", "@oh-my-pi/pi-utils"] });
	});

	test("adds peer and installed transitive host packages with --all", () => {
		expect(deps("host", root, "--all")).toEqual({
			exitCode: 0,
			lines: ["@oh-my-pi/pi-catalog", "@oh-my-pi/pi-coding-agent", "@oh-my-pi/pi-tui", "@oh-my-pi/pi-utils"],
		});
	});

	test("rejects an option another command owns", () => {
		expect(deps("host", root, "--summary", "gate.json").exitCode).toBe(2);
	});
});

describe("deps.ts check host import declarations", () => {
	test("requires every production host import in devDependencies and ignores test files", () => {
		const root = fixture("undeclared", {
			"package.json": pluginManifest({}),
			"index.ts": PLUGIN_SOURCE,
			"index.test.ts": `import "@oh-my-pi/pi-natives";\n`,
		});
		expect(deps("check", root)).toEqual({
			exitCode: 1,
			lines: [
				`${root}: dependencies break the omomp convention:`,
				"  index.ts:2 imports @oh-my-pi/pi-utils, which devDependencies must declare so the type check installs it; it is declared only in dependencies",
				"  index.ts:3 imports @oh-my-pi/pi-tui, which devDependencies must declare so the type check installs it; package.json does not declare it",
				"  index.ts:6 imports @oh-my-pi/pi-catalog, which devDependencies must declare so the type check installs it; package.json does not declare it",
			],
		});
	});

	test("accepts dependencies for a package that ships a bin", () => {
		const root = fixture("bin", {
			"package.json": pluginManifest({
				bin: { "omp-deps-fixture": "./index.ts" },
				devDependencies: { "@oh-my-pi/pi-coding-agent": "latest", "@oh-my-pi/pi-tui": "latest", "@oh-my-pi/pi-catalog": "latest" },
			}),
			"index.ts": PLUGIN_SOURCE,
		});
		expect(deps("check", root)).toEqual({ exitCode: 0, lines: [`${root}: dependencies follow the omomp convention`] });
	});
});
