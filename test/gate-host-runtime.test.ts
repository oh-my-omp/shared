import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describeFailure, type OmpEntries, stageOf, type UpstreamFailure } from "../lib/gate/model.ts";
import { openTsHost } from "../lib/gate/ts-project.ts";
import { checkUpstreamExports } from "../lib/gate/upstream.ts";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-gate-host-runtime-")));
const root = path.join(scratch, "repo");

function write(relative: string, lines: readonly string[]): string {
	const file = path.join(root, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, [...lines, ""].join("\n"));
	return relative;
}

function lineOf(lines: readonly string[], fragment: string): number {
	const index = lines.findIndex((line) => line.includes(fragment));
	if (index < 0) throw new Error(`fixture has no line holding ${fragment}`);
	return index + 1;
}

write("package.json", [JSON.stringify({ name: "gate-host-runtime-fixture", type: "module" })]);
write("node_modules/@oh-my-pi/pi-coding-agent/package.json", [
	JSON.stringify({ name: "@oh-my-pi/pi-coding-agent", version: "0.0.0", type: "module" }),
]);
write("node_modules/@oh-my-pi/pi-coding-agent/scripts/legacy-pi-virtual-module.ts", [
	"export function collectBundledPiEntries() {",
	"\treturn [",
	...["@oh-my-pi/pi-drift", "@oh-my-pi/pi-drift/tools", "@oh-my-pi/pi-drift/hooked", "@oh-my-pi/pi-drift/broken"].map(
		(key) => `\t\t{ key: "${key}", importSpecifier: "${key}" },`,
	),
	"\t];",
	"}",
]);

write("node_modules/@oh-my-pi/pi-drift/package.json", [
	JSON.stringify({
		name: "@oh-my-pi/pi-drift",
		version: "0.0.0",
		type: "module",
		exports: {
			".": { types: "./lib/index.d.ts", import: "./lib/index.js" },
			"./tools": { types: "./dist/types/tools.d.ts", import: "./src/tools.ts" },
			"./hooked": { types: "./lib/hooked.d.ts", import: "./lib/hooked.js" },
			"./broken": { types: "./lib/broken.d.ts", import: "./lib/broken.js" },
		},
	}),
]);
write("node_modules/@oh-my-pi/pi-drift/lib/index.d.ts", [
	`import type { Orphan } from "../dist/types/orphan";`,
	"export declare class Session {",
	"\tstatic open(): Session;",
	"\tstatic version(): string;",
	"\tget active(): boolean;",
	"\tget mode(): string;",
	"\tsend(text: string): void;",
	"\tflush(): void;",
	"\treset(): void;",
	"\tclose(): void;",
	"}",
	"export declare abstract class Base {",
	"\tabstract run(): void;",
	"}",
	"export declare class Factory {}",
	"export declare function start(): void;",
	"export declare const settings: { readonly level: number };",
	"export declare let later: number | undefined;",
	"export declare function helper(): Session;",
	"export declare function orphan(): Orphan;",
	"declare class Hidden {",
	"\tpoke(): void;",
	"}",
	"export declare function hidden(): Hidden;",
	"export default class Main {",
	"\tboot(): void;",
	"}",
	"export {};",
]);
write("node_modules/@oh-my-pi/pi-drift/dist/types/orphan.d.ts", ["export declare class Orphan {", "\tping(): void;", "}"]);
write("node_modules/@oh-my-pi/pi-drift/lib/index.js", [
	"export class Session {",
	"\tstatic open() {",
	"\t\treturn new Session();",
	"\t}",
	"\tclose() {}",
	"}",
	"export class Base {}",
	"export const Factory = () => ({});",
	"export class start {}",
	"export let later;",
	"export function helper() {",
	"\treturn new Session();",
	"}",
	"export function orphan() {",
	"\treturn {};",
	"}",
	"class Hidden {}",
	"export function hidden() {",
	"\treturn new Hidden();",
	"}",
	"export default class Main {",
	"\tboot() {}",
	"}",
]);
write("node_modules/@oh-my-pi/pi-drift/dist/types/tools.d.ts", [
	"export declare class Toolbox {",
	"\tlist(): string[];",
	"}",
	"export declare function tool(): Toolbox;",
	"export declare function make(): Toolbox;",
]);
write("node_modules/@oh-my-pi/pi-drift/src/tools.ts", [
	"export class Toolbox {",
	"\tlist(): string[] {",
	"\t\treturn [];",
	"\t}",
	"}",
	"export function tool(): Toolbox {",
	"\treturn new Toolbox();",
	"}",
	"export class make {}",
]);
write("node_modules/@oh-my-pi/pi-drift/lib/hooked.d.ts", ["export declare const hooked: boolean;"]);
write("node_modules/@oh-my-pi/pi-drift/lib/hooked.js", ["globalThis.gateFixtureHostLoaded = true;", "export const hooked = true;"]);
write("node_modules/@oh-my-pi/pi-drift/lib/broken.d.ts", ["export declare const ready: boolean;"]);
write("node_modules/@oh-my-pi/pi-drift/lib/broken.js", [`throw new Error("broken at load");`]);

const LEGAL_LINES = [
	`import Main, { Base, helper, hidden, later, orphan, Session } from "@oh-my-pi/pi-drift";`,
	`import { tool } from "@oh-my-pi/pi-drift/tools";`,
	`import type { Toolbox } from "@oh-my-pi/pi-drift/tools";`,
	"export function run(base: Base, box: Toolbox): unknown {",
	"\tconst session = Session.open();",
	"\tsession.close();",
	"\tbase.run();",
	"\thidden().poke();",
	"\torphan().ping();",
	"\tnew Main().boot();",
	"\treturn [helper(), later, tool().list(), box.list()];",
	"}",
];
const LEGAL = write("src/legal.ts", LEGAL_LINES);

const DRIFT_LINES = [
	`import { Factory, Session, settings, start } from "@oh-my-pi/pi-drift";`,
	`import { make } from "@oh-my-pi/pi-drift/tools";`,
	"export function drift(): unknown {",
	"\tconst session = Session.open();",
	`\tsession.send("x");`,
	"\tSession.version();",
	"\tstart();",
	"\tmake();",
	"\treturn [session.active, settings.level, new Factory()];",
	"}",
];
const DRIFT = write("src/drift.ts", DRIFT_LINES);

const BYPASS_LINES = [
	`import * as drift from "@oh-my-pi/pi-drift";`,
	`import type * as DriftModule from "@oh-my-pi/pi-drift";`,
	`import type { Session } from "@oh-my-pi/pi-drift";`,
	`export { start as begin } from "@oh-my-pi/pi-drift";`,
	`export type Guard = Pick<typeof DriftModule, "settings">;`,
	"export function viaParameter({ mode }: Session): string {",
	"\treturn mode;",
	"}",
	"export async function bypass(session: Session): Promise<unknown> {",
	"\tconst { send } = session;",
	"\tconst { active: live } = session;",
	"\tconst alias = session;",
	"\talias.flush();",
	`\tconst viaIndex = session["reset"];`,
	`\tconst loaded = await import("@oh-my-pi/pi-drift");`,
	"\treturn [send, live, viaIndex, drift.settings, loaded.settings];",
	"}",
];
const BYPASS = write("src/bypass.ts", BYPASS_LINES);

const BROKEN = write("src/broken.ts", [`import { ready } from "@oh-my-pi/pi-drift/broken";`, "export const isReady = ready;"]);

const HOOKED = write("src/hooked.ts", [`import { hooked } from "@oh-my-pi/pi-drift/hooked";`, "export const isHooked = hooked;"]);

const EVERY_SOURCE: OmpEntries = { kind: "every-source" };
const host = openTsHost(root);

afterAll(async () => {
	await host.close();
	rmSync(scratch, { recursive: true, force: true });
});

function gated(production: string) {
	return checkUpstreamExports({
		root,
		entries: EVERY_SOURCE,
		manifest: undefined,
		sources: { production: [production], nonProduction: [], tests: [] },
		host,
	});
}

function brief(failure: UpstreamFailure): string {
	switch (failure.kind) {
		case "runtime-export-missing":
			return `${failure.kind} ${failure.site.file}:${failure.site.line} ${failure.symbol}`;
		case "runtime-export-kind":
			return `${failure.kind} ${failure.site.file}:${failure.site.line} ${failure.symbol}: declared ${failure.declared}, found ${failure.found}`;
		case "runtime-member-missing":
			return `${failure.kind} ${failure.site.file}:${failure.site.line} ${failure.owner}${failure.placement === "static" ? "." : "#"}${failure.member} (${failure.access})`;
		default:
			return describeFailure(failure);
	}
}

describe("host runtime reflection", () => {
	test("a repository whose host imports and class members exist at runtime with their declared kind passes, abstract and unexported class members aside", async () => {
		const result = await gated(LEGAL);
		expect(result.failures.map(brief)).toEqual([]);
		expect(result.hostRuntime).toEqual({ exports: 8, members: 4, unlocated: 1 });
	});

	test("a removed export, a declared function that is a class, a declared class that is no constructor, a TypeScript view that differs from the runtime source, and removed methods, statics and accessors fail at their sites", async () => {
		const result = await gated(DRIFT);
		const at = (fragment: string) => `src/drift.ts:${lineOf(DRIFT_LINES, fragment)}`;
		expect(result.failures.map(brief)).toEqual([
			`runtime-export-kind ${at("import {")} Factory: declared class, found a function that is not a constructor`,
			`runtime-export-missing ${at("import {")} settings`,
			`runtime-export-kind ${at("import {")} start: declared function, found a class`,
			`runtime-export-kind ${at("import { make }")} make: declared function, found a class`,
			`runtime-member-missing ${at("session.send")} Session#send (method)`,
			`runtime-member-missing ${at("Session.version")} Session.version (method)`,
			`runtime-member-missing ${at("session.active")} Session#active (accessor)`,
		]);
		expect(new Set(result.failures.map(stageOf))).toEqual(new Set(["upstream-exports"]));
	});

	test("re-exports, Pick keys, namespace and dynamic import() members, destructuring, renamed and parameter destructuring, aliases and element access are all reflected", async () => {
		const result = await gated(BYPASS);
		const at = (fragment: string) => `src/bypass.ts:${lineOf(BYPASS_LINES, fragment)}`;
		expect(result.failures.map(brief).sort()).toEqual(
			[
				`runtime-export-kind ${at("start as begin")} start: declared function, found a class`,
				`runtime-export-missing ${at("Pick<typeof DriftModule")} settings`,
				`runtime-export-missing ${at("drift.settings")} settings`,
				`runtime-export-missing ${at("loaded.settings")} settings`,
				`runtime-member-missing ${at("{ mode }")} Session#mode (accessor)`,
				`runtime-member-missing ${at("const { send }")} Session#send (method)`,
				`runtime-member-missing ${at("active: live")} Session#active (accessor)`,
				`runtime-member-missing ${at("alias.flush")} Session#flush (method)`,
				`runtime-member-missing ${at(`session["reset"]`)} Session#reset (method)`,
			].sort(),
		);
	});

	test("reflecting on a host module leaves what it does while loading out of the gate's own process", async () => {
		const result = await gated(HOOKED);
		expect(result.failures.map(brief)).toEqual([]);
		expect(result.hostRuntime.exports).toBe(1);
		expect(Object.hasOwn(globalThis, "gateFixtureHostLoaded")).toBe(false);
	});

	test("a host module that throws while loading fails its import site with the load error", async () => {
		const result = await gated(BROKEN);
		expect(result.failures.map((failure) => [failure.kind, "site" in failure ? `${failure.site.file}:${failure.site.line}` : ""])).toEqual([
			["runtime-unloadable", "src/broken.ts:1"],
		]);
		expect(result.failures.map(describeFailure).join("\n")).toContain("broken at load");
	});
});
