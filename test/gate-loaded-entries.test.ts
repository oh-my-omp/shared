import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseManifest } from "../lib/deps.ts";
import { describeFailure, type Summary, stageOf } from "../lib/gate/model.ts";
import { runGate } from "../lib/gate/run.ts";

const THEME_IMPORT = `import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";\nexport const start = initTheme;\n`;

const SOURCES: Readonly<Record<string, string>> = {
	"src/extension/index.ts": "export default function plugin(): void {}\n",
	"src/tools/index.ts": THEME_IMPORT,
	"src/hooks/extra.ts": THEME_IMPORT,
	"src/service/main.ts": THEME_IMPORT,
	"test/plugin.test.ts": "export {};\n",
};

const roots: string[] = [];

async function gate(omp: object): Promise<Summary> {
	const root = await mkdtemp(path.join(import.meta.dir, "..", ".gate-loaded-"));
	roots.push(root);
	const manifestText = JSON.stringify({
		name: "loaded-entries-fixture",
		type: "module",
		omp,
		dependencies: { "@oh-my-pi/pi-coding-agent": "latest" },
	});
	await symlink(path.join(import.meta.dir, "..", "node_modules"), path.join(root, "node_modules"));
	const files: Record<string, string> = { ...SOURCES, "package.json": manifestText };
	for (const [name, text] of Object.entries(files)) {
		await mkdir(path.dirname(path.join(root, name)), { recursive: true });
		await writeFile(path.join(root, name), text);
	}
	const manifest = parseManifest(manifestText);
	if (!manifest.ok) throw new Error("fixture package.json must parse");
	return runGate(root, manifest.manifest);
}

function upstreamLines(summary: Summary): string[] {
	return summary.failures.filter((failure) => stageOf(failure) === "upstream-exports").map(describeFailure);
}

const NOT_IN_TABLE =
	"'@oh-my-pi/pi-coding-agent/ui/theme/service': @oh-my-pi/pi-coding-agent is bundled into the omp binary, and this subpath is not in its module table (collectBundledPiEntries)";

let seeded: Summary | undefined;
let unparsed: Summary | undefined;

beforeAll(async () => {
	seeded = await gate({
		extensions: ["./src/extension/index.ts"],
		tools: "./src/tools/index.ts",
		features: { extra: { default: false, hooks: ["./src/hooks/extra.ts"] } },
	});
	unparsed = await gate({ extensions: ["./src/extension/index.ts"], tools: 5 });
}, 60_000);

afterAll(async () => {
	await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("omp-loaded manifest entries", () => {
	test("checks files a tools entry and a feature's hooks entry reach against the module table, and a bin-only file as a declared package", () => {
		if (seeded === undefined) throw new Error("fixture gate did not run");
		expect(upstreamLines(seeded)).toEqual([`src/hooks/extra.ts:1 ${NOT_IN_TABLE}`, `src/tools/index.ts:1 ${NOT_IN_TABLE}`]);
		expect(seeded.sources).toEqual({ production: 4, ompLoaded: 3, nonProduction: 1, tests: 1 });
	});

	test("treats every production file as omp-loaded when an omp-loaded manifest key does not parse", () => {
		if (unparsed === undefined) throw new Error("fixture gate did not run");
		expect(upstreamLines(unparsed)).toEqual([
			`src/hooks/extra.ts:1 ${NOT_IN_TABLE}`,
			`src/service/main.ts:1 ${NOT_IN_TABLE}`,
			`src/tools/index.ts:1 ${NOT_IN_TABLE}`,
		]);
		expect(unparsed.sources).toEqual({ production: 4, ompLoaded: 4, nonProduction: 1, tests: 1 });
	});
});
