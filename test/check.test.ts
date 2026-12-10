import { describe, expect, test } from "bun:test";
import {
	type CheckOptions,
	type CheckStage,
	type Command,
	type Ran,
	type RepositoryFacts,
	reportCommand,
	runChecks,
	type StageResult,
} from "../lib/check/pipeline.ts";

const options: CheckOptions = {
	root: "/repo",
	shared: "/shared",
	bun: "bun",
	logs: "/logs",
	upgradeHost: false,
	skipInstall: false,
};

const facts: RepositoryFacts = {
	lockfile: true,
	hostDependencies: true,
	changes: { kind: "listed", source: "local", files: ["index.ts"], release: false },
	scripts: new Set(["typecheck", "lint", "test"]),
	biome: true,
	sharedDeclaration: true,
};

type Fake = { readonly calls: string[]; readonly run: (stage: CheckStage, command: Command) => Promise<Ran> };

function fake(failing: Partial<Record<CheckStage, number>> = {}, hostListing = ""): Fake {
	const calls: string[] = [];
	return {
		calls,
		run: async (stage, command) => {
			calls.push(`${stage}: ${command.argv.join(" ")}`);
			const listing = command.argv.includes("host");
			return { exitCode: listing ? 0 : (failing[stage] ?? 0), output: listing ? hostListing : "" };
		},
	};
}

function outcomes(results: ReadonlyMap<CheckStage, StageResult>): Record<string, string> {
	return Object.fromEntries([...results].map(([stage, result]) => [stage, result.kind]));
}

describe("runChecks", () => {
	test("runs every stage in order and keeps running the gate, lint and tests after the type check fails", async () => {
		const runner = fake({ typecheck: 2, gate: 1 });
		const results = await runChecks(options, facts, runner.run);
		expect(runner.calls).toEqual([
			"deps: bun /shared/deps.ts check /repo",
			"install: bun install --frozen-lockfile",
			"host-freshness: bun /shared/deps.ts freshness /repo",
			"typecheck: bun run typecheck",
			"gate: bun /shared/deps.ts gate /repo --summary /logs/gate.json",
			"lint: bun run lint",
			"test: bun run test",
			"verify: bun /shared/verify.ts /repo",
		]);
		expect(outcomes(results)).toEqual({
			deps: "passed",
			install: "passed",
			"host-freshness": "passed",
			update: "skipped",
			typecheck: "failed",
			gate: "failed",
			lint: "passed",
			test: "passed",
			verify: "passed",
		});
		const report = reportCommand(options, results, { scope: "repo", target: { kind: "summary-only" }, subject: undefined });
		expect(JSON.parse(report.steps)).toEqual({
			deps: { outcome: "success" },
			install: { outcome: "success" },
			"host-freshness": { outcome: "success" },
			update: { outcome: "skipped" },
			typecheck: { outcome: "failure" },
			gate: { outcome: "failure" },
			lint: { outcome: "success" },
			test: { outcome: "success" },
			verify: { outcome: "success" },
		});
		expect(report.command.argv).toEqual([
			"bun",
			"/shared/report.ts",
			"--root",
			"/repo",
			"--logs",
			"/logs",
			"--summary",
			"/logs/gate.json",
			"--scope",
			"repo",
			"--job-status",
			"failure",
		]);
	});

	test("skips the stages that need installed dependencies when install fails, and still compares the shared copies", async () => {
		const runner = fake({ install: 1 });
		const results = await runChecks({ ...options, upgradeHost: true }, facts, runner.run);
		expect(runner.calls.map((call) => call.split(":")[0])).toEqual(["deps", "install", "verify"]);
		expect(outcomes(results)).toMatchObject({
			install: "failed",
			update: "skipped",
			typecheck: "skipped",
			gate: "skipped",
			verify: "passed",
		});
	});

	test("upgrades exactly the host packages deps.ts host --all lists before checking", async () => {
		const runner = fake({}, "@oh-my-pi/pi-catalog\n@oh-my-pi/pi-coding-agent\n");
		const results = await runChecks({ ...options, upgradeHost: true }, facts, runner.run);
		expect(runner.calls.slice(2, 4)).toEqual([
			"update: bun /shared/deps.ts host /repo --all",
			"update: bun update @oh-my-pi/pi-catalog @oh-my-pi/pi-coding-agent",
		]);
		expect(results.get("update")).toEqual({ kind: "passed" });
		const none = await runChecks({ ...options, upgradeHost: true }, facts, fake().run);
		expect(none.get("update")?.kind).toBe("skipped");
	});

	test("checks already installed dependencies with --skip-install, and checks nothing that needs them without a bun.lock", async () => {
		const installed = fake();
		await runChecks({ ...options, skipInstall: true }, facts, installed.run);
		expect(installed.calls.map((call) => call.split(":")[0])).toEqual([
			"deps",
			"host-freshness",
			"typecheck",
			"gate",
			"lint",
			"test",
			"verify",
		]);
		const unlocked = fake();
		const results = await runChecks(options, { ...facts, lockfile: false }, unlocked.run);
		expect(unlocked.calls.map((call) => call.split(":")[0])).toEqual(["deps", "verify"]);
		expect(results.get("install")).toEqual({ kind: "skipped", reason: "no bun.lock: this repository does not install with bun" });
	});

	test("falls back to tsc and Biome without scripts, and skips what the repository has nothing to run for", async () => {
		const bare = fake();
		const results = await runChecks(options, { ...facts, scripts: new Set(), biome: false, sharedDeclaration: false }, bare.run);
		expect(bare.calls).toContain("typecheck: bun x tsc --noEmit");
		expect(outcomes(results)).toMatchObject({ lint: "skipped", test: "skipped", verify: "skipped" });
		const biome = fake();
		await runChecks(options, { ...facts, scripts: new Set() }, biome.run);
		expect(biome.calls).toContain("lint: bun x biome check .");
	});
});

describe("reportCommand", () => {
	test("passes the issue repository only when issues are reported, the subject when given, and a passing job status when nothing failed", async () => {
		const results = await runChecks(options, facts, fake().run);
		const report = reportCommand(options, results, {
			scope: "repo",
			target: { kind: "issue", repository: "oh-my-omp/omp-x" },
			subject: "oh-my-omp/omp-x",
		});
		expect(report.command.argv.slice(-7)).toEqual([
			"repo",
			"--job-status",
			"success",
			"--issue-repo",
			"oh-my-omp/omp-x",
			"--subject",
			"oh-my-omp/omp-x",
		]);
		const summaryOnly = reportCommand(options, results, { scope: "shared", target: { kind: "summary-only" }, subject: undefined }).command
			.argv;
		expect(summaryOnly).not.toContain("--issue-repo");
		expect(summaryOnly).not.toContain("--subject");
	});
});
