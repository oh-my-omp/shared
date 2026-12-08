import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractToolManifest } from "./manifest.ts";
import { generateTriggersModule } from "./trigger-gen.ts";

const USAGE = "usage: bun lib/harness/gen-triggers.ts --entry <path> [--entry <path> ...] --out <file>";

type Invocation = { readonly entries: readonly string[]; readonly out: string };

function parse(args: readonly string[]): Invocation | undefined {
	const entries: string[] = [];
	let out: string | undefined;
	for (let index = 0; index < args.length; index += 2) {
		const flag = args[index];
		const value = args[index + 1];
		if (value === undefined) return undefined;
		if (flag === "--entry") entries.push(path.resolve(value));
		else if (flag === "--out" && out === undefined) out = path.resolve(value);
		else return undefined;
	}
	return entries.length === 0 || out === undefined ? undefined : { entries, out };
}

const invocation = parse(Bun.argv.slice(2));
if (invocation === undefined) {
	console.error(USAGE);
	process.exit(2);
}
const manifest = await extractToolManifest(invocation.entries);
await mkdir(path.dirname(invocation.out), { recursive: true });
await writeFile(invocation.out, generateTriggersModule(manifest));
console.log(
	`gen-triggers: ${manifest.tools.length} tool(s) [${manifest.tools.map((tool) => tool.name).join(", ")}], ${manifest.commands.length} command(s) -> ${invocation.out}`,
);
process.exit(0);
