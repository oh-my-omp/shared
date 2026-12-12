import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { createE2eLogger } from "./lib/ui-e2e/logger.ts";
import { formatRepoReport, type RepoE2eReport, runRepoUiE2e } from "./lib/ui-e2e/runner.ts";
import { startTernUiSession, type TernUiSession } from "./lib/ui-e2e/tern-runner.ts";
import type { UiBackend } from "./src/ui-e2e.ts";

const SHARED_ROOT = import.meta.dir;
const USAGE = [
	"usage: bun e2e.ts <repository root> [--backend both|tui|tern] [--gate-only] [--require-tern] [--filter <substr>] [--log-dir <dir>] [--report-dir <dir>] [--omp <path>] [--quiet]",
	"       bun e2e.ts --all [--workspace <dir>] [--backend both|tui|tern] [--gate-only] [--require-tern] [--filter <substr>] [--log-dir <dir>] [--report-dir <dir>] [--quiet]",
].join("\n");

type CliOptions = {
	readonly targets: readonly string[];
	readonly all: boolean;
	readonly workspace: string;
	readonly backends: readonly UiBackend[];
	readonly gateOnly: boolean;
	readonly requireTern: boolean;
	readonly quiet: boolean;
	readonly filter?: string;
	readonly logDir: string;
	readonly ompPath?: string;
};

function defaultLogDir(): string {
	const stamp = new Date().toISOString().replaceAll(":", "-").replace(/\..+$/, "");
	return path.join("/tmp", "omomp-ui-e2e-logs", `${stamp}-${process.pid}`);
}

function parseBackends(value: string): readonly UiBackend[] | undefined {
	switch (value) {
		case "both":
			return ["tui", "tern"];
		case "tui":
			return ["tui"];
		case "tern":
			return ["tern"];
		default:
			return undefined;
	}
}

function parseArgs(argv: readonly string[]): CliOptions | undefined {
	const targets: string[] = [];
	let all = false;
	let workspace = path.resolve(SHARED_ROOT, "..");
	let backends: readonly UiBackend[] = ["tui", "tern"];
	let gateOnly = false;
	let requireTern = false;
	let quiet = false;
	let filter: string | undefined;
	let logDir: string | undefined;
	let ompPath: string | undefined;

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === undefined) continue;
		if (arg === "--all") all = true;
		else if (arg === "--gate-only") gateOnly = true;
		else if (arg === "--require-tern") requireTern = true;
		else if (arg === "--quiet") quiet = true;
		else if (arg === "--backend" && argv[index + 1] !== undefined) {
			const parsed = parseBackends(argv[++index] ?? "");
			if (parsed === undefined) return undefined;
			backends = parsed;
		} else if (arg === "--workspace" && argv[index + 1] !== undefined) {
			workspace = path.resolve(argv[++index] ?? "");
		} else if (arg === "--filter" && argv[index + 1] !== undefined) {
			filter = argv[++index];
		} else if ((arg === "--log-dir" || arg === "--report-dir") && argv[index + 1] !== undefined) {
			logDir = path.resolve(argv[++index] ?? "");
		} else if (arg === "--omp" && argv[index + 1] !== undefined) {
			ompPath = argv[++index];
		} else if (!arg.startsWith("--")) {
			targets.push(path.resolve(arg));
		} else {
			return undefined;
		}
	}
	if (!all && targets.length === 0) return undefined;
	return { targets, all, workspace, backends, gateOnly, requireTern, quiet, filter, logDir: logDir ?? defaultLogDir(), ompPath };
}

function discoverSiblingRepos(workspace: string): string[] {
	const repos: string[] = [];
	for (const entry of readdirSync(workspace, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const dir = path.join(workspace, entry.name);
		if (path.resolve(dir) === path.resolve(SHARED_ROOT)) continue;
		if (!existsSync(path.join(dir, "package.json"))) continue;
		repos.push(dir);
	}
	repos.sort();
	return repos;
}

function printSummaryMatrix(reports: readonly RepoE2eReport[]): void {
	console.log("");
	console.log("Summary:");
	for (const report of reports) {
		const tui = report.results.filter((r) => r.backend === "tui");
		const tern = report.results.filter((r) => r.backend === "tern");
		const summarize = (list: readonly (typeof report.results)[number][]) => {
			if (list.length === 0) return "-";
			const failed = list.filter((r) => r.status === "failed").length;
			const skipped = list.filter((r) => r.status === "skipped").length;
			const passed = list.filter((r) => r.status === "passed").length;
			return `${passed}p/${failed}f/${skipped}s`;
		};
		const gate = report.gate.failures.length === 0 ? "PASS" : `FAIL(${report.gate.failures.length})`;
		console.log(
			`  ${report.repo.padEnd(26)} surfaces=${String(report.gate.surfaces.length).padStart(2)}  gate=${gate.padEnd(8)}  tui=${summarize(tui).padEnd(9)}  tern=${summarize(tern)}`,
		);
	}
}

const options = parseArgs(Bun.argv.slice(2));
if (options === undefined) {
	console.error(USAGE);
	process.exit(2);
}

const repos = options.all ? discoverSiblingRepos(options.workspace) : [...options.targets];
for (const dir of repos) {
	if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
		console.error(`e2e.ts: ${dir} is not a directory`);
		process.exit(2);
	}
}

const logger = createE2eLogger(options.logDir, { quiet: options.quiet });
logger.info("ui-e2e", `logs & artifacts: ${logger.logDir}`);

let sharedTern: TernUiSession | undefined;
const reports: RepoE2eReport[] = [];
try {
	if (!options.gateOnly && options.backends.includes("tern") && repos.length > 1 && Bun.which("tern") !== null) {
		sharedTern = await startTernUiSession(logger);
	}
	for (const repoRoot of repos) {
		const report = await runRepoUiE2e({
			repoRoot,
			sharedRoot: SHARED_ROOT,
			backends: options.backends,
			gateOnly: options.gateOnly,
			requireTern: options.requireTern,
			scenarioFilter: options.filter,
			ompPath: options.ompPath,
			logDir: options.logDir,
			logger,
			ternSession: sharedTern,
		});
		reports.push(report);
	}
} finally {
	if (sharedTern !== undefined) await sharedTern.quit();
}

console.log("");
for (const report of reports) {
	for (const line of formatRepoReport(report)) console.log(line);
}
if (reports.length > 1) printSummaryMatrix(reports);
console.log(`Logs: ${logger.logDir}`);
process.exit(reports.every((report) => report.ok) ? 0 : 1);
