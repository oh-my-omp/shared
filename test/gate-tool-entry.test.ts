import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GateFailure } from "../lib/gate/model.ts";
import { checkToolEntry } from "../lib/gate/tool-entry.ts";
import { openTsHost } from "../lib/gate/ts-project.ts";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-gate-tool-entry-")));
const root = path.join(scratch, "repo");

function write(relative: string, lines: readonly string[]): string {
	const file = path.join(root, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, [...lines, ""].join("\n"));
	return file;
}

mkdirSync(root, { recursive: true });
symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(root, "node_modules"));
writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "gate-tool-entry-fixture" }));
write("omomp-shared/tool-entry.ts", [
	"export function omompTool<Definition>(definition: Definition): Definition {",
	"\treturn definition;",
	"}",
	"export function nativeToolIncrement<Definition>(session: object, owner: string, name: string, increment: Definition): Definition {",
	"\treturn increment;",
	"}",
]);

const INCREMENT = write("increment.ts", [
	`import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";`,
	`import { nativeToolIncrement } from "./omomp-shared/tool-entry.ts";`,
	`declare const session: object;`,
	`declare const definition: Parameters<ExtensionAPI["registerTool"]>[0];`,
	`export default function plugin(pi: ExtensionAPI): void {`,
	`	pi.registerTool(nativeToolIncrement(session, "owner", "bash", definition));`,
	`	pi.registerTool(definition);`,
	`}`,
	`export const seat = { customTools: [nativeToolIncrement(session, "owner", "bash", definition)] };`,
]);

const REGISTER = write("register.ts", [
	`import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";`,
	`import { omompTool } from "./omomp-shared/tool-entry.ts";`,
	`declare const definition: Parameters<ExtensionAPI["registerTool"]>[0];`,
	`export default function plugin(pi: ExtensionAPI): void {`,
	`	pi.registerTool(omompTool(definition));`,
	`	pi.registerTool(definition);`,
	`	pi.registerTool((omompTool(definition)));`,
	`	const register = pi.registerTool;`,
	`	register(definition);`,
	`	register(omompTool(definition));`,
	`	const { registerTool } = pi;`,
	`	registerTool(definition);`,
	`	const { registerTool: renamed } = pi;`,
	`	renamed(omompTool(definition));`,
	`	hand(pi.registerTool);`,
	`	pi.registerTool.call(pi, omompTool(definition));`,
	`	pi["registerTool"](definition);`,
	`	if (typeof pi.registerTool !== "function" || !pi.registerTool) return;`,
	`}`,
	`function hand(register: ExtensionAPI["registerTool"]): ExtensionAPI["registerTool"] {`,
	`	return register;`,
	`}`,
	`export function viaPort(port: Pick<ExtensionAPI, "registerTool">): void {`,
	`	port.registerTool(definition);`,
	`}`,
	`export function unrelated(local: { registerTool(definition: object): void }): void {`,
	`	local.registerTool(definition);`,
	`}`,
]);

const SEAT = write("seat.ts", [
	`import { omompTool } from "./omomp-shared/tool-entry.ts";`,
	`declare const tool: object;`,
	`declare const tools: object[];`,
	`export const wrapped = { customTools: [omompTool(tool), omompTool(tool)] };`,
	`export const none = { customTools: [] };`,
	`export const bare = { customTools: [omompTool(tool), tool] };`,
	`export const passed = { customTools: tools };`,
	`export const spread = { customTools: [...tools] };`,
	`export const quoted = { "customTools": tools };`,
	`const customTools = tools;`,
	`export const short = { customTools };`,
	`export function assign(options: { customTools: object[] }): void {`,
	`	options.customTools = [tool];`,
	`	options.customTools ||= tools;`,
	`	options["customTools"] = [omompTool(tool)];`,
	`	options.customTools.push(tool);`,
	`	options.customTools.push(omompTool(tool));`,
	`	options.customTools.splice(0, 1, omompTool(tool));`,
	`}`,
	`export function read({ customTools }: { customTools: object[] }): number {`,
	`	return customTools.length;`,
	`}`,
	`export type Shape = { customTools: object[] };`,
]);

const IMPOSTOR = write("impostor.ts", [
	`function omompTool<Definition>(definition: Definition): Definition {`,
	`	return definition;`,
	`}`,
	`declare const tool: object;`,
	`export const forged = { customTools: [omompTool(tool)] };`,
]);

const host = openTsHost(root);

afterAll(async () => {
	await host.close();
	rmSync(scratch, { recursive: true, force: true });
});

async function bypasses(files: readonly string[]): Promise<string[]> {
	const project = await host.open([...files]);
	const failures: GateFailure[] = await checkToolEntry({ root, production: files, project });
	return failures.map((failure) =>
		failure.kind === "tool-entry-bypass" ? `${failure.file}:${failure.line} ${failure.construction} ${failure.reason}` : failure.kind,
	);
}

describe("checkToolEntry", () => {
	test("follows registerTool through aliases, destructuring, element access and hand-offs by the ExtensionAPI type", async () => {
		expect(await bypasses([REGISTER])).toEqual([
			"register.ts:6 registerTool argument-not-wrapped",
			"register.ts:9 registerTool argument-not-wrapped",
			"register.ts:12 registerTool argument-not-wrapped",
			"register.ts:15 registerTool method-taken",
			"register.ts:16 registerTool method-taken",
			"register.ts:17 registerTool argument-not-wrapped",
			"register.ts:24 registerTool argument-not-wrapped",
		]);
	});

	test("requires customTools to be an array literal of omompTool calls wherever it is written or grown", async () => {
		expect(await bypasses([SEAT])).toEqual([
			"seat.ts:6 customTools element-not-wrapped",
			"seat.ts:7 customTools not-array-literal",
			"seat.ts:8 customTools element-not-wrapped",
			"seat.ts:9 customTools not-array-literal",
			"seat.ts:11 customTools shorthand",
			"seat.ts:13 customTools element-not-wrapped",
			"seat.ts:14 customTools not-array-literal",
			"seat.ts:16 customTools mutated",
		]);
	});

	test("registerTool also takes a nativeToolIncrement call, and customTools does not", async () => {
		expect(await bypasses([INCREMENT])).toEqual([
			"increment.ts:7 registerTool argument-not-wrapped",
			"increment.ts:9 customTools element-not-wrapped",
		]);
	});

	test("accepts only the omompTool declared in a tool-entry.ts copy", async () => {
		expect(await bypasses([IMPOSTOR])).toEqual(["impostor.ts:5 customTools element-not-wrapped"]);
	});
});
