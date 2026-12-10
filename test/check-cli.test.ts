import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CHECK = path.join(import.meta.dir, "..", "check.ts");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omomp-check-cli-")));
const root = path.join(scratch, "repo");
const logs = path.join(scratch, "logs");

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function write(relative: string, text: string): void {
	const file = path.join(root, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
}

mkdirSync(root, { recursive: true });
symlinkSync(path.join(import.meta.dir, "..", "node_modules"), path.join(root, "node_modules"));
write(
	"package.json",
	JSON.stringify({
		name: "omp-check-fixture",
		type: "module",
		omp: { extensions: ["./index.ts"] },
		scripts: { typecheck: "tsc --noEmit", test: "bun test" },
		devDependencies: { "@oh-my-pi/pi-coding-agent": "latest", "@oh-my-pi/pi-utils": "latest", typescript: "latest" },
	}),
);
write(
	"tsconfig.json",
	JSON.stringify({
		compilerOptions: {
			target: "esnext",
			module: "preserve",
			moduleResolution: "bundler",
			allowImportingTsExtensions: true,
			strict: true,
			noEmit: true,
			skipLibCheck: true,
			types: ["bun"],
		},
		include: ["*.ts"],
	}),
);
write(
	"index.ts",
	[
		`import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";`,
		`import { notExportedByUtils } from "@oh-my-pi/pi-utils";`,
		`export default function plugin(pi: ExtensionAPI): void {`,
		`	pi.on("session_start", () => notExportedByUtils);`,
		`}`,
		``,
	].join("\n"),
);
write("index.test.ts", `import { expect, test } from "bun:test";\ntest("adds", () => expect(1 + 1).toBe(2));\n`);
for (const args of [
	["init", "-q"],
	["add", "-A"],
]) {
	const git = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
	if (git.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${git.stderr.toString()}`);
}

function environment(): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !key.startsWith("GITHUB_") && key !== "RUNNER_TEMP") kept[key] = value;
	}
	return kept;
}

describe("check.ts", () => {
	test("runs the gate after a failed type check and reports both failures together", () => {
		const run = Bun.spawnSync(
			["bun", CHECK, "--root", root, "--skip-install", "--logs", logs, "--subject", "oh-my-omp/omp-check-fixture"],
			{
				env: environment(),
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const lines = run.stdout.toString().split("\n");
		expect(run.exitCode).toBe(1);
		expect(
			lines
				.filter((line) => /^omomp-check: [\w-]+: (?:passed|failed|skipped)/.test(line))
				.map((line) => line.replace(/ \(exit \d+\)$/, "")),
		).toEqual([
			"omomp-check: deps: passed",
			"omomp-check: install: skipped: --skip-install: the dependencies are already installed",
			"omomp-check: host-freshness: skipped: no bun.lock: this repository does not install with bun",
			"omomp-check: update: skipped: no --upgrade-host and host-freshness found no @oh-my-pi package behind npm latest",
			"omomp-check: typecheck: failed",
			"omomp-check: gate: failed",
			"omomp-check: lint: skipped: no lint script and no biome.json",
			"omomp-check: test: passed",
			"omomp-check: verify: skipped: no omomp-shared.json",
		]);
		expect(readFileSync(path.join(logs, "typecheck.log"), "utf8")).toContain("error TS2305");
		expect(existsSync(path.join(logs, "gate.json"))).toBe(true);
		const reported = lines.find((line) => line.startsWith("omomp-report: oh-my-omp/omp-check-fixture ("));
		expect(reported).toStartWith("omomp-report: oh-my-omp/omp-check-fixture (scope repo): failed at typecheck+gate: ");
		expect(lines).toContain("omomp-report: summary only: no --issue-repo, no issue read or written");
	}, 120_000);
});
