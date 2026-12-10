import { statSync } from "node:fs";
import path from "node:path";
import {
	dependencyProblems,
	describeDependencyProblem,
	describeHostImportProblem,
	everyHostPackage,
	hostImportProblems,
	hostPackages,
	type Manifest,
	parseManifest,
	shimProblems,
} from "./lib/deps.ts";
import { renderSummary, runGate, summaryJson } from "./lib/gate/run.ts";
import { installedHostPackages } from "./lib/host-packages.ts";
import { checkFreshness, DEFAULT_REGISTRY, freshnessExit, lookupLatest, renderFreshness } from "./lib/host-freshness.ts";
import { productionHostImports } from "./lib/host-imports.ts";

const USAGE = [
	"usage: bun deps.ts check [repository root]",
	"       bun deps.ts host [repository root] [--all]",
	"       bun deps.ts gate [repository root] [--summary <file>]",
	"       bun deps.ts freshness [repository root]",
].join("\n");

type Command =
	| { readonly kind: "check" }
	| { readonly kind: "host"; readonly all: boolean }
	| { readonly kind: "gate"; readonly summary: string | undefined }
	| { readonly kind: "freshness" };

function parseCommand(args: readonly string[]): { readonly command: Command; readonly root: string } | undefined {
	const [name, ...rest] = args;
	const positional: string[] = [];
	let all = false;
	let summary: string | undefined;
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index];
		if (arg === "--all" && name === "host") all = true;
		else if (arg === "--summary" && name === "gate" && rest[index + 1] !== undefined) summary = rest[++index];
		else if (arg !== undefined && !arg.startsWith("--")) positional.push(arg);
		else return undefined;
	}
	if (positional.length > 1) return undefined;
	const root = positional[0] ?? ".";
	switch (name) {
		case "check":
			return { command: { kind: "check" }, root };
		case "host":
			return { command: { kind: "host", all }, root };
		case "gate":
			return { command: { kind: "gate", summary }, root };
		case "freshness":
			return { command: { kind: "freshness" }, root };
		default:
			return undefined;
	}
}

const parsed = parseCommand(Bun.argv.slice(2));
if (parsed === undefined) {
	console.error(USAGE);
	process.exit(2);
}
const { command } = parsed;
const root = path.resolve(parsed.root);
if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
	console.error(`deps.ts: ${root} is not a directory`);
	process.exit(2);
}

async function readManifest(): Promise<Manifest | undefined> {
	const file = Bun.file(path.join(root, "package.json"));
	if (!(await file.exists())) return undefined;
	const parsed = parseManifest(await file.text());
	if (parsed.ok) return parsed.manifest;
	for (const problem of parsed.problems) console.log(`  ${describeDependencyProblem(problem)}`);
	process.exit(1);
}

function trackedSources(): string[] {
	const listed = Bun.spawnSync(["git", "-C", root, "ls-files", "-z", "--", "*.ts", "*.mts", "*.cts", "*.tsx"], { stdout: "pipe", stderr: "pipe" });
	if (listed.exitCode !== 0) {
		console.error(`deps.ts: git ls-files failed in ${root}: ${listed.stderr.toString().trim()}`);
		process.exit(2);
	}
	return listed.stdout
		.toString()
		.split("\0")
		.filter((file) => file !== "");
}

async function check(manifest: Manifest | undefined): Promise<0 | 1> {
	const lines: string[] = [];
	if (manifest !== undefined) {
		for (const problem of dependencyProblems(manifest)) lines.push(describeDependencyProblem(problem));
		for (const problem of hostImportProblems(manifest, await productionHostImports(root))) lines.push(describeHostImportProblem(problem));
	}
	for (const file of trackedSources()) {
		const source = Bun.file(path.join(root, file));
		if (!(await source.exists())) continue;
		for (const shim of shimProblems(file, await source.text())) {
			lines.push(`${shim.file}:${shim.line} declares module ${shim.module}; import the host package's own types instead`);
		}
	}
	if (lines.length === 0) {
		console.log(`${root}: dependencies follow the omomp convention`);
		return 0;
	}
	console.log(`${root}: dependencies break the omomp convention:`);
	for (const line of lines) console.log(`  ${line}`);
	return 1;
}

async function gate(manifest: Manifest | undefined, summaryFile: string | undefined): Promise<0 | 1> {
	const summary = await runGate(root, manifest);
	for (const line of renderSummary(summary)) console.log(line);
	if (summaryFile !== undefined) await Bun.write(path.resolve(summaryFile), summaryJson(summary));
	return summary.failures.length === 0 ? 0 : 1;
}

const manifest = await readManifest();
switch (command.kind) {
	case "host": {
		const names =
			manifest === undefined
				? []
				: command.all
					? everyHostPackage(
							manifest,
							installedHostPackages(root).map((installed) => installed.name),
						)
					: hostPackages(manifest);
		for (const name of names) console.log(name);
		process.exit(0);
		break;
	}
	case "check":
		process.exit(await check(manifest));
		break;
	case "gate":
		process.exit(await gate(manifest, command.summary));
		break;
	case "freshness": {
		const registry = (process.env.NPM_CONFIG_REGISTRY || DEFAULT_REGISTRY).replace(/\/+$/, "");
		const installed = installedHostPackages(root);
		const findings = await checkFreshness(installed, (name) => lookupLatest(registry, name));
		for (const line of renderFreshness(root, registry, installed.length, findings)) console.log(line);
		process.exit(freshnessExit(findings));
	}
}
