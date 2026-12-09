import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkHostInternals, type HostInternalsFailure, probeTests } from "../lib/gate/host-internals.ts";
import { openTsHost } from "../lib/gate/ts-project.ts";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-gate-host-internals-")));
const root = path.join(scratch, "repo");

function write(relative: string, lines: readonly string[]): string {
	const file = path.join(root, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, [...lines, ""].join("\n"));
	return relative;
}

mkdirSync(root, { recursive: true });
symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(root, "node_modules"));
writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "gate-host-internals-fixture" }));

const BOUNDARY = write("src/host-internals.ts", [
	`import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`export const sessionModule = import.meta.resolve("@oh-my-pi/pi-coding-agent/session/agent-session");`,
	`export function hiddenMember(session: AgentSession): unknown {`,
	`	return Reflect.get(session, "hidden");`,
	`}`,
]);
const UNPROBED = write("src/host-jobs.ts", [
	`import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`export function jobs(session: AgentSession | undefined): unknown {`,
	`	return session === undefined ? undefined : Reflect.get(session, "hiddenJobs");`,
	`}`,
]);
const OUTSIDE = write("src/feature.ts", [
	`import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";`,
	`import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`import type * as SessionModule from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`const proto = InteractiveMode.prototype;`,
	`Object.defineProperty(proto, "expandedTools", { value: true });`,
	`Object.defineProperty(InteractiveMode.prototype, "collapsed", { value: false });`,
	`export const utilsEntry = import.meta.resolve("@oh-my-pi/pi-utils");`,
	`const HIDDEN = "hiddenQueue";`,
	`const BRAND = Symbol("brand");`,
	`export function touch(session: AgentSession, module: typeof SessionModule, key: string): unknown[] {`,
	`	Object.defineProperty(Object.getPrototypeOf(session), "patched", { value: true });`,
	`	Object.defineProperty(session, BRAND, { value: true });`,
	`	return [`,
	`		Reflect.get(session, HIDDEN),`,
	"		Reflect.get(module, `HiddenSessionExport`),",
	`		Reflect.get(session, "sessionId"),`,
	`		Reflect.get(session, BRAND),`,
	`		Reflect.get(session, key),`,
	`		Reflect.get(globalThis, "Bun"),`,
	`		Reflect.get({ a: 1 }, "b"),`,
	`	];`,
	`}`,
	`class Own {}`,
	`Object.defineProperty(Own.prototype, "tag", { value: "own" });`,
	`export const sibling = import.meta.resolve("./host-jobs.ts");`,
]);
const PATCH = write("src/patch.ts", [
	`import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";`,
	`Object.defineProperty(InteractiveMode.prototype, "patched", { value: true });`,
]);
const INTERACTIVE_MODE = write("src/interactive-mode.ts", [
	`import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";`,
	`import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`const proto = InteractiveMode.prototype;`,
	`Object.defineProperty(proto, "setToolsExpanded", { value: () => undefined });`,
	`export function queue(session: AgentSession): unknown {`,
	`	return Reflect.get(session, "hiddenQueue");`,
	`}`,
]);
const AGENT_SESSION = write("src/agent-session.ts", [
	`import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`import type * as SessionModule from "@oh-my-pi/pi-coding-agent/session/agent-session";`,
	`export const sessionFile = import.meta.resolve("@oh-my-pi/pi-coding-agent/session/agent-session.ts");`,
	`export function hidden(session: AgentSession, module: typeof SessionModule): unknown[] {`,
	`	return [Reflect.get(session, "hiddenQueue"), Reflect.get(module, "HiddenSessionExport")];`,
	`}`,
]);
const PI_UTILS = write("src/pi-utils.ts", [`export const utilsEntry = import.meta.resolve("@oh-my-pi/pi-utils");`]);
const CLEAN = write("src/clean.ts", [`export const answer = 42;`]);
const PROBE = write("test/host-internals.test.ts", [
	`import { sessionModule } from "../src/host-internals.ts";`,
	`import "../src/patch.ts";`,
	`export const probed = sessionModule;`,
]);
const OTHER_TEST = write("test/feature.test.ts", [`import "../src/host-jobs.ts";`]);

const host = openTsHost(root);

afterAll(async () => {
	await host.close();
	rmSync(scratch, { recursive: true, force: true });
});

async function reaches(production: readonly string[], tests: readonly string[]): Promise<string[]> {
	const project = await host.open([...production, ...tests].map((file) => path.join(root, file)));
	const failures: HostInternalsFailure[] = await checkHostInternals({
		root,
		production: production.map((file) => path.join(root, file)),
		tests,
		project,
	});
	return failures.map((failure) =>
		failure.kind === "host-internals-outside-boundary"
			? `${failure.kind} ${failure.file}:${failure.line} ${failure.reach} ${failure.subject}`
			: `${failure.kind} ${failure.file}:${failure.line} ${failure.reach}`,
	);
}

describe("probeTests", () => {
	test("keeps only host-* test files as reflection probes", () => {
		expect(
			probeTests([
				"test/host-internals.test.ts",
				"tests/host-surface-probe.spec.tsx",
				"src/host-jobs.test.ts",
				"test/feature.test.ts",
				"test/ghost-internals.test.ts",
			]),
		).toEqual(["test/host-internals.test.ts", "tests/host-surface-probe.spec.tsx", "src/host-jobs.test.ts"]);
	});
});

describe("checkHostInternals", () => {
	test("passes reaches in host-* modules, probe-imported modules and modules named after what they reach, and fails the rest", async () => {
		expect(
			await reaches([BOUNDARY, UNPROBED, OUTSIDE, PATCH, INTERACTIVE_MODE, AGENT_SESSION, PI_UTILS, CLEAN], [PROBE, OTHER_TEST]),
		).toEqual([
			"host-internals-outside-boundary src/feature.ts:5 define-property interactive-mode",
			"host-internals-outside-boundary src/feature.ts:6 define-property interactive-mode",
			"host-internals-outside-boundary src/feature.ts:7 import-meta-resolve pi-utils",
			"host-internals-outside-boundary src/feature.ts:11 define-property agent-session",
			"host-internals-outside-boundary src/feature.ts:14 reflect-get agent-session",
			"host-internals-outside-boundary src/feature.ts:15 reflect-get agent-session",
			"host-internals-outside-boundary src/interactive-mode.ts:6 reflect-get agent-session",
		]);
	});

	test("fails every boundary reach as unprobed when the repository has no host probe test", async () => {
		expect(await reaches([BOUNDARY, UNPROBED, PATCH, INTERACTIVE_MODE, PI_UTILS], [OTHER_TEST])).toEqual([
			"host-internals-unprobed src/host-internals.ts:2 import-meta-resolve",
			"host-internals-unprobed src/host-internals.ts:4 reflect-get",
			"host-internals-unprobed src/host-jobs.ts:3 reflect-get",
			"host-internals-unprobed src/interactive-mode.ts:4 define-property",
			"host-internals-outside-boundary src/interactive-mode.ts:6 reflect-get agent-session",
			"host-internals-outside-boundary src/patch.ts:2 define-property interactive-mode",
			"host-internals-unprobed src/pi-utils.ts:1 import-meta-resolve",
		]);
	});
});
