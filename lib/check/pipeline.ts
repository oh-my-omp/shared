import path from "node:path";
import { type ChangeSet, codeChanged, FRESHNESS_EXIT } from "../host-freshness.ts";
import type { Stage } from "../report/check-run.ts";
import type { Scope } from "../report/tracking.ts";

export const CHECK_STAGES = [
	"deps",
	"install",
	"host-freshness",
	"update",
	"typecheck",
	"gate",
	"lint",
	"test",
	"verify",
] as const satisfies readonly Stage[];
export type CheckStage = (typeof CHECK_STAGES)[number];

export type StageResult =
	| { readonly kind: "passed" }
	| { readonly kind: "failed"; readonly exitCode: number }
	| { readonly kind: "skipped"; readonly reason: string };

export type RepositoryFacts = {
	readonly lockfile: boolean;
	readonly hostDependencies: boolean;
	readonly changes: ChangeSet;
	readonly scripts: ReadonlySet<string>;
	readonly biome: boolean;
	readonly sharedDeclaration: boolean;
};

export type CheckOptions = {
	readonly root: string;
	readonly shared: string;
	readonly bun: string;
	readonly logs: string;
	readonly upgradeHost: boolean;
	readonly skipInstall: boolean;
};

export type Command = { readonly argv: readonly string[]; readonly cwd: string };

export type Ran = { readonly exitCode: number; readonly output: string };

export type Runner = (stage: CheckStage, command: Command) => Promise<Ran>;

export type Results = ReadonlyMap<CheckStage, StageResult>;

export type ReportTarget = { readonly kind: "summary-only" } | { readonly kind: "issue"; readonly repository: string };

export type ReportSettings = { readonly scope: Scope; readonly target: ReportTarget; readonly subject: string | undefined };

const HOST_SCOPE = "@oh-my-pi/";

function skipped(reason: string): StageResult {
	return { kind: "skipped", reason };
}

async function attempt(run: Runner, stage: CheckStage, command: Command): Promise<StageResult> {
	const { exitCode } = await run(stage, command);
	return exitCode === 0 ? { kind: "passed" } : { kind: "failed", exitCode };
}

export function gateSummaryFile(options: CheckOptions): string {
	return path.join(options.logs, "gate.json");
}

async function update(options: CheckOptions, run: Runner): Promise<StageResult> {
	const listed = await run("update", {
		argv: [options.bun, path.join(options.shared, "deps.ts"), "host", options.root, "--all"],
		cwd: options.root,
	});
	if (listed.exitCode !== 0) return { kind: "failed", exitCode: listed.exitCode };
	const packages = listed.output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith(HOST_SCOPE));
	if (packages.length === 0) return skipped("deps.ts host --all lists no @oh-my-pi package");
	return attempt(run, "update", { argv: [options.bun, "update", ...packages], cwd: options.root });
}

async function hostFreshness(options: CheckOptions, facts: RepositoryFacts, prepared: boolean, run: Runner): Promise<StageResult> {
	if (options.upgradeHost) return skipped("--upgrade-host: the update stage upgrades every @oh-my-pi package");
	if (!facts.lockfile) return skipped("no bun.lock: this repository does not install with bun");
	if (!facts.hostDependencies) return skipped("package.json declares no @oh-my-pi dependency");
	if (!codeChanged(facts.changes)) return skipped("no code files changed");
	if (!prepared) return skipped("the dependencies are not installed");
	return attempt(run, "host-freshness", {
		argv: [options.bun, path.join(options.shared, "deps.ts"), "freshness", options.root],
		cwd: options.root,
	});
}

export async function runChecks(options: CheckOptions, facts: RepositoryFacts, run: Runner): Promise<Results> {
	const results = new Map<CheckStage, StageResult>();
	const at = (argv: readonly string[]): Command => ({ argv, cwd: options.root });
	const shared = (script: string, ...args: string[]): Command => at([options.bun, path.join(options.shared, script), ...args]);
	results.set("deps", await attempt(run, "deps", shared("deps.ts", "check", options.root)));
	const install = options.skipInstall
		? skipped("--skip-install: the dependencies are already installed")
		: facts.lockfile
			? await attempt(run, "install", at([options.bun, "install", "--frozen-lockfile"]))
			: skipped("no bun.lock: this repository does not install with bun");
	results.set("install", install);
	const prepared = install.kind === "passed" || options.skipInstall;
	const unprepared = skipped("the dependencies are not installed");
	const freshness = await hostFreshness(options, facts, prepared, run);
	results.set("host-freshness", freshness);
	const behind = freshness.kind === "failed" && freshness.exitCode === FRESHNESS_EXIT.behind;
	results.set(
		"update",
		!options.upgradeHost && !behind
			? skipped("no --upgrade-host and host-freshness found no @oh-my-pi package behind npm latest")
			: prepared
				? await update(options, run)
				: unprepared,
	);
	results.set(
		"typecheck",
		!prepared
			? unprepared
			: await attempt(
					run,
					"typecheck",
					at(facts.scripts.has("typecheck") ? [options.bun, "run", "typecheck"] : [options.bun, "x", "tsc", "--noEmit"]),
				),
	);
	results.set(
		"gate",
		prepared ? await attempt(run, "gate", shared("deps.ts", "gate", options.root, "--summary", gateSummaryFile(options))) : unprepared,
	);
	const lint = facts.scripts.has("lint")
		? [options.bun, "run", "lint"]
		: facts.biome
			? [options.bun, "x", "biome", "check", "."]
			: undefined;
	results.set(
		"lint",
		!prepared ? unprepared : lint === undefined ? skipped("no lint script and no biome.json") : await attempt(run, "lint", at(lint)),
	);
	results.set(
		"test",
		!prepared
			? unprepared
			: facts.scripts.has("test")
				? await attempt(run, "test", at([options.bun, "run", "test"]))
				: skipped("no test script"),
	);
	results.set(
		"verify",
		facts.sharedDeclaration ? await attempt(run, "verify", shared("verify.ts", options.root)) : skipped("no omomp-shared.json"),
	);
	return results;
}

export function failed(results: Results): boolean {
	return [...results.values()].some((result) => result.kind === "failed");
}

export function stepsJson(results: Results): string {
	const outcome = (result: StageResult): string => {
		switch (result.kind) {
			case "passed":
				return "success";
			case "failed":
				return "failure";
			case "skipped":
				return "skipped";
		}
	};
	return JSON.stringify(
		Object.fromEntries(
			CHECK_STAGES.flatMap((stage) => {
				const result = results.get(stage);
				return result === undefined ? [] : [[stage, { outcome: outcome(result) }]];
			}),
		),
	);
}

export function reportCommand(
	options: CheckOptions,
	results: Results,
	report: ReportSettings,
): { readonly command: Command; readonly steps: string } {
	const { scope, target, subject } = report;
	const argv = [
		options.bun,
		path.join(options.shared, "report.ts"),
		"--root",
		options.root,
		"--logs",
		options.logs,
		"--summary",
		gateSummaryFile(options),
		"--scope",
		scope,
		"--job-status",
		failed(results) ? "failure" : "success",
		...(target.kind === "issue" ? ["--issue-repo", target.repository] : []),
		...(subject === undefined ? [] : ["--subject", subject]),
	];
	return { command: { argv, cwd: options.root }, steps: stepsJson(results) };
}
