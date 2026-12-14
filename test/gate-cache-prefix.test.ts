import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Failure, Summary } from "../lib/gate/model.ts";
import { renderSummary, runGate, summaryJson } from "../lib/gate/run.ts";

const FILES: Readonly<Record<string, string>> = {
	"package.json": JSON.stringify({ name: "cache-prefix-fixture", type: "module", omp: { extensions: ["./src/index.ts"] } }),
	"src/index.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'import { register as context } from "./context.ts";',
		'import { register as prompt } from "./prompt.ts";',
		'import { register as wired } from "./wired.ts";',
		"export default function plugin(pi: ExtensionAPI): void {",
		"\tcontext(pi);",
		"\tprompt(pi);",
		"\twired(pi);",
		"}",
	].join("\n"),
	"src/omomp-shared/active-tools.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		"export function canonicalToolOrder(registry: readonly { name: string }[], names: Iterable<string>): string[] {",
		"\tconst wanted = new Set(names);",
		"\treturn registry.map((tool) => tool.name).filter((name) => wanted.has(name));",
		"}",
		'export function applyActiveTools(pi: Pick<ExtensionAPI, "getAllTools" | "setActiveTools">, names: Iterable<string>): Promise<void> {',
		"\treturn pi.setActiveTools(canonicalToolOrder(pi.getAllTools(), names));",
		"}",
	].join("\n"),
	"src/omomp-shared/context-delta.ts": [
		'import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";',
		'export type Delta = { readonly kind: "none" } | { readonly kind: "text"; readonly body: string };',
		"export interface DeltaStream {",
		"\tatPrompt(ctx: ExtensionContext, delta: Delta): { message: string } | undefined;",
		"\tafterTools(ctx: ExtensionContext, delta: Delta): { additionalContext: string } | undefined;",
		"\tturnStarted(): void;",
		"}",
		"export function createDeltaStream(source: string): DeltaStream {",
		`\tconst envelope = (body: string) => \`<system-reminder source="\${source}">\\n\${body}\\n</system-reminder>\`;`,
		"\treturn {",
		"\t\tatPrompt: () => undefined,",
		'\t\tafterTools: (_ctx, delta) => (delta.kind === "text" ? { additionalContext: envelope(delta.body) } : undefined),',
		"\t\tturnStarted() {},",
		"\t};",
		"}",
	].join("\n"),
	"src/omomp-shared/compact-handoff.ts": [
		'import { createDeltaStream } from "./context-delta.ts";',
		"export function handoffStream(source: string) {",
		"\treturn createDeltaStream(source);",
		"}",
	].join("\n"),
	"lib/harness/trace-compiler.ts": [
		'import { createDeltaStream } from "../../src/omomp-shared/context-delta.ts";',
		'export function replay(source: string, ctx: Parameters<ReturnType<typeof createDeltaStream>["afterTools"]>[0]) {',
		'\treturn createDeltaStream(source).afterTools(ctx, { kind: "none" });',
		"}",
	].join("\n"),
	"lib/harness/other-replay.ts": [
		'import { createDeltaStream } from "../../src/omomp-shared/context-delta.ts";',
		'export function replay(source: string, ctx: Parameters<ReturnType<typeof createDeltaStream>["afterTools"]>[0]) {',
		'\treturn createDeltaStream(source).afterTools(ctx, { kind: "none" });',
		"}",
	].join("\n"),
	"src/compact-handoff-copy.ts": [
		'import { createDeltaStream } from "./omomp-shared/context-delta.ts";',
		"export function handoffStream(source: string) {",
		"\treturn createDeltaStream(source);",
		"}",
	].join("\n"),
	"src/tools.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'import { applyActiveTools, canonicalToolOrder, canonicalToolOrder as order } from "./omomp-shared/active-tools.ts";',
		"type Session = {",
		"\tsetActiveToolsByName(names: string[]): Promise<void>;",
		"\tgetAllToolInfos(): { name: string }[];",
		"};",
		"export async function direct(pi: ExtensionAPI): Promise<void> {",
		'\tawait pi.setActiveTools(["read"]);',
		"}",
		"export async function destructured(pi: ExtensionAPI): Promise<void> {",
		"\tconst { setActiveTools } = pi;",
		'\tawait setActiveTools(["destructured"]);',
		"}",
		"export async function renamed(pi: ExtensionAPI): Promise<void> {",
		"\tconst { setActiveTools: apply } = pi;",
		'\tawait apply(["renamed"]);',
		"}",
		"export async function aliased(pi: ExtensionAPI): Promise<void> {",
		"\tconst set = pi.setActiveTools;",
		'\tawait set(["aliased"]);',
		"}",
		'export async function picked(pi: Pick<ExtensionAPI, "getAllTools" | "setActiveTools">): Promise<void> {',
		'\tawait pi.setActiveTools(["picked"]);',
		"}",
		"export async function marked(pi: ExtensionAPI): Promise<void> {",
		"\t// CACHE-PREFIX-EXEMPT(system-prompt): direct writes take no exemption",
		'\tawait pi.setActiveTools(["marked"]);',
		"}",
		"export async function canonical(pi: ExtensionAPI): Promise<void> {",
		'\tawait applyActiveTools(pi, ["canonical"]);',
		"}",
		"export function unrelated(store: { setActiveTools(names: string[]): void }): void {",
		'\tstore.setActiveTools(["unrelated"]);',
		"}",
		"export async function ordered(session: Session): Promise<void> {",
		'\tawait session.setActiveToolsByName(canonicalToolOrder(session.getAllToolInfos(), ["ordered"]));',
		'\tawait session.setActiveToolsByName((order(session.getAllToolInfos(), ["renamed-order"])));',
		"}",
		"export async function unordered(session: Session): Promise<void> {",
		'\tawait session.setActiveToolsByName(["unordered"]);',
		'\tawait session.setActiveToolsByName(["b", "a"].sort());',
		"}",
	].join("\n"),
	"src/prompt.ts": [
		'import type { BeforeAgentStartEventResult, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'const START = "before_agent_start";',
		"export function register(pi: ExtensionAPI): void {",
		'\tpi.on("before_agent_start", () => ({ systemPrompt: ["literal"] }));',
		'\tpi.on(START, async () => (Math.random() > 0.5 ? { systemPrompt: ["union"] } : undefined));',
		'\tpi.on("before_agent_start", (): BeforeAgentStartEventResult | undefined => undefined);',
		'\tpi.on("before_agent_start", () => undefined);',
		"\t// CACHE-PREFIX-EXEMPT(system-prompt): replaces the base prompt once per lifecycle",
		'\tpi.on("before_agent_start", () => ({ systemPrompt: ["exempt-call"] }));',
		'\tpi.on("before_agent_start", async () => {',
		"\t\t// CACHE-PREFIX-EXEMPT(system-prompt): restores the frozen replica prompt",
		'\t\treturn { systemPrompt: ["exempt-return"] };',
		"\t});",
		'\tpi.on("before_agent_start", () => ({ systemPrompt: ["wrong-rule"] })); // CACHE-PREFIX-EXEMPT(context-mutation): wrong rule',
		"\t// CACHE-PREFIX-EXEMPT(system-prompt):",
		'\tpi.on("before_agent_start", () => ({ systemPrompt: ["empty-reason"] }));',
		"\tconst { on } = pi;",
		'\ton("before_agent_start", () => ({ systemPrompt: ["destructured"] }));',
		"}",
		"export function replace(agent: { setSystemPrompt(value: string[]): void }): void {",
		'\tagent.setSystemPrompt(["unmarked"]);',
		'\tagent.setSystemPrompt(["marked"]); // CACHE-PREFIX-EXEMPT(system-prompt): replica prompt restored verbatim',
		"}",
	].join("\n"),
	"src/context.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'const CONTEXT = "context";',
		"export function register(pi: ExtensionAPI): void {",
		'\tpi.on("context", (event) => ({ messages: event.messages }));',
		"\tpi.on(CONTEXT, () => undefined);",
		"\t// CACHE-PREFIX-EXEMPT(context-mutation): inserts the handoff after the compaction summary only",
		'\tpi.on("context", () => undefined);',
		'\tpi.on("context", () => undefined); // CACHE-PREFIX-EXEMPT(system-prompt): wrong rule',
		'\tpi.on("session_start", () => undefined);',
		"}",
		"export function emitter(bus: { on(event: string, listener: () => void): void }): void {",
		'\tbus.on("context", () => {});',
		"}",
	].join("\n"),
	"src/deltas.ts": [
		'import { createDeltaStream, createDeltaStream as stream } from "./omomp-shared/context-delta.ts";',
		'const SOURCE = "fixture/rules";',
		"export const rules = createDeltaStream(SOURCE);",
		'export const tools = stream("fixture/tools");',
		"export function dynamic(name: string) {",
		`\treturn createDeltaStream(\`fixture/\${name}\`);`,
		"}",
		"export function either(flag: boolean) {",
		'\treturn createDeltaStream(flag ? "fixture/a" : "fixture/b");',
		"}",
		'export const again = createDeltaStream("fixture/rules");',
		'export const raw = `<system-reminder source="fixture/raw">body</system-reminder>`;',
		"export function rawTemplate(source: string): string {",
		`\treturn \`<system-reminder source="\${source}">body</system-reminder>\`;`,
		"}",
		'export const plain = "<system-reminder>no source</system-reminder>";',
		'export const quoted = \'<system-reminder priority="high" source="fixture/q">\';',
		"export function afterTools(): void {}",
		"export const notStream = { afterTools };",
		"notStream.afterTools();",
	].join("\n"),
	"src/wired.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'import { createDeltaStream } from "./omomp-shared/context-delta.ts";',
		"export function register(pi: ExtensionAPI): void {",
		'\tconst deltas = createDeltaStream("fixture/wired");',
		'\tpi.on("turn_start", () => deltas.turnStarted());',
		'\tpi.on("tool_result", (_event, ctx) => deltas.afterTools(ctx, { kind: "none" }));',
		"}",
	].join("\n"),
	"src/unwired.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'import { createDeltaStream } from "./omomp-shared/context-delta.ts";',
		"export function register(pi: ExtensionAPI): void {",
		'\tconst deltas = createDeltaStream("fixture/tools");',
		'\tpi.on("tool_result", (_event, ctx) => deltas.afterTools(ctx, { kind: "none" }));',
		"}",
	].join("\n"),
	"src/elsewhere.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'import { createDeltaStream } from "./omomp-shared/context-delta.ts";',
		"export function register(pi: ExtensionAPI, reset: () => void): void {",
		'\tconst deltas = createDeltaStream("fixture/elsewhere");',
		'\tpi.on("turn_start", () => reset());',
		'\tpi.on("tool_result", (_event, ctx) => deltas.afterTools(ctx, { kind: "none" }));',
		"}",
	].join("\n"),
	"src/wire-unpaired.ts": [
		'import type { Agent } from "@oh-my-pi/pi-agent-core";',
		'import type { AgentSession, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		'const WIRE_EVENT = "before_provider_request";',
		'const STREAM_KEY = "streamFn";',
		"export function hook(pi: ExtensionAPI): void {",
		'\tpi.on("before_provider_request", () => undefined);',
		"\tpi.on(WIRE_EVENT, () => undefined);",
		"\tconst { on } = pi;",
		'\ton("before_provider_request", () => undefined);',
		"\t// CACHE-PREFIX-EXEMPT(wire-request): observes outgoing provider payload",
		'\tpi.on("before_provider_request", () => undefined);',
		'\tpi.on("before_provider_request", () => undefined); // CACHE-PREFIX-EXEMPT(context-mutation): wrong rule',
		"}",
		"export function wrapUnpaired(agent: Agent, picked: Pick<Agent, 'streamFn' | 'state'>, session: AgentSession): void {",
		"\tconst orig = agent.streamFn;",
		"\tagent.streamFn = orig;",
		'\tagent["streamFn"] = orig;',
		"\tagent[STREAM_KEY] = orig;",
		'\tReflect.set(agent, "streamFn", orig);',
		"\tObject.assign(agent, { streamFn: orig });",
		"\t// CACHE-PREFIX-EXEMPT(wire-request): marked but still missing buildSideRequestContext pairing",
		"\tpicked.streamFn = orig;",
		"\tsession.convertMessagesToLlm = session.convertMessagesToLlm;",
		"}",
		"export function unrelatedWire(box: { streamFn: () => void }): void {",
		"\tbox.streamFn = () => {};",
		"}",
	].join("\n"),
	"src/wire-paired.ts": [
		'import type { Agent } from "@oh-my-pi/pi-agent-core";',
		'import type { AgentSession } from "@oh-my-pi/pi-coding-agent";',
		"export function wrapPaired(session: AgentSession, agent: Agent): void {",
		"\tconst origStream = agent.streamFn;",
		"\tconst origSide = agent.buildSideRequestContext;",
		"\tconst origConvert = session.convertMessagesToLlm;",
		"\t// CACHE-PREFIX-EXEMPT(wire-request): aligns live stream and side compaction requests",
		"\tagent.streamFn = origStream;",
		"\t// CACHE-PREFIX-EXEMPT(wire-request): aligns live stream and side compaction requests",
		"\tagent.buildSideRequestContext = origSide;",
		"\t// CACHE-PREFIX-EXEMPT(wire-request): aligns live stream and side compaction requests",
		"\tsession.convertMessagesToLlm = origConvert;",
		"}",
	].join("\n"),
	"src/wire-side-unmarked.ts": [
		'import type { Agent } from "@oh-my-pi/pi-agent-core";',
		"export function wrapSideOnly(agent: Agent): void {",
		"\tagent.buildSideRequestContext = agent.buildSideRequestContext;",
		"}",
	].join("\n"),
	"test/fixture.test.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		"export async function probe(pi: ExtensionAPI): Promise<void> {",
		'\tawait pi.setActiveTools(["test"]);',
		"}",
	].join("\n"),
	"research/probe.ts": [
		'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
		"export function probe(pi: ExtensionAPI): void {",
		'\tpi.on("context", () => undefined);',
		"}",
	].join("\n"),
};

const CACHE_PREFIX_KINDS: Readonly<Record<string, true>> = {
	"direct-set-active-tools": true,
	"unordered-active-tools": true,
	"dynamic-system-prompt": true,
	"direct-set-system-prompt": true,
	"unexempted-context-hook": true,
	"unexempted-wire-request-override": true,
	"unpaired-stream-override": true,
	"raw-sourced-system-reminder": true,
	"dynamic-delta-source": true,
	"duplicate-delta-source": true,
	"missing-delta-turn-started": true,
};

let fixture: Summary | undefined;

function gated(): Summary {
	if (fixture === undefined) throw new Error("fixture gate did not run");
	return fixture;
}

function at(file: string, needle: string): string {
	const index = (FILES[file] ?? "").split("\n").findIndex((line) => line.includes(needle));
	if (index < 0) throw new Error(`${needle} is not in ${file}`);
	return `${file}:${index + 1}`;
}

function sites(kind: string): string[] {
	return gated()
		.failures.filter((failure: Failure) => failure.kind === kind)
		.map((failure) => ("file" in failure && "line" in failure ? `${failure.file}:${failure.line}` : failure.kind));
}

let root: string | undefined;

beforeAll(async () => {
	root = await mkdtemp(path.join(import.meta.dir, "..", ".gate-cache-prefix-"));
	const base = root;
	const names = Object.keys(FILES);
	await Promise.all(names.map((name) => mkdir(path.dirname(path.join(base, name)), { recursive: true })));
	await Promise.all(names.map((name) => writeFile(path.join(base, name), FILES[name] ?? "")));
	fixture = await runGate(base, undefined);
}, 60_000);

afterAll(async () => {
	fixture = undefined;
	if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe("canonical-active-tools gate", () => {
	test("fails every direct setActiveTools write, through destructuring, renaming, const aliases and Pick, even when marked", () => {
		expect(sites("direct-set-active-tools")).toEqual([
			at("src/tools.ts", '["read"]'),
			at("src/tools.ts", '["destructured"]'),
			at("src/tools.ts", '["renamed"]'),
			at("src/tools.ts", '["aliased"]'),
			at("src/tools.ts", '["picked"]'),
			at("src/tools.ts", '["marked"]'),
		]);
	});

	test("fails setActiveToolsByName unless its argument is a canonicalToolOrder call, renamed imports included", () => {
		expect(sites("unordered-active-tools")).toEqual([at("src/tools.ts", '["unordered"]'), at("src/tools.ts", '["b", "a"]')]);
	});
});

describe("no-dynamic-system-prompt gate", () => {
	test("fails before_agent_start handlers whose return type, awaited and split into union members, carries systemPrompt", () => {
		expect(sites("dynamic-system-prompt")).toEqual([
			at("src/prompt.ts", '["literal"]'),
			at("src/prompt.ts", '["union"]'),
			at("src/prompt.ts", "BeforeAgentStartEventResult | undefined =>"),
			at("src/prompt.ts", '["wrong-rule"]'),
			at("src/prompt.ts", '["empty-reason"]'),
			at("src/prompt.ts", '["destructured"]'),
		]);
	});

	test("fails unmarked setSystemPrompt calls", () => {
		expect(sites("direct-set-system-prompt")).toEqual([at("src/prompt.ts", '["unmarked"]')]);
	});
});

describe("context-hook-audit gate", () => {
	test("fails every unmarked or wrongly marked context handler on the host API, const event names included", () => {
		expect(sites("unexempted-context-hook")).toEqual([
			at("src/context.ts", "event.messages"),
			at("src/context.ts", "pi.on(CONTEXT"),
			at("src/context.ts", "wrong rule"),
		]);
	});
});

describe("wire-request-audit gate", () => {
	test("fails every unmarked before_provider_request hook and host streamFn/buildSideRequestContext/convertMessagesToLlm write including element access, Reflect.set, Object.assign and Pick", () => {
		expect(sites("unexempted-wire-request-override")).toEqual([
			at("src/wire-side-unmarked.ts", "agent.buildSideRequestContext ="),
			at("src/wire-unpaired.ts", 'pi.on("before_provider_request", () => undefined);'),
			at("src/wire-unpaired.ts", "pi.on(WIRE_EVENT"),
			at("src/wire-unpaired.ts", '\ton("before_provider_request"'),
			at("src/wire-unpaired.ts", "wrong rule"),
			at("src/wire-unpaired.ts", "agent.streamFn = orig"),
			at("src/wire-unpaired.ts", 'agent["streamFn"] = orig'),
			at("src/wire-unpaired.ts", "agent[STREAM_KEY] = orig"),
			at("src/wire-unpaired.ts", 'Reflect.set(agent, "streamFn"'),
			at("src/wire-unpaired.ts", "Object.assign(agent, { streamFn: orig })"),
			at("src/wire-unpaired.ts", "session.convertMessagesToLlm ="),
		]);
	});

	test("fails every Agent.streamFn override without a paired Agent.buildSideRequestContext override in the same file, even when marked, and passes a paired module", () => {
		expect(sites("unpaired-stream-override")).toEqual([
			at("src/wire-unpaired.ts", "agent.streamFn = orig"),
			at("src/wire-unpaired.ts", 'agent["streamFn"] = orig'),
			at("src/wire-unpaired.ts", "agent[STREAM_KEY] = orig"),
			at("src/wire-unpaired.ts", 'Reflect.set(agent, "streamFn"'),
			at("src/wire-unpaired.ts", "Object.assign(agent, { streamFn: orig })"),
			at("src/wire-unpaired.ts", "picked.streamFn = orig"),
		]);
	});
});

describe("delta-channel-discipline gate", () => {
	test("fails hand-written sourced reminder envelopes outside the delta home, in string and template parts", () => {
		expect(sites("raw-sourced-system-reminder")).toEqual([
			at("src/deltas.ts", "fixture/raw"),
			at("src/deltas.ts", `source="\${source}"`),
			at("src/deltas.ts", "fixture/q"),
		]);
	});

	test("fails createDeltaStream sources that are not one string literal type", () => {
		expect(sites("dynamic-delta-source")).toEqual([
			at("lib/harness/other-replay.ts", "createDeltaStream(source)"),
			at("src/compact-handoff-copy.ts", "createDeltaStream(source)"),
			at("src/deltas.ts", `fixture/\${name}`),
			at("src/deltas.ts", "flag ?"),
		]);
	});

	test("lets the shared compact-handoff home route a caller-given source, and only that home", () => {
		const files = gated()
			.failures.filter((failure) => failure.kind === "dynamic-delta-source")
			.map((failure) => failure.file);
		expect(files).not.toContain("src/omomp-shared/compact-handoff.ts");
		expect(files).toContain("src/compact-handoff-copy.ts");
	});

	test("lets the protocol replay harness drive caller-given sources without turn_start, and only that file", () => {
		const replayFailures = gated()
			.failures.filter((failure) => failure.kind === "dynamic-delta-source" || failure.kind === "missing-delta-turn-started")
			.map((failure) => failure.file);
		expect(replayFailures).not.toContain("lib/harness/trace-compiler.ts");
		expect(replayFailures.filter((file) => file === "lib/harness/other-replay.ts")).toHaveLength(2);
	});

	test("fails a repeated source and names its first use, across files and aliased imports", () => {
		const duplicates = gated().failures.filter((failure) => failure.kind === "duplicate-delta-source");
		expect(
			duplicates.map((failure) => [`${failure.file}:${failure.line}`, failure.source, `${failure.first.file}:${failure.first.line}`]),
		).toEqual([
			[at("src/deltas.ts", "export const again"), "fixture/rules", at("src/deltas.ts", "export const rules")],
			[at("src/unwired.ts", "fixture/tools"), "fixture/tools", at("src/deltas.ts", "fixture/tools")],
		]);
	});

	test("fails files that deliver afterTools without a turn_start handler calling turnStarted", () => {
		expect(sites("missing-delta-turn-started")).toEqual([
			at("lib/harness/other-replay.ts", "createDeltaStream(source).afterTools"),
			at("src/elsewhere.ts", "deltas.afterTools"),
			at("src/unwired.ts", "deltas.afterTools"),
		]);
	});
});

describe("cache-prefix summary", () => {
	test("records each valid exemption with rule, site and reason", () => {
		expect(gated().exemptions).toEqual([
			{
				rule: "context-mutation",
				file: "src/context.ts",
				line: Number(at("src/context.ts", "inserts the handoff").split(":")[1]) + 1,
				reason: "inserts the handoff after the compaction summary only",
			},
			{
				rule: "system-prompt",
				file: "src/prompt.ts",
				line: Number(at("src/prompt.ts", '["exempt-call"]').split(":")[1]),
				reason: "replaces the base prompt once per lifecycle",
			},
			{
				rule: "system-prompt",
				file: "src/prompt.ts",
				line: Number(at("src/prompt.ts", '["exempt-return"]').split(":")[1]),
				reason: "restores the frozen replica prompt",
			},
			{
				rule: "system-prompt",
				file: "src/prompt.ts",
				line: Number(at("src/prompt.ts", '["marked"]').split(":")[1]),
				reason: "replica prompt restored verbatim",
			},
			{
				rule: "wire-request",
				file: "src/wire-paired.ts",
				line: Number(at("src/wire-paired.ts", "agent.streamFn = origStream").split(":")[1]),
				reason: "aligns live stream and side compaction requests",
			},
			{
				rule: "wire-request",
				file: "src/wire-paired.ts",
				line: Number(at("src/wire-paired.ts", "agent.buildSideRequestContext = origSide").split(":")[1]),
				reason: "aligns live stream and side compaction requests",
			},
			{
				rule: "wire-request",
				file: "src/wire-paired.ts",
				line: Number(at("src/wire-paired.ts", "session.convertMessagesToLlm = origConvert").split(":")[1]),
				reason: "aligns live stream and side compaction requests",
			},
			{
				rule: "wire-request",
				file: "src/wire-unpaired.ts",
				line: Number(at("src/wire-unpaired.ts", "observes outgoing provider payload").split(":")[1]) + 1,
				reason: "observes outgoing provider payload",
			},
			{
				rule: "wire-request",
				file: "src/wire-unpaired.ts",
				line: Number(at("src/wire-unpaired.ts", "picked.streamFn = orig").split(":")[1]),
				reason: "marked but still missing buildSideRequestContext pairing",
			},
		]);
	});

	test("writes exemptions into the rendered summary and the summary JSON", () => {
		const summary = gated();
		expect(renderSummary(summary)).toContain(
			`  exempt system-prompt: ${at("src/prompt.ts", '["marked"]')}: replica prompt restored verbatim`,
		);
		const written: { readonly exemptions: readonly unknown[] } = JSON.parse(summaryJson(summary));
		expect(written.exemptions).toEqual([...summary.exemptions]);
	});

	test("leaves test files, non-production files and the shared homes out of every rule", () => {
		const files = gated()
			.failures.filter((failure) => CACHE_PREFIX_KINDS[failure.kind] === true)
			.map((failure) => ("file" in failure ? failure.file : ""));
		const gatedProduction = (file: string): boolean =>
			(file.startsWith("src/") && !file.startsWith("src/omomp-shared/")) || file === "lib/harness/other-replay.ts";
		expect(files.filter((file) => !gatedProduction(file))).toEqual([]);
	});
});
