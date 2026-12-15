import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GateFailure } from "../lib/gate/model.ts";
import { checkToolDescriptions } from "../lib/gate/tool-description.ts";
import { openTsHost } from "../lib/gate/ts-project.ts";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-gate-tool-description-")));
const root = path.join(scratch, "repo");

function write(relative: string, lines: readonly string[]): string {
	const file = path.join(root, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, [...lines, ""].join("\n"));
	return file;
}

mkdirSync(root, { recursive: true });
symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(root, "node_modules"));
writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "gate-tool-description-fixture" }));
write("omomp-shared/tool-entry.ts", [
	"export function omompTool<Definition>(definition: Definition): Definition {",
	"\treturn definition;",
	"}",
]);

const LONG = "x".repeat(100);

const TEXTS = write("texts.ts", [
	`export const NAME = "probe";`,
	`export const TOPICS = ["Topics — read the one a call needs before making it:", "- \`help://probe/limits\` — before a large call"];`,
	`export const BODY = "Reads a probe.";`,
]);

const TOOLS = write("tools.ts", [
	`import { omompTool } from "./omomp-shared/tool-entry.ts";`,
	`import { BODY, NAME, TOPICS } from "./texts.ts";`,
	`declare const lang: string;`,
	`const base = { name: NAME, execute() {} };`,
	`function build(deps: number) {`,
	`	return { name: "built", description: \`${LONG}\${"tool"}.\`, deps, execute() {} };`,
	`}`,
	`export const tools = [`,
	`	omompTool({ ...base, description: [BODY, "", ...TOPICS].join("\\n") }),`,
	`	omompTool({ ...base, description: [BODY, ""].concat(TOPICS).join("\\n") }),`,
	`	omompTool({ name: "long", description: "${LONG}", execute() {} }),`,
	`	omompTool({ name: "short", description: "Is short." + " " + 3, execute() {} }),`,
	`	omompTool({ name: "spoken", description: lang === "zh" ? "${LONG}" : "en", execute() {} }),`,
	`	omompTool(build(1)),`,
	`	omompTool({ ...base, get description() { return \`\${BODY}\\n\\n\${TOPICS[0]}\\n- \\\`help://other/x\\\` — never\`; } }),`,
	`	omompTool({ ...base, description: \`\${BODY}\\n\${TOPICS.join("\\n")}\\nTrailing words.\` }),`,
	`	omompTool({ name: "internal", execute() {} }),`,
	`];`,
]);

const host = openTsHost(root);

afterAll(async () => {
	await host.close();
	rmSync(scratch, { recursive: true, force: true });
});

async function failures(files: readonly string[]): Promise<string[]> {
	const project = await host.open([...files]);
	const found: GateFailure[] = await checkToolDescriptions({ root, production: files, project });
	return found.map((failure) =>
		failure.kind === "tool-description"
			? `${failure.file}:${failure.line} ${failure.tool} ${JSON.stringify(failure.problem)}`
			: failure.kind,
	);
}

describe("checkToolDescriptions", () => {
	test("checks every description it can evaluate through spreads, imports, joins, templates, getters and builder returns", async () => {
		expect(await failures([TOOLS, TEXTS])).toEqual([
			`tools.ts:11 long {"kind":"body-too-long","length":100}`,
			`tools.ts:14 built {"kind":"body-too-long","length":105}`,
			'tools.ts:15 probe {"kind":"foreign-topic","text":"- `help://other/x` — never"}',
			'tools.ts:16 probe {"kind":"malformed-index","text":"Topics — read the one a call needs before making it:"}',
			'tools.ts:16 probe {"kind":"malformed-index","text":"Trailing words."}',
		]);
	});
});
