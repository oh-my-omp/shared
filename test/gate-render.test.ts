import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Failure, Summary } from "../lib/gate/model.ts";
import { runGate, summaryJson } from "../lib/gate/run.ts";

const FILES: Readonly<Record<string, string>> = {
	"package.json": JSON.stringify({ name: "render-fixture", type: "module", omp: { extensions: ["./src/index.ts"] } }),
	"src/index.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'import { register } from "./messages.ts";',
		"export default function plugin(pi: ExtensionAPI): void {",
		"\tregister(pi);",
		"}",
	].join("\n"),
	"src/widgets.ts": [
		'import type { ExtensionContext, ExtensionRows } from "@oh-my-pi/pi-coding-agent";',
		'const rows: ExtensionRows = { render: (width: number) => ["x".repeat(width)] };',
		"export function lines(ctx: ExtensionContext): void {",
		'\tctx.ui.setWidget("lines", ["one", "two"]);',
		"}",
		"export function maybe(ctx: ExtensionContext, ready: boolean, list: readonly string[]): void {",
		'\tctx.ui.setWidget("maybe", ready ? list : undefined);',
		"}",
		"export function nodes(ctx: ExtensionContext): void {",
		'\tctx.ui.setWidget("nodes", () => "ready");',
		'\tctx.ui.setWidget("gone", undefined);',
		"}",
		"export function rowsFactory(ctx: ExtensionContext): void {",
		'\tctx.ui.setWidget("rows", () => rows);',
		"}",
	].join("\n"),
	"src/tools.ts": [
		'import type { ExtensionRender, ExtensionRows } from "@oh-my-pi/pi-coding-agent";',
		"const rows: ExtensionRows = { render: () => [] };",
		"export const nodeTool = {",
		'\trenderCall: () => "call",',
		"\trenderResult() {",
		"\t\treturn undefined;",
		"\t},",
		"};",
		"export const rowsTool = {",
		"\trenderCall: () => rows,",
		"\trenderResult(): ExtensionRender | undefined {",
		"\t\treturn undefined;",
		"\t},",
		"};",
		"export const getterTool = {",
		"\tget renderCall() {",
		"\t\treturn () => rows;",
		"\t},",
		"\tget renderResult() {",
		'\t\treturn () => "node";',
		"\t},",
		"};",
		'export const computedTool = { ["renderResult"]: () => rows };',
		"export function assign(tool: Record<string, unknown>): void {",
		'\ttool["renderCall"] = () => rows;',
		"}",
	].join("\n"),
	"src/messages.ts": [
		'import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";',
		"class Preview {",
		"\trender(width: number): readonly string[] {",
		"\t\treturn [String(width)];",
		"\t}",
		"}",
		"export function register(pi: ExtensionAPI): void {",
		'\tpi.registerMessageRenderer("node", () => "node");',
		'\tpi.registerMessageRenderer("rows", () => new Preview());',
		"\tpi.registerAssistantThinkingRenderer(() => new Preview());",
		"}",
		"export async function open(ctx: ExtensionContext): Promise<void> {",
		"\tawait ctx.ui.custom<void>(async () => new Preview());",
		'\tawait ctx.ui.custom<void>(() => "done");',
		'\tawait ctx.ui.custom<void>((): Promise<Preview> | string => "later");',
		"}",
	].join("\n"),
	"test/widgets.test.ts": [
		'import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";',
		"export function probe(ctx: ExtensionContext): void {",
		'\tctx.ui.setWidget("test", ["test"]);',
		"}",
	].join("\n"),
	"research/probe.ts": [
		'import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";',
		"export function probe(ctx: ExtensionContext): void {",
		'\tctx.ui.setWidget("research", ["research"]);',
		"}",
	].join("\n"),
};

let fixture: { readonly root: string; readonly summary: Summary } | undefined;

function gated(): { readonly root: string; readonly summary: Summary } {
	if (fixture === undefined) throw new Error("fixture gate did not run");
	return fixture;
}

type RenderFailure = Extract<Failure, { readonly kind: "widget-string-array" | "renderer-rows" }>;

function renderFailures(failures: readonly Failure[]): RenderFailure[] {
	return failures.filter((failure): failure is RenderFailure => failure.kind === "widget-string-array" || failure.kind === "renderer-rows");
}

beforeAll(async () => {
	const root = await mkdtemp(path.join(import.meta.dir, "..", ".gate-render-"));
	const names = Object.keys(FILES);
	await Promise.all(names.map((name) => mkdir(path.dirname(path.join(root, name)), { recursive: true })));
	await Promise.all(names.map((name) => writeFile(path.join(root, name), FILES[name] ?? "")));
	fixture = { root, summary: await runGate(root, undefined) };
}, 60_000);

afterAll(async () => {
	const current = fixture;
	fixture = undefined;
	if (current !== undefined) await rm(current.root, { recursive: true, force: true });
});

describe("native-render gate", () => {
	test("fails each setWidget call whose content can be string lines", () => {
		expect(renderFailures(gated().summary.failures).filter((failure) => failure.kind === "widget-string-array")).toEqual([
			{ kind: "widget-string-array", file: "src/widgets.ts", line: 4, text: 'ctx.ui.setWidget("lines", ["one", "two"])' },
			{ kind: "widget-string-array", file: "src/widgets.ts", line: 7, text: 'ctx.ui.setWidget("maybe", ready ? list : undefined)' },
		]);
	});

	test("fails each renderer handed to the host whose return type has a render method", () => {
		expect(renderFailures(gated().summary.failures).filter((failure) => failure.kind === "renderer-rows")).toEqual([
			{
				kind: "renderer-rows",
				file: "src/messages.ts",
				line: 9,
				renderer: "registerMessageRenderer",
				text: 'pi.registerMessageRenderer("rows", () => new Preview())',
			},
			{
				kind: "renderer-rows",
				file: "src/messages.ts",
				line: 10,
				renderer: "registerAssistantThinkingRenderer",
				text: "pi.registerAssistantThinkingRenderer(() => new Preview())",
			},
			{
				kind: "renderer-rows",
				file: "src/messages.ts",
				line: 13,
				renderer: "custom",
				text: "ctx.ui.custom<void>(async () => new Preview())",
			},
			{
				kind: "renderer-rows",
				file: "src/messages.ts",
				line: 15,
				renderer: "custom",
				text: 'ctx.ui.custom<void>((): Promise<Preview> | string => "later")',
			},
			{ kind: "renderer-rows", file: "src/tools.ts", line: 10, renderer: "renderCall", text: "renderCall: () => rows" },
			{
				kind: "renderer-rows",
				file: "src/tools.ts",
				line: 11,
				renderer: "renderResult",
				text: "renderResult(): ExtensionRender | undefined { return undefined; }",
			},
			{ kind: "renderer-rows", file: "src/tools.ts", line: 16, renderer: "renderCall", text: "get renderCall() { return () => rows; }" },
			{ kind: "renderer-rows", file: "src/tools.ts", line: 23, renderer: "renderResult", text: '["renderResult"]: () => rows' },
			{ kind: "renderer-rows", file: "src/tools.ts", line: 25, renderer: "renderCall", text: 'tool["renderCall"] = () => rows' },
			{ kind: "renderer-rows", file: "src/widgets.ts", line: 14, renderer: "setWidget", text: 'ctx.ui.setWidget("rows", () => rows)' },
		]);
	});

	test("reports the failures in the ast-gates stage of the summary JSON with file, line and rule", () => {
		const { summary } = gated();
		const written: { readonly failures: readonly { readonly stage: string; readonly kind: string; readonly message: string }[] } =
			JSON.parse(summaryJson(summary));
		const lines = written.failures.filter((failure) => failure.kind === "widget-string-array").map((failure) => failure.message);
		expect(lines).toEqual([
			'src/widgets.ts:4: widget-string-array: \'ctx.ui.setWidget("lines", ["one", "two"])\' hands setWidget string lines; pass a node factory, or report through ctx.ui.notify or ctx.ui.setStatus',
			"src/widgets.ts:7: widget-string-array: 'ctx.ui.setWidget(\"maybe\", ready ? list : undefined)' hands setWidget string lines; pass a node factory, or report through ctx.ui.notify or ctx.ui.setStatus",
		]);
		expect(
			written.failures
				.filter((failure) => failure.kind === "widget-string-array" || failure.kind === "renderer-rows")
				.map((failure) => failure.stage),
		).toEqual(Array(12).fill("ast-gates"));
	});

	test("leaves test files and non-production files out of both rules", () => {
		const files = renderFailures(gated().summary.failures).map((failure) => failure.file);
		expect(files.filter((file) => file.startsWith("test/") || file.startsWith("research/"))).toEqual([]);
		expect(gated().summary.sources).toEqual({ production: 4, ompLoaded: 2, nonProduction: 2, tests: 1 });
	});

	test("covers production files outside the omp.extensions entry's import closure", () => {
		const files = new Set(renderFailures(gated().summary.failures).map((failure) => failure.file));
		expect([...files].sort()).toEqual(["src/messages.ts", "src/tools.ts", "src/widgets.ts"]);
	});
});
