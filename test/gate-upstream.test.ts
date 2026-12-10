import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Manifest, parseManifest } from "../lib/deps.ts";
import { type OmpEntries, stageOf, type UpstreamFailure } from "../lib/gate/model.ts";
import { openTsHost } from "../lib/gate/ts-project.ts";
import { checkUpstreamExports, type UpstreamOutcome } from "../lib/gate/upstream.ts";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-gate-upstream-")));
const root = path.join(scratch, "repo");

function write(relative: string, text: string, base = root): string {
	const file = path.join(base, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
	return relative;
}

mkdirSync(root, { recursive: true });
symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(root, "node_modules"));
writeFileSync(
	path.join(root, "package.json"),
	JSON.stringify({ name: "gate-upstream-fixture", devDependencies: { "@oh-my-pi/omptype": "latest" } }),
);

const PASSING = write(
	"agent/passing.ts",
	[
		`import { z } from "@oh-my-pi/pi-coding-agent";`,
		`import { z as omptypeZ } from "@oh-my-pi/omptype/zod";`,
		`import agentCore = require("@oh-my-pi/pi-agent-core");`,
		`import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";`,
		`export * from "@oh-my-pi/pi-coding-agent/async";`,
		`export * as asyncApi from "@oh-my-pi/pi-coding-agent/async";`,
		``,
	].join("\n"),
);
const BROKEN = write(
	"agent/broken.ts",
	[
		`import "@oh-my-pi/pi-wire";`,
		`import { sdkEntry } from "@oh-my-pi/pi-coding-agent/sdk";`,
		`import { missingValue, ZodLikeSchema } from "@oh-my-pi/omptype/zod";`,
		`import type { NoSuchType } from "@oh-my-pi/pi-coding-agent";`,
		`void import("@oh-my-pi/pi-coding-agent/sdk");`,
		``,
	].join("\n"),
);
const INTERNAL = write("test/internal.ts", `import { sdkEntry } from "@oh-my-pi/pi-coding-agent/sdk";\n`);
const UNMANIFESTED = write(
	"agent/unmanifested.ts",
	[`import { z } from "@oh-my-pi/omptype/zod";`, `import "@oh-my-pi/pi-wire";`, ``].join("\n"),
);

const MEMBERS = write(
	"agent/members.ts",
	[
		`import * as utils from "@oh-my-pi/pi-utils";`,
		`import type * as UtilsModule from "@oh-my-pi/pi-utils";`,
		`import type * as Agent from "@oh-my-pi/pi-coding-agent";`,
		`export const logger = utils.logger;`,
		`export const absent = utils["notExportedByUtils"];`,
		`export const { getAgentDir, alsoAbsent } = utils;`,
		`export type Guard = Partial<Pick<typeof UtilsModule, "logger" | "pickedAbsent">>;`,
		`export type ShimGuard = Pick<typeof Agent, "keyText" | "shimAbsent">;`,
		`export async function load(): Promise<unknown> {`,
		`	const { logger: dynamicLogger, dynamicAbsent } = await import("@oh-my-pi/pi-utils");`,
		`	const module = await import("@oh-my-pi/pi-utils");`,
		`	const fromBinding = module.boundAbsent;`,
		`	const awaited = (await import("@oh-my-pi/pi-utils")).awaitedAbsent;`,
		`	const thenned = await import("@oh-my-pi/pi-utils").then((loaded) => loaded.thenAbsent);`,
		`	const untracked = await Promise.all([import("@oh-my-pi/pi-utils")]);`,
		`	return [dynamicLogger, dynamicAbsent, module.logger, fromBinding, awaited, thenned, untracked];`,
		`}`,
		``,
	].join("\n"),
);
const HOST_TYPES = write(
	"agent/host-types.ts",
	[`import type * as UtilsModule from "@oh-my-pi/pi-utils";`, `export type { UtilsModule };`, ``].join("\n"),
);
const PARTIAL = write(
	"agent/partial.ts",
	[
		`import type * as UtilsModule from "@oh-my-pi/pi-utils";`,
		`import type { UtilsModule as Reexported } from "./host-types.ts";`,
		`export type Bare = Partial<typeof UtilsModule>;`,
		`export type ViaImportType = Partial<typeof import("@oh-my-pi/pi-utils")>;`,
		`export type ViaReexport = Partial<typeof Reexported>;`,
		`export type Guarded = Partial<Pick<typeof UtilsModule, "logger">>;`,
		`export type ReexportPick = Partial<Pick<typeof Reexported, "reexportAbsent">>;`,
		`export type Local = Partial<{ readonly a: 1 }>;`,
		`export async function load(): Promise<unknown> {`,
		`	const loose: Partial<typeof UtilsModule> = await import("@oh-my-pi/pi-utils");`,
		`	return loose.looseAbsent;`,
		`}`,
		``,
	].join("\n"),
);
const OMPTYPE = write(
	"agent/omptype.ts",
	[
		`import { z } from "@oh-my-pi/omptype/zod";`,
		`import { nothing } from "@oh-my-pi/omptype/no-such-module";`,
		`export const used = [z, nothing];`,
		``,
	].join("\n"),
);

const grown = path.join(scratch, "grown");
const grownAgent = path.join(grown, "node_modules", "@oh-my-pi", "pi-coding-agent");
const grownFresh = path.join(grown, "node_modules", "@oh-my-pi", "pi-fresh");
write("package.json", JSON.stringify({ name: "@oh-my-pi/pi-coding-agent", version: "0.0.0", type: "module" }), grownAgent);
write(
	"scripts/legacy-pi-virtual-module.ts",
	[
		"export function collectBundledPiEntries() {",
		`\treturn [{ key: "@oh-my-pi/pi-fresh", importSpecifier: "@oh-my-pi/pi-fresh" }, { key: "@oh-my-pi/pi-fresh/listed", importSpecifier: "@oh-my-pi/pi-fresh/listed" }];`,
		"}",
		"",
	].join("\n"),
	grownAgent,
);
write(
	"package.json",
	JSON.stringify({
		name: "@oh-my-pi/pi-fresh",
		version: "0.0.0",
		type: "module",
		exports: { ".": "./index.ts", "./listed": "./listed.ts", "./unlisted": "./unlisted.ts" },
	}),
	grownFresh,
);
write("index.ts", "export const root = 1;\n", grownFresh);
write("listed.ts", "export const listed = 1;\n", grownFresh);
write("unlisted.ts", "export const unlisted = 1;\n", grownFresh);
write("package.json", JSON.stringify({ name: "grown" }), grown);
const GROWN = write(
	"index.ts",
	[
		`import { root } from "@oh-my-pi/pi-fresh";`,
		`import { listed } from "@oh-my-pi/pi-fresh/listed";`,
		`import { unlisted } from "@oh-my-pi/pi-fresh/unlisted";`,
		`export const used = [root, listed, unlisted];`,
		``,
	].join("\n"),
	grown,
);

const plugins = path.join(scratch, "plugins");
const terminal = path.join(plugins, "node_modules", "omp-fake-terminal");
write("package.json", JSON.stringify({ name: "omp-fake-terminal", type: "module" }), terminal);
write("src/host.ts", "export function startTerminal(): void {}\nexport type TerminalId = string;\n", terminal);
write(
	"package.json",
	JSON.stringify({ name: "omp-fake-remote", devDependencies: { "omp-fake-terminal": "github:oh-my-omp/omp-fake-terminal" } }),
	plugins,
);
const REMOTE = write(
	"src/remote.ts",
	[
		`import { startTerminal, stopTerminal } from "omp-fake-terminal/src/host.ts";`,
		`import type { TerminalGone, TerminalId } from "omp-fake-terminal/src/host.ts";`,
		`import { gone } from "omp-fake-terminal/src/gone.ts";`,
		`import * as terminalHost from "omp-fake-terminal/src/host.ts";`,
		`import { undeclared } from "omp-undeclared/src/x.ts";`,
		`import { own } from "omp-fake-remote/src/own.ts";`,
		`export const used = [startTerminal, stopTerminal, gone, terminalHost.startTerminal, terminalHost.namespaceAbsent, undeclared, own];`,
		`export type Ids = [TerminalId, TerminalGone];`,
		``,
	].join("\n"),
	plugins,
);

const EVERY_SOURCE: OmpEntries = { kind: "every-source" };

const host = openTsHost(root);
const declared = manifestFor({ devDependencies: { "@oh-my-pi/omptype": "latest" } });
const zodTarget = Bun.resolveSync("@oh-my-pi/omptype/zod", path.join(root, "package.json"));

const split = path.join(scratch, "split");
mkdirSync(split, { recursive: true });
symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(split, "node_modules"));
writeFileSync(
	path.join(split, "package.json"),
	JSON.stringify({
		name: "gate-split-fixture",
		omp: { extensions: ["./src/extension/index.ts"] },
		dependencies: { "@oh-my-pi/pi-coding-agent": "latest" },
	}),
);
const SPLIT_ENTRY = write(
	"src/extension/index.ts",
	`import { loadedTheme } from "./loaded.ts";\nexport default function plugin(): void {\n\tvoid loadedTheme;\n}\n`,
	split,
);
const SPLIT_TYPED = write(
	"src/extension/typed.ts",
	`import type { ServiceStart } from "../service/standalone.ts";\nexport default function plugin(start?: ServiceStart): void {\n\tvoid start;\n}\n`,
	split,
);
const SPLIT_DYNAMIC = write(
	"src/extension/dynamic.ts",
	`export default async function plugin(name: string): Promise<void> {\n\tawait import(name);\n}\n`,
	split,
);
const SPLIT_LOADED = write(
	"src/extension/loaded.ts",
	`import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";\nexport const loadedTheme = initTheme;\n`,
	split,
);
const SPLIT_STANDALONE = write(
	"src/service/standalone.ts",
	`import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";\nexport type ServiceStart = typeof initTheme;\nexport const start: ServiceStart = initTheme;\n`,
	split,
);
const SPLIT_UNDECLARED = write(
	"src/service/undeclared.ts",
	`import { logger } from "@oh-my-pi/pi-utils";\nexport const log = logger;\n`,
	split,
);
const SPLIT_MISSING = write(
	"src/service/missing.ts",
	`import { nothing } from "@oh-my-pi/pi-coding-agent/no-such-module";\nexport const value = nothing;\n`,
	split,
);
const SPLIT_ENTRIES: OmpEntries = { kind: "manifest-entries", entries: ["src/extension/index.ts"] };
const splitHost = openTsHost(split);
const splitDeclared = manifestFor({ dependencies: { "@oh-my-pi/pi-coding-agent": "latest" } });

afterAll(async () => {
	await host.close();
	await splitHost.close();
	rmSync(scratch, { recursive: true, force: true });
});

function manifestFor(value: object): Manifest {
	const parsed = parseManifest(JSON.stringify(value));
	if (!parsed.ok) throw new Error("fixture package.json must parse");
	return parsed.manifest;
}

function sources(
	production: readonly string[],
	nonProduction: readonly string[] = [],
): {
	readonly production: readonly string[];
	readonly nonProduction: readonly string[];
	readonly tests: readonly string[];
} {
	return { production, nonProduction, tests: [] };
}

function staticOutcome({ failures, nonProduction, ompLoaded }: UpstreamOutcome) {
	return { failures, nonProduction, ompLoaded };
}

describe("checkUpstreamExports", () => {
	test("accepts the bundled root shim, declared wildcard subpaths and type-only imports", async () => {
		const result = await checkUpstreamExports({
			root,
			entries: EVERY_SOURCE,
			manifest: declared,
			sources: sources([PASSING]),
			host,
		});
		expect(staticOutcome(result)).toEqual({ failures: [], nonProduction: [], ompLoaded: 1 });
	});

	test("separates bundled subpaths, undeclared packages and absent symbols, reporting non-production sites apart", async () => {
		const result = await checkUpstreamExports({
			root,
			entries: EVERY_SOURCE,
			manifest: declared,
			sources: sources([BROKEN], [INTERNAL]),
			host,
		});
		expect(result.failures).toEqual([
			{
				kind: "undeclared-package",
				site: { file: "agent/broken.ts", line: 1, specifier: "@oh-my-pi/pi-wire" },
				package: "@oh-my-pi/pi-wire",
			},
			{
				kind: "unbundled-subpath",
				site: { file: "agent/broken.ts", line: 2, specifier: "@oh-my-pi/pi-coding-agent/sdk" },
				package: "@oh-my-pi/pi-coding-agent",
			},
			{
				kind: "type-only-export",
				site: { file: "agent/broken.ts", line: 3, specifier: "@oh-my-pi/omptype/zod" },
				symbol: "ZodLikeSchema",
				target: zodTarget,
			},
			{
				kind: "missing-export",
				site: { file: "agent/broken.ts", line: 3, specifier: "@oh-my-pi/omptype/zod" },
				symbol: "missingValue",
				target: zodTarget,
			},
			{
				kind: "missing-type-export",
				site: { file: "agent/broken.ts", line: 4, specifier: "@oh-my-pi/pi-coding-agent" },
				symbol: "NoSuchType",
				target: "@oh-my-pi/pi-coding-agent",
			},
			{
				kind: "unbundled-subpath",
				site: { file: "agent/broken.ts", line: 5, specifier: "@oh-my-pi/pi-coding-agent/sdk" },
				package: "@oh-my-pi/pi-coding-agent",
			},
		]);
		expect(result.nonProduction).toEqual([
			{
				kind: "unbundled-subpath",
				site: { file: "test/internal.ts", line: 1, specifier: "@oh-my-pi/pi-coding-agent/sdk" },
				package: "@oh-my-pi/pi-coding-agent",
			},
		]);
	});

	test("reports one module-table failure and stops path and symbol checks when the host module table is unavailable", async () => {
		const isolated = path.join(scratch, "without-host");
		write(UNMANIFESTED, `import { z } from "@oh-my-pi/omptype/zod";\nimport "@oh-my-pi/pi-wire";\n`, isolated);
		const result = await checkUpstreamExports({
			root: isolated,
			entries: EVERY_SOURCE,
			manifest: declared,
			sources: sources([UNMANIFESTED]),
			host,
		});
		expect(result.nonProduction).toEqual([]);
		expect(result.failures.map((failure) => failure.kind)).toEqual(["module-table-unavailable"]);
		const [failure] = result.failures;
		if (failure?.kind !== "module-table-unavailable") throw new Error("expected a module table failure");
		expect(failure.reason).toContain("pi-coding-agent");
	});

	test("reads host value exports with the host's resolution, not the repository's NodeNext tsconfig", async () => {
		const nodeNext = path.join(scratch, "node-next");
		write("index.ts", `import { logger, getAgentDir } from "@oh-my-pi/pi-utils";\nexport const used = [logger, getAgentDir];\n`, nodeNext);
		symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(nodeNext, "node_modules"));
		writeFileSync(path.join(nodeNext, "package.json"), JSON.stringify({ name: "node-next", type: "module" }));
		writeFileSync(
			path.join(nodeNext, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ES2022", strict: true, noEmit: true },
			}),
		);
		const nodeNextHost = openTsHost(nodeNext);
		try {
			expect(
				staticOutcome(
					await checkUpstreamExports({
						root: nodeNext,
						entries: EVERY_SOURCE,
						manifest: undefined,
						sources: sources(["index.ts"]),
						host: nodeNextHost,
					}),
				),
			).toEqual({
				failures: [],
				nonProduction: [],
				ompLoaded: 1,
			});
		} finally {
			await nodeNextHost.close();
		}
	});

	test("takes omptype as bundled from the module table and rejects a non-bundled @oh-my-pi package no manifest declares", async () => {
		const result = await checkUpstreamExports({
			root,
			entries: EVERY_SOURCE,
			manifest: undefined,
			sources: sources([UNMANIFESTED]),
			host,
		});
		expect(staticOutcome(result)).toEqual({
			failures: [
				{
					kind: "undeclared-package",
					site: { file: "agent/unmanifested.ts", line: 2, specifier: "@oh-my-pi/pi-wire" },
					package: "@oh-my-pi/pi-wire",
				},
			],
			nonProduction: [],
			ompLoaded: 1,
		});
	});
});

function missing(result: { readonly failures: readonly UpstreamFailure[] }): string[] {
	return result.failures.map((failure) => {
		switch (failure.kind) {
			case "missing-export":
			case "type-only-export":
			case "missing-type-export":
				return `${failure.kind} ${failure.site.file}:${failure.site.line} ${failure.symbol}`;
			case "partial-host-module":
				return `${failure.kind} ${failure.file}:${failure.line} ${failure.text}`;
			case "module-table-unavailable":
				return `${failure.kind} ${failure.reason}`;
			default:
				return `${failure.kind} ${failure.site.file}:${failure.site.line} ${failure.site.specifier}`;
		}
	});
}

describe("checkUpstreamExports member-level checks", () => {
	test("checks namespace members, destructuring, Pick keys and dynamic import() uses against the runtime target", async () => {
		const result = await checkUpstreamExports({ root, entries: EVERY_SOURCE, manifest: declared, sources: sources([MEMBERS]), host });
		expect(missing(result)).toEqual([
			"missing-export agent/members.ts:5 notExportedByUtils",
			"missing-export agent/members.ts:6 alsoAbsent",
			"missing-export agent/members.ts:7 pickedAbsent",
			"missing-export agent/members.ts:8 shimAbsent",
			"missing-export agent/members.ts:10 dynamicAbsent",
			"missing-export agent/members.ts:12 boundAbsent",
			"missing-export agent/members.ts:13 awaitedAbsent",
			"missing-export agent/members.ts:14 thenAbsent",
		]);
		const shim = result.failures.find((failure) => failure.kind === "missing-export" && failure.symbol === "shimAbsent");
		expect(shim?.kind === "missing-export" ? shim.target : "").toEndWith("legacy-pi-coding-agent-shim.ts");
	});

	test("fails a bare Partial<typeof M> over a host module in any spelling and keeps Partial<Pick<typeof M, ...>>", async () => {
		const result = await checkUpstreamExports({
			root,
			entries: EVERY_SOURCE,
			manifest: declared,
			sources: sources([PARTIAL, HOST_TYPES]),
			host,
		});
		expect(missing(result)).toEqual([
			"partial-host-module agent/partial.ts:3 Partial<typeof UtilsModule>",
			'partial-host-module agent/partial.ts:4 Partial<typeof import("@oh-my-pi/pi-utils")>',
			"partial-host-module agent/partial.ts:5 Partial<typeof Reexported>",
			"missing-export agent/partial.ts:7 reexportAbsent",
			"partial-host-module agent/partial.ts:10 Partial<typeof UtilsModule>",
			"missing-export agent/partial.ts:11 looseAbsent",
		]);
	});

	test("reads omptype subpaths the installed manifest exports only under bun conditions, and still fails a missing one", async () => {
		const result = await checkUpstreamExports({ root, entries: EVERY_SOURCE, manifest: undefined, sources: sources([OMPTYPE]), host });
		expect(missing(result)).toEqual(["unbundled-subpath agent/omptype.ts:2 @oh-my-pi/omptype/no-such-module"]);
	});
});

describe("checkUpstreamExports with a module table that grows a bundled package", () => {
	test("treats every package the table names as bundled without a declaration and fails its unlisted subpaths", async () => {
		const grownHost = openTsHost(grown);
		try {
			const result = await checkUpstreamExports({
				root: grown,
				entries: EVERY_SOURCE,
				manifest: undefined,
				sources: sources([GROWN]),
				host: grownHost,
			});
			expect(missing(result)).toEqual(["unbundled-subpath index.ts:3 @oh-my-pi/pi-fresh/unlisted"]);
		} finally {
			await grownHost.close();
		}
	});
});

describe("checkUpstreamExports cross-plugin imports", () => {
	test("resolves other omp-* packages, checks their exported values, types and namespace members, and ignores its own name", async () => {
		const pluginHost = openTsHost(plugins);
		try {
			const result = await checkUpstreamExports({
				root: plugins,
				entries: EVERY_SOURCE,
				manifest: manifestFor({ devDependencies: { "omp-fake-terminal": "github:oh-my-omp/omp-fake-terminal" } }),
				sources: sources([REMOTE]),
				host: pluginHost,
			});
			expect(missing(result)).toEqual([
				"missing-export src/remote.ts:1 stopTerminal",
				"missing-type-export src/remote.ts:2 TerminalGone",
				"unresolved-target src/remote.ts:3 omp-fake-terminal/src/gone.ts",
				"undeclared-package src/remote.ts:5 omp-undeclared/src/x.ts",
				"missing-export src/remote.ts:7 namespaceAbsent",
			]);
			expect(result.failures.map(stageOf)).toEqual(Array(5).fill("cross-plugin-exports"));
		} finally {
			await pluginHost.close();
		}
	});
});

describe("checkUpstreamExports on a plugin whose bin runs apart from omp", () => {
	test("checks a source only the bin reaches as an ordinary declared package and keeps the module table for the entry's closure", async () => {
		const result = await checkUpstreamExports({
			root: split,
			entries: SPLIT_ENTRIES,
			manifest: splitDeclared,
			sources: sources([SPLIT_ENTRY, SPLIT_LOADED, SPLIT_STANDALONE]),
			host: splitHost,
		});
		expect(staticOutcome(result)).toEqual({
			failures: [
				{
					kind: "unbundled-subpath",
					site: { file: "src/extension/loaded.ts", line: 1, specifier: "@oh-my-pi/pi-coding-agent/ui/theme/service" },
					package: "@oh-my-pi/pi-coding-agent",
				},
			],
			nonProduction: [],
			ompLoaded: 2,
		});
	});

	test("fails a bin-only import of an undeclared package and of a subpath the installed package lacks", async () => {
		const result = await checkUpstreamExports({
			root: split,
			entries: SPLIT_ENTRIES,
			manifest: splitDeclared,
			sources: sources([SPLIT_ENTRY, SPLIT_LOADED, SPLIT_MISSING, SPLIT_UNDECLARED]),
			host: splitHost,
		});
		expect(result.failures.filter((failure) => failure.kind !== "unbundled-subpath").map((failure) => failure.kind)).toEqual([
			"unresolved-target",
			"undeclared-package",
		]);
		expect(result.failures.filter((failure) => failure.kind === "undeclared-package")).toEqual([
			{
				kind: "undeclared-package",
				site: { file: "src/service/undeclared.ts", line: 1, specifier: "@oh-my-pi/pi-utils" },
				package: "@oh-my-pi/pi-utils",
			},
		]);
		const [unresolved] = result.failures.filter((failure) => failure.kind === "unresolved-target");
		expect(unresolved?.kind === "unresolved-target" ? unresolved.site : undefined).toEqual({
			file: "src/service/missing.ts",
			line: 1,
			specifier: "@oh-my-pi/pi-coding-agent/no-such-module",
		});
	});

	test("keeps a bin source out of the closure when the entry imports it with import type only", async () => {
		const result = await checkUpstreamExports({
			root: split,
			entries: { kind: "manifest-entries", entries: ["src/extension/typed.ts"] },
			manifest: splitDeclared,
			sources: sources([SPLIT_TYPED, SPLIT_STANDALONE]),
			host: splitHost,
		});
		expect(staticOutcome(result)).toEqual({ failures: [], nonProduction: [], ompLoaded: 1 });
	});

	test("treats every production source as omp-loaded when the entry's closure imports a computed specifier", async () => {
		const result = await checkUpstreamExports({
			root: split,
			entries: { kind: "manifest-entries", entries: ["src/extension/dynamic.ts"] },
			manifest: splitDeclared,
			sources: sources([SPLIT_DYNAMIC, SPLIT_STANDALONE]),
			host: splitHost,
		});
		expect(staticOutcome(result)).toEqual({
			failures: [
				{
					kind: "unbundled-subpath",
					site: { file: "src/service/standalone.ts", line: 1, specifier: "@oh-my-pi/pi-coding-agent/ui/theme/service" },
					package: "@oh-my-pi/pi-coding-agent",
				},
			],
			nonProduction: [],
			ompLoaded: 2,
		});
	});
});
