import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { changeSource, describeChanges, readChangeSet } from "./lib/host-freshness.ts";
import { declaredHostPackages } from "./lib/host-packages.ts";
import {
	CHECK_STAGES,
	type CheckOptions,
	type CheckStage,
	type Command,
	failed,
	type Ran,
	type ReportSettings,
	type ReportTarget,
	type RepositoryFacts,
	reportCommand,
	runChecks,
	type StageResult,
} from "./lib/check/pipeline.ts";

const USAGE =
	"usage: bun check.ts [--root <repository root>] [--logs <log dir>] [--skip-install] [--upgrade-host] [--report-issue [--issue-repo <owner>/<repo>]] [--scope repo|shared] [--subject <owner>/<repo>]";
const CHECK_SCOPES = ["repo", "shared"] as const;
const VALUE_FLAGS = ["--root", "--logs", "--scope", "--issue-repo", "--subject"] as const;
const SWITCHES = ["--skip-install", "--upgrade-host", "--report-issue"] as const;
const MANIFEST_SCRIPTS = z.object({ scripts: z.record(z.string(), z.string()).optional() });

type Cli = {
	readonly root: string;
	readonly logs: string | undefined;
	readonly skipInstall: boolean;
	readonly upgradeHost: boolean;
	readonly report: ReportSettings;
};

function usage(reason: string): never {
	console.error(`check.ts: ${reason}\n${USAGE}`);
	process.exit(2);
}

function isValueFlag(flag: string): flag is (typeof VALUE_FLAGS)[number] {
	return VALUE_FLAGS.some((candidate) => candidate === flag);
}

function isSwitch(flag: string): flag is (typeof SWITCHES)[number] {
	return SWITCHES.some((candidate) => candidate === flag);
}

function parseCli(argv: readonly string[]): Cli {
	const values = new Map<string, string>();
	const switches = new Set<string>();
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index] ?? "";
		if (isSwitch(flag)) {
			switches.add(flag);
			continue;
		}
		if (!isValueFlag(flag)) usage(`unknown argument ${flag}`);
		const value = argv[++index];
		if (value === undefined) usage(`missing value for ${flag}`);
		values.set(flag, value);
	}
	const scopeText = values.get("--scope") ?? "repo";
	const scope = CHECK_SCOPES.find((candidate) => candidate === scopeText) ?? usage(`--scope must be repo or shared, got '${scopeText}'`);
	const issueRepo = values.get("--issue-repo");
	if (issueRepo !== undefined && !switches.has("--report-issue")) usage("--issue-repo needs --report-issue");
	if (issueRepo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(issueRepo)) usage(`--issue-repo must be <owner>/<repo>, got '${issueRepo}'`);
	const repository = issueRepo ?? process.env.GITHUB_REPOSITORY;
	const target: ReportTarget = !switches.has("--report-issue")
		? { kind: "summary-only" }
		: repository === undefined || repository === ""
			? usage("--report-issue needs --issue-repo when GITHUB_REPOSITORY is not set")
			: { kind: "issue", repository };
	return {
		root: path.resolve(values.get("--root") ?? "."),
		logs: values.get("--logs"),
		skipInstall: switches.has("--skip-install"),
		upgradeHost: switches.has("--upgrade-host"),
		report: { scope, target, subject: values.get("--subject") },
	};
}

function readFacts(root: string): RepositoryFacts {
	let scripts: ReadonlySet<string> = new Set();
	try {
		const parsed = MANIFEST_SCRIPTS.safeParse(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")));
		if (parsed.success) scripts = new Set(Object.keys(parsed.data.scripts ?? {}));
	} catch {}
	return {
		lockfile: existsSync(path.join(root, "bun.lock")),
		hostDependencies: (declaredHostPackages(root) ?? []).length > 0,
		changes: readChangeSet(root, changeSource(process.env)),
		scripts,
		biome: existsSync(path.join(root, "biome.json")) || existsSync(path.join(root, "biome.jsonc")),
		sharedDeclaration: existsSync(path.join(root, "omomp-shared.json")),
	};
}

async function pump(stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream, log: string): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const chunk of stream) {
		sink.write(chunk);
		appendFileSync(log, chunk);
		text += decoder.decode(chunk, { stream: true });
	}
	return text + decoder.decode();
}

const grouped = process.env.GITHUB_ACTIONS === "true";

async function runStage(logs: string, stage: CheckStage, command: Command): Promise<Ran> {
	const log = path.join(logs, `${stage}.log`);
	console.log(grouped ? `::group::omomp-check ${stage}: ${command.argv.join(" ")}` : `omomp-check: ${stage}: $ ${command.argv.join(" ")}`);
	const child = Bun.spawn([...command.argv], { cwd: command.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [output] = await Promise.all([pump(child.stdout, process.stdout, log), pump(child.stderr, process.stderr, log)]);
	const exitCode = await child.exited;
	if (grouped) console.log("::endgroup::");
	return { exitCode, output };
}

function describe(result: StageResult): string {
	switch (result.kind) {
		case "passed":
			return "passed";
		case "failed":
			return `failed (exit ${result.exitCode})`;
		case "skipped":
			return `skipped: ${result.reason}`;
	}
}

const cli = parseCli(Bun.argv.slice(2));
if (!statSync(cli.root, { throwIfNoEntry: false })?.isDirectory()) usage(`${cli.root} is not a directory`);
const logs = path.resolve(cli.logs ?? mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "omomp-check-")));
mkdirSync(logs, { recursive: true });
const options: CheckOptions = {
	root: cli.root,
	shared: import.meta.dir,
	bun: process.execPath,
	logs,
	upgradeHost: cli.upgradeHost,
	skipInstall: cli.skipInstall,
};
const facts = readFacts(cli.root);
console.log(`omomp-check: changes: ${describeChanges(facts.changes)}`);
const results = await runChecks(options, facts, (stage, command) => runStage(logs, stage, command));
for (const stage of CHECK_STAGES) {
	const result = results.get(stage);
	if (result !== undefined) console.log(`omomp-check: ${stage}: ${describe(result)}`);
}
const report = reportCommand(options, results, cli.report);
console.log(`omomp-check: report: $ ${report.command.argv.join(" ")}`);
const reporter = Bun.spawn([...report.command.argv], {
	cwd: report.command.cwd,
	env: { ...process.env, OMOMP_STEPS: report.steps },
	stdin: "ignore",
	stdout: "inherit",
	stderr: "inherit",
});
const reported = await reporter.exited;
console.log(`omomp-check: stage logs in ${logs}`);
process.exit(failed(results) || reported !== 0 ? 1 : 0);
