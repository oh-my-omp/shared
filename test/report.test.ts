import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorHead, excerpt, hostVersions, observeRun, parseSteps, type StageFailure, type Steps } from "../lib/report/check-run.ts";
import {
	bodyOf,
	type Context,
	changeComment,
	decide,
	type Failure,
	findTracked,
	fingerprintOf,
	formatTime,
	markerOf,
	type Observation,
	observe,
	refreshedBody,
	type Tracked,
	titleOf,
} from "../lib/report/tracking.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "omomp-report-"));

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function directory(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(scratch, "dir-"));
	for (const [relative, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
		writeFileSync(path.join(root, relative), text);
	}
	return root;
}

function steps(outcomes: Record<string, "success" | "failure" | "skipped">): Steps {
	const parsed = parseSteps(
		JSON.stringify(
			Object.fromEntries(Object.entries(outcomes).map(([id, outcome]) => [id, { outcome, conclusion: outcome, outputs: {} }])),
		),
	);
	if (!parsed.ok) throw new Error(parsed.reason);
	return parsed.steps;
}

const LOCK = `{ "lockfileVersion": 1, "packages": { "@oh-my-pi/pi-utils": ["@oh-my-pi/pi-utils@19.1.0", "", {}, "sha512-x"], }, }`;
const MANIFEST = JSON.stringify({ devDependencies: { "@oh-my-pi/pi-utils": "latest" } });

function stage(name: StageFailure["stage"], head: string, signature: readonly string[] = [head], log = head): StageFailure {
	return { stage: name, head, signature, excerpt: log };
}

function stagesFailed(first: StageFailure, ...rest: StageFailure[]): Failure {
	return { kind: "stages-failed", stages: [first, ...rest] };
}

describe("observeRun", () => {
	test("carries every failing stage in check order, not in step order, each with its log head and excerpt", () => {
		const logs = directory({ "test.log": "$ bun test\n(fail) a > b\nerror: expected 1\n", "check.log": "error TS2305: no export\n" });
		const run = observeRun({
			steps: steps({ test: "failure", check: "failure", deps: "success" }),
			jobStatus: "failure",
			logs,
			gateSummary: undefined,
		});
		expect(run).toEqual(
			stagesFailed(
				stage("check", "error TS2305: no export"),
				stage("test", "(fail) a > b", ["(fail) a > b"], "$ bun test\n(fail) a > b\nerror: expected 1"),
			),
		);
	});

	test("keeps the type-check diagnostics and the gate failures together when both fail, each sorted and normalized", () => {
		const typecheckLog = [
			"$ tsc --noEmit",
			"src/b.ts(3,1): error TS2305: Module '\"@oh-my-pi/pi-utils\"' has no exported member 'gone'.",
			"/home/runner/work/omp-x/omp-x/repository/src/a.ts(9,4): error TS2339: Property 'x' does not exist.",
			"src/b.ts(3,1): error TS2305: Module '\"@oh-my-pi/pi-utils\"' has no exported member 'gone'.",
			'error: script "typecheck" exited with code 2',
		].join("\n");
		const run = observeRun({
			steps: steps({ install: "success", typecheck: "failure", gate: "failure", lint: "success" }),
			jobStatus: "failure",
			logs: directory({ "typecheck.log": typecheckLog, "gate.log": "/r: 2 gate failures\n" }),
			gateSummary: {
				hostPackages: [],
				failures: [{ message: "src/b.ts:3 'gone' is not exported by u" }, { message: "src/a.ts:1 partial-host-module" }],
			},
		});
		expect(run).toEqual(
			stagesFailed(
				stage(
					"typecheck",
					"src/b.ts(3,1): error TS2305: Module '\"@oh-my-pi/pi-utils\"' has no exported member 'gone'.",
					[
						"repository/src/a.ts(9,4): error TS2339: Property 'x' does not exist.",
						"src/b.ts(3,1): error TS2305: Module '\"@oh-my-pi/pi-utils\"' has no exported member 'gone'.",
					],
					typecheckLog,
				),
				stage(
					"gate",
					"src/b.ts:3 'gone' is not exported by u",
					["src/a.ts:1 partial-host-module", "src/b.ts:3 'gone' is not exported by u"],
					"/r: 2 gate failures",
				),
			),
		);
	});

	test("signs a host-freshness failure by its sorted finding lines, not by the header naming the root and counts", () => {
		const log = [
			"/home/runner/work/omp-x/omp-x/repository: host-freshness failed: 1 of 3 installed @oh-my-pi packages behind npm latest, 1 unreadable (https://registry.npmjs.org)",
			"  @oh-my-pi/pi-utils 19.4.10 -> 19.4.11",
			"  @oh-my-pi/omptype: npm latest unreadable: HTTP 503",
			"upgrade them with: bun update @oh-my-pi/pi-utils",
		].join("\n");
		const run = observeRun({
			steps: steps({ install: "success", "host-freshness": "failure", update: "success" }),
			jobStatus: "failure",
			logs: directory({ "host-freshness.log": log }),
			gateSummary: undefined,
		});
		expect(run.kind === "stages-failed" && run.stages.map((failure) => [failure.stage, failure.signature])).toEqual([
			["host-freshness", ["@oh-my-pi/omptype: npm latest unreadable: HTTP 503", "@oh-my-pi/pi-utils 19.4.10 -> 19.4.11"]],
		]);
	});

	test("reports a failure outside the stages as setup when the job failed and no stage did", () => {
		const run = observeRun({ steps: steps({ deps: "skipped" }), jobStatus: "failure", logs: directory({}), gateSummary: undefined });
		expect(run).toEqual({ kind: "setup-failed" });
	});

	test("passes when the job succeeded", () => {
		expect(
			observeRun({ steps: steps({ deps: "success", gate: "success" }), jobStatus: "success", logs: directory({}), gateSummary: undefined }),
		).toEqual({
			kind: "passed",
		});
	});

	test("takes the gate head from the gate summary's first failure", () => {
		const run = observeRun({
			steps: steps({ gate: "failure" }),
			jobStatus: "failure",
			logs: directory({ "gate.log": "/r: shape plugin-single\n/r: 2 gate failures\n" }),
			gateSummary: { hostPackages: [], failures: [{ message: "index.ts:3 'x': 'y' is not exported by z" }, { message: "second" }] },
		});
		expect(run.kind === "stages-failed" && run.stages[0].head).toBe("index.ts:3 'x': 'y' is not exported by z");
	});

	test("keeps the stage and says so when the failing stage left no log", () => {
		const run = observeRun({ steps: steps({ install: "failure" }), jobStatus: "failure", logs: directory({}), gateSummary: undefined });
		expect(run).toEqual(stagesFailed(stage("install", "(no log captured)")));
	});
});

describe("errorHead", () => {
	test("picks the first error line and normalizes ANSI, durations, runner paths and hashes", () => {
		const log =
			"\u001b[1mbun install\u001b[0m\nResolving [12.5ms]\nerror: Cannot find module './x' from '/home/runner/work/omp-config/omp-config/repository/a.ts' [340ms] in 0123456789abcdef\n";
		expect(errorHead(log, "install")).toBe("error: Cannot find module './x' from 'repository/a.ts' [<duration>] in <sha>");
	});

	test("drops the package a bun download failed for in install and update, keeping the error kind", () => {
		expect(errorHead("bun install v1.4.4\nerror: ConnectionRefused downloading tarball @opentelemetry/sdk-logs@0.220.0\n", "install")).toBe(
			"error: ConnectionRefused downloading tarball <package>",
		);
		expect(errorHead("Resolving dependencies\nerror: Timeout downloading package manifest @oh-my-pi/pi-utils\n", "update")).toBe(
			"error: Timeout downloading package manifest <package>",
		);
		const unavailable = (path: string): string => errorHead(`error: GET https://registry.npmjs.org/${path} - 503\n`, "install");
		expect(unavailable("@opentelemetry/exporter-logs-otlp-proto/-/exporter-logs-otlp-proto-0.220.0.tgz")).toBe(
			"error: GET https://registry.npmjs.org/<package> - 503",
		);
		expect(unavailable("yargs/-/yargs-18.2.0.tgz")).toBe(unavailable("@types/node/-/node-26.6.6.tgz"));
		expect(errorHead("error: GET https://registry.npmjs.org/yargs - 404\n", "update")).toBe(
			"error: GET https://registry.npmjs.org/<package> - 404",
		);
	});

	test("keeps the wording of other stages and of lines that only mention a download", () => {
		expect(errorHead("(fail) downloading tarball verifies checksum\n", "test")).toBe("(fail) downloading tarball verifies checksum");
		expect(errorHead("error: ConnectionRefused downloading tarball a@1.0.0\n", "check")).toBe(
			"error: ConnectionRefused downloading tarball a@1.0.0",
		);
		expect(errorHead("error: ConnectionRefused downloading tarball a@1.0.0 while seeding\n", "install")).toBe(
			"error: ConnectionRefused downloading tarball a@1.0.0 while seeding",
		);
	});

	test("falls back to the last non-empty line, then to a placeholder", () => {
		expect(errorHead("first\nlast line\n\n", "check")).toBe("last line");
		expect(errorHead("\n\n", "check")).toBe("(no output)");
	});
});

describe("excerpt", () => {
	test("keeps logs of up to 120 lines whole and cuts longer ones to the first 40 and last 80", () => {
		const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
		expect(excerpt(lines(120))).toBe(lines(120));
		const cut = excerpt(lines(121)).split("\n");
		expect(cut).toHaveLength(121);
		expect(cut[39]).toBe("line 40");
		expect(cut[40]).toBe("… 1 lines omitted …");
		expect(cut[41]).toBe("line 42");
		expect(cut.at(-1)).toBe("line 121");
	});

	test("caps the excerpt at 20000 characters, keeping its start and end", () => {
		const long = `HEAD${"x".repeat(50_000)}TAIL`;
		const cut = excerpt(long);
		expect(cut.startsWith("HEAD")).toBe(true);
		expect(cut.endsWith("TAIL")).toBe(true);
		expect(cut).toContain("… 30008 characters omitted …");
	});
});

describe("hostVersions", () => {
	test("prefers the gate summary, then node_modules after a successful install and update, then bun.lock, then package.json", () => {
		const root = directory({
			"bun.lock": LOCK,
			"package.json": MANIFEST,
			"node_modules/@oh-my-pi/pi-utils/package.json": JSON.stringify({ name: "@oh-my-pi/pi-utils", version: "19.2.1" }),
		});
		const summary = { hostPackages: [{ name: "@oh-my-pi/pi-utils", version: "19.3.0" }], failures: [] };
		expect(hostVersions(root, steps({ install: "success", update: "success" }), summary)).toEqual({
			source: "gate-summary",
			packages: summary.hostPackages,
		});
		expect(hostVersions(root, steps({ install: "success", update: "success" }), undefined)).toEqual({
			source: "node_modules",
			packages: [{ name: "@oh-my-pi/pi-utils", version: "19.2.1" }],
		});
		expect(hostVersions(root, steps({ install: "success", update: "skipped" }), undefined)).toEqual({
			source: "node_modules",
			packages: [{ name: "@oh-my-pi/pi-utils", version: "19.2.1" }],
		});
		expect(hostVersions(root, steps({ install: "success", update: "failure" }), undefined)).toEqual({
			source: "bun.lock",
			packages: [{ name: "@oh-my-pi/pi-utils", version: "19.1.0" }],
		});
		expect(hostVersions(directory({ "package.json": MANIFEST }), steps({ install: "failure" }), undefined)).toEqual({
			source: "package.json",
			packages: [{ name: "@oh-my-pi/pi-utils", version: "latest" }],
		});
		expect(hostVersions(directory({}), steps({ deps: "failure" }), undefined)).toEqual({ source: "none" });
	});
});

describe("tracking state machine", () => {
	const failure = stagesFailed(stage("update", "error: boom"));
	const versions = { source: "bun.lock", packages: [{ name: "@oh-my-pi/pi-coding-agent", version: "19.2.1" }] } as const;
	const observed = observe(failure, versions);
	const fingerprint = fingerprintOf(failure, versions);
	const tracked = (print: string | undefined): Tracked => ({
		number: 7,
		url: "u",
		body: "",
		fingerprint: print,
		firstFailed: "2026-11-20T18:00:00.000Z",
	});

	test("creates on a failure with no tracking issue, refreshes the body for the same fingerprint, comments when it changes", () => {
		expect(decide(observed, undefined).kind).toBe("create");
		expect(decide(observed, tracked(fingerprint)).kind).toBe("refresh-body");
		expect(decide(observed, tracked("0000000000000000")).kind).toBe("update-and-comment");
	});

	test("closes the tracking issue when the check passes and does nothing without one", () => {
		expect(decide({ kind: "passed" }, tracked(fingerprint))).toEqual({ kind: "close", issue: tracked(fingerprint) });
		expect(decide({ kind: "passed" }, undefined)).toEqual({ kind: "noop" });
	});

	test("changes the fingerprint with the failed stages, their signatures or the versions, and only with them", () => {
		expect(fingerprintOf(stagesFailed(stage("update", "error: boom", ["error: boom"], "other output")), versions)).toBe(fingerprint);
		expect(fingerprintOf(stagesFailed(stage("install", "error: boom")), versions)).not.toBe(fingerprint);
		expect(fingerprintOf(stagesFailed(stage("update", "error: other")), versions)).not.toBe(fingerprint);
		expect(fingerprintOf(stagesFailed(stage("update", "error: boom"), stage("gate", "x")), versions)).not.toBe(fingerprint);
		expect(fingerprintOf(failure, { source: "bun.lock", packages: [{ name: "@oh-my-pi/pi-coding-agent", version: "19.3.0" }] })).not.toBe(
			fingerprint,
		);
		const typecheck = (diagnostics: readonly string[]): string =>
			fingerprintOf(stagesFailed(stage("typecheck", "first", diagnostics), stage("gate", "g", ["g"])), versions);
		expect(typecheck(["a.ts(1,1): error TS1", "b.ts(2,2): error TS2"])).not.toBe(typecheck(["a.ts(1,1): error TS1"]));
		expect(typecheck(["a.ts(1,1): error TS1"])).toBe(
			fingerprintOf(stagesFailed(stage("typecheck", "another head", ["a.ts(1,1): error TS1"]), stage("gate", "g", ["g"])), versions),
		);
	});

	test("treats install failures that differ only in which package bun reported first as one failure, and a new error kind as a change", () => {
		const installFailed = (log: string): Observation =>
			observe(
				observeRun({
					steps: steps({ install: "failure" }),
					jobStatus: "failure",
					logs: directory({ "install.log": log }),
					gateSummary: undefined,
				}),
				versions,
			);
		const first = installFailed(
			"bun install v1.4.4\nerror: ConnectionRefused downloading tarball @opentelemetry/sdk-logs@0.220.0\n\nerror: ConnectionRefused downloading tarball y18n@5.0.8\n",
		);
		if (first.kind !== "failed") throw new Error("expected a failure");
		const seen = tracked(first.fingerprint);
		const reordered = installFailed(
			"bun install v1.4.4\nerror: ConnectionRefused downloading tarball @opentelemetry/context-async-hooks@2.9.0\n",
		);
		expect(decide(reordered, seen).kind).toBe("refresh-body");
		expect(decide(installFailed("error: Timeout downloading tarball @opentelemetry/sdk-logs@0.220.0\n"), seen).kind).toBe(
			"update-and-comment",
		);
		expect(decide(installFailed("error: lockfile had changes, but lockfile is frozen\n"), seen).kind).toBe("update-and-comment");
	});

	test("finds the issue carrying this scope's marker and reads back the fingerprint and first failure it wrote", () => {
		const ctx: Context = { subject: "oh-my-omp/shared", scope: "shared", runUrl: "https://run", now: new Date("2026-11-27T18:03:00Z") };
		const body = bodyOf({ ctx, failure, versions, fingerprint, firstFailed: "2026-11-20T18:00:00.000Z" });
		const issues = [
			{ number: 3, url: "repo-scope", body: `${markerOf("repo")}\n<!-- omomp-upstream-check-fingerprint:aaaa -->` },
			{ number: 9, url: "later", body },
			{ number: 5, url: "shared-scope", body },
			{ number: 1, url: "unrelated", body: "no marker" },
			{
				number: 2,
				url: "quotes the marker",
				body: `Acceptance: the reporter keeps one issue marked \`${markerOf("shared")}\`.\n${markerOf("shared")}`,
			},
		];
		expect(findTracked(issues, "shared")).toEqual({
			number: 5,
			url: "shared-scope",
			body,
			fingerprint,
			firstFailed: "2026-11-20T18:00:00.000Z",
		});
		expect(findTracked(issues.slice(3), "shared")).toBeUndefined();
		const damaged = body.replace("first-failed:2026-11-20T18:00:00.000Z", "first-failed:(edited)");
		expect(findTracked([{ number: 5, url: "u", body: damaged }], "shared")?.firstFailed).toBeUndefined();
		expect(body).toContain("| 首次失败 | 2026-11-20 18:00 UTC / 2026-11-21 03:00 GMT+9 |");
		expect(body).toContain("| 最近一次失败 | 2026-11-27 18:03 UTC / 2026-11-28 03:03 GMT+9 |");
	});
});

describe("issue text", () => {
	const versions = { source: "gate-summary", packages: [{ name: "@oh-my-pi/pi-coding-agent", version: "19.4.9" }] } as const;
	const merged = stagesFailed(
		stage("typecheck", "a.ts(1,1): error TS2305: gone", ["a.ts(1,1): error TS2305: gone", "b.ts(2,2): error TS2339: x"], "tsc output"),
		stage("gate", "a.ts:1 'gone' is not exported", ["a.ts:1 'gone' is not exported"], "gate output"),
	);

	test("writes the type-check diagnostics and the gate failures into one body under the stages that failed", () => {
		const ctx: Context = { subject: "oh-my-omp/omp-x", scope: "repo", runUrl: "https://run", now: new Date("2026-12-01T18:00:00Z") };
		const body = bodyOf({
			ctx,
			failure: merged,
			versions,
			fingerprint: fingerprintOf(merged, versions),
			firstFailed: ctx.now.toISOString(),
		});
		const lines = body.split("\n");
		expect(lines[0]).toBe(markerOf("repo"));
		expect(lines).toContain("| 失败阶段 | `typecheck`（`bun run typecheck`）、`gate`（`bun deps.ts gate --summary`） |");
		expect(lines.filter((line) => line.startsWith("## "))).toEqual([
			"## `typecheck`（`bun run typecheck`）",
			"## `gate`（`bun deps.ts gate --summary`）",
			"## @oh-my-pi 版本",
		]);
		expect(body).toContain("失败明细（2 条）：\n\n```text\na.ts(1,1): error TS2305: gone\nb.ts(2,2): error TS2339: x\n```");
		expect(body).toContain("```text\ngate output\n```");
		expect(titleOf(ctx, merged, versions)).toBe("omomp-check 失败：oh-my-omp/omp-x · typecheck+gate · @oh-my-pi/pi-coding-agent@19.4.9");
		expect(changeComment({ ctx, failure: merged, versions, previous: "0", fingerprint: "1" })).toContain(
			"typecheck: a.ts(1,1): error TS2305: gone\ngate: a.ts:1 'gone' is not exported",
		);
	});

	test("tracks a trace-e2e failure under its own marker and title", () => {
		const ctx: Context = { subject: "oh-my-omp/shared", scope: "trace-e2e", runUrl: undefined, now: new Date("2026-12-01T18:00:00Z") };
		const failure = stagesFailed(stage("e2e", "(fail) harness e2e > todo tool"));
		const body = bodyOf({ ctx, failure, versions, fingerprint: fingerprintOf(failure, versions), firstFailed: ctx.now.toISOString() });
		expect(titleOf(ctx, failure, versions)).toBe("omomp trace-e2e 失败：oh-my-omp/shared · e2e · @oh-my-pi/pi-coding-agent@19.4.9");
		const issues = [{ number: 4, url: "trace", body }];
		expect(findTracked(issues, "trace-e2e")?.url).toBe("trace");
		expect(findTracked(issues, "shared")).toBeUndefined();
	});
});

describe("refreshedBody", () => {
	const failure = stagesFailed(stage("test", "error: x", ["error: x"], "first run output"));
	const versions = { source: "none" } as const;
	const first: Context = { subject: "s", scope: "repo", runUrl: "https://run/1", now: new Date("2026-11-26T18:02:00Z") };
	const body = bodyOf({
		ctx: first,
		failure,
		versions,
		fingerprint: fingerprintOf(failure, versions),
		firstFailed: first.now.toISOString(),
	});

	test("changes only the latest-failure time and run link, keeping the rest of the body", () => {
		const next: Context = { ...first, runUrl: "https://run/2", now: new Date("2026-11-27T18:04:00Z") };
		const refreshed = refreshedBody(body, next) ?? "";
		const differing = body.split("\n").flatMap((line, i) => (line === refreshed.split("\n")[i] ? [] : [refreshed.split("\n")[i]]));
		expect(differing).toEqual(["| 最近一次失败 | 2026-11-27 18:04 UTC / 2026-11-28 03:04 GMT+9 |", "| 最近一次 run | https://run/2 |"]);
	});

	test("returns undefined when a person removed the rows, so the caller rewrites the whole body", () => {
		expect(refreshedBody(body.replace(/^\| 最近一次 run \|.*$/m, ""), first)).toBeUndefined();
	});
});

describe("formatTime", () => {
	test("prints the minute in UTC and in GMT+9 across a date change", () => {
		expect(formatTime(new Date("2026-12-31T15:30:59Z"))).toBe("2026-12-31 15:30 UTC / 2027-01-01 00:30 GMT+9");
	});
});
