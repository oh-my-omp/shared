import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const GIT_ENV = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};

function exec(cwd: string, cmd: readonly string[], env: Readonly<Record<string, string>> = {}) {
	const proc = Bun.spawnSync([...cmd], { cwd, env: { ...process.env, ...GIT_ENV, ...env }, stdout: "pipe", stderr: "pipe" });
	return { code: proc.exitCode, out: proc.stdout.toString().trim(), err: proc.stderr.toString().trim() };
}

function runRelease(required: readonly string[], runs: readonly (readonly [string, string])[]) {
	const root = mkdtempSync(join(tmpdir(), "omomp-release-"));
	roots.push(root);
	const remote = join(root, "remote.git");
	const work = join(root, "work");
	const bin = join(root, "bin");
	for (const dir of [remote, work, bin]) mkdirSync(dir);
	exec(remote, ["git", "init", "-q", "--bare", "-b", "main"]);
	exec(work, ["git", "init", "-q", "-b", "main"]);
	writeFileSync(
		join(work, "package.json"),
		`${JSON.stringify({ name: "m", version: "0.1.0", omomp: { changelog: "CHANGELOG.md" } }, null, 2)}\n`,
	);
	writeFileSync(join(work, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- a fix\n");
	exec(work, ["git", "add", "."]);
	exec(work, ["git", "commit", "-q", "-m", "init"]);
	exec(work, ["git", "remote", "add", "origin", remote]);
	exec(work, ["git", "push", "-q", "origin", "main"]);
	writeFileSync(join(root, "rules"), required.map((name) => `${name}\n`).join(""));
	writeFileSync(join(root, "runs"), runs.map(([name, state]) => `${name}\t${state}\n`).join(""));
	const gh = join(bin, "gh");
	writeFileSync(
		gh,
		`#!/bin/sh\ncase "$*" in\n*rules/branches/main*) cat "${root}/rules" ;;\n*check-runs*) cat "${root}/runs" ;;\n"release create"*) cat >/dev/null ;;\n*) exit 1 ;;\nesac\n`,
	);
	chmodSync(gh, 0o755);
	const result = exec(work, [process.execPath, join(import.meta.dir, "../release.ts"), "--github-release", "o/r"], {
		PATH: `${bin}:${process.env.PATH ?? ""}`,
	});
	return { ...result, tags: exec(remote, ["git", "tag"]).out };
}

test("a main that passes every required check is released", () => {
	const result = runRelease(
		["check", "Test Bun (macos-latest)"],
		[
			["check", "success"],
			["Test Bun (macos-latest)", "success"],
			["other", "failure"],
		],
	);
	expect(result.out).toContain("omomp-release: released 0.1.1");
	expect(result.tags).toBe("v0.1.1");
});

test.each([
	["failed", [["check", "failure"]], "check (failure)"],
	["is still running", [["check", "in_progress"]], "check (in_progress)"],
	["never ran", [], "check (not run)"],
] as const)("nothing is pushed when a required check %s", (_state, runs, named) => {
	const result = runRelease(["check"], runs);
	expect(result.code).toBe(1);
	expect(result.out).toContain("does not pass its required checks");
	expect(result.out).toContain(named);
	expect(result.tags).toBe("");
});

test("a main without required checks is released as it is", () => {
	expect(runRelease([], [["check", "failure"]]).tags).toBe("v0.1.1");
});
