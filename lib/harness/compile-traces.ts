import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { compileItfTrace, type ProtocolTrace } from "./trace-compiler.ts";

const USAGE = "usage: bun lib/harness/compile-traces.ts --work <ssot check work dir> --behavior <name> --out <fixture dir>";

type Invocation = { readonly work: string; readonly behavior: string; readonly out: string };

export type CompiledFixtures = {
	readonly random: readonly ProtocolTrace[];
	readonly skipped: readonly { readonly file: string; readonly reason: string; readonly state: number }[];
};

function parse(args: readonly string[]): Invocation | undefined {
	const values = new Map<string, string>();
	for (let index = 0; index < args.length; index += 2) {
		const flag = args[index];
		const value = args[index + 1];
		if (flag === undefined || value === undefined || values.has(flag)) return undefined;
		values.set(flag, value);
	}
	const work = values.get("--work");
	const behavior = values.get("--behavior");
	const out = values.get("--out");
	if (work === undefined || behavior === undefined || out === undefined || values.size !== 3) return undefined;
	return { work: path.resolve(work), behavior, out: path.resolve(out) };
}

const invocation = parse(Bun.argv.slice(2));
if (invocation === undefined) {
	console.error(USAGE);
	process.exit(2);
}
await mkdir(invocation.out, { recursive: true });
const coverPrefix = `${invocation.behavior}.cover.`;
const witnesses = (await readdir(invocation.work, { withFileTypes: true })).filter(
	(entry) => entry.isDirectory() && entry.name.startsWith(coverPrefix),
);
for (const witness of witnesses) {
	const document: unknown = JSON.parse(await readFile(path.join(invocation.work, witness.name, "t_0.itf.json"), "utf8"));
	await writeFile(path.join(invocation.out, `${witness.name.slice(coverPrefix.length)}.itf.json`), `${JSON.stringify(document)}\n`);
}
const randomDir = path.join(invocation.work, `${invocation.behavior}.itf`);
const files = (await readdir(randomDir))
	.filter((file) => file.endsWith(".itf.json"))
	.sort((left, right) => left.localeCompare(right, "en", { numeric: true }));
const random: ProtocolTrace[] = [];
const skipped: { file: string; reason: string; state: number }[] = [];
for (const file of files) {
	const outcome = compileItfTrace(file.replace(/\.itf\.json$/, ""), JSON.parse(await readFile(path.join(randomDir, file), "utf8")));
	if (outcome.kind === "compiled") random.push(outcome.trace);
	else skipped.push({ file, reason: outcome.reason, state: outcome.state });
}
const fixtures: CompiledFixtures = { random, skipped };
await writeFile(path.join(invocation.out, "random-traces.json"), `${JSON.stringify(fixtures)}\n`);
console.log(
	`compile-traces: ${witnesses.length} witness trace(s), ${random.length} random trace(s) compiled, ${skipped.length} skipped -> ${invocation.out}`,
);
process.exit(0);
