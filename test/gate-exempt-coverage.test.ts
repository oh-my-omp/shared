import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkExemptCoverage, EXEMPT_COVERAGE_FILE, SHARED_ROOT } from "../lib/gate/exempt-coverage.ts";
import type { CachePrefixExemption, ExemptCoverage } from "../lib/gate/model.ts";
import { openTsHost } from "../lib/gate/ts-project.ts";

const SUITES: Readonly<Record<string, string>> = {
	"test/fast.test.ts": [
		'import { test } from "bun:test";',
		`import { runOmpScenario } from ${JSON.stringify(path.join(SHARED_ROOT, "lib", "harness", "omp-runner.ts"))};`,
		'const COMPACT_POLICY = "compaction-prefix" as const;',
		'test("covers the replaced prompt", async () => {',
		"\tawait runOmpScenario();",
		"});",
		'test("covers wire request with compaction prefix literal", async () => {',
		'\tawait runOmpScenario({ prefixPolicy: "compaction-prefix" });',
		"});",
		'test("covers wire request with compaction prefix const", async () => {',
		"\tawait runOmpScenario({ prefixPolicy: COMPACT_POLICY });",
		"});",
	].join("\n"),
	"test/plain.test.ts": ['import { test } from "bun:test";', 'test("covers the context hook", () => {});'].join("\n"),
};

const covered: CachePrefixExemption = { rule: "context-mutation", file: "src/a.ts", line: 3, reason: "covered" };
const plain: CachePrefixExemption = { rule: "context-mutation", file: "src/b.ts", line: 4, reason: "plain" };
const unlisted: CachePrefixExemption = { rule: "context-mutation", file: "src/c.ts", line: 5, reason: "unlisted" };
const wrongCase: CachePrefixExemption = { rule: "context-mutation", file: "src/d.ts", line: 6, reason: "wrong case" };
const goneSuite: CachePrefixExemption = { rule: "context-mutation", file: "src/e.ts", line: 7, reason: "gone suite" };

const cover = (exemption: CachePrefixExemption, sharedSuite: string, name: string): ExemptCoverage => ({
	file: exemption.file,
	rule: exemption.rule,
	reason: exemption.reason,
	sharedSuite,
	case: name,
});
const stale: ExemptCoverage = {
	file: "src/f.ts",
	rule: "context-mutation",
	reason: "stale",
	sharedSuite: "test/fast.test.ts",
	case: "covers the replaced prompt",
};

let base: string | undefined;

function dirs(): { readonly root: string; readonly sharedRoot: string } {
	if (base === undefined) throw new Error("fixture did not start");
	return { root: path.join(base, "repository"), sharedRoot: path.join(base, "shared") };
}

async function check(coverage: string, exemptions: readonly CachePrefixExemption[]) {
	const { root, sharedRoot } = dirs();
	await writeFile(path.join(root, EXEMPT_COVERAGE_FILE), coverage);
	const host = openTsHost(root);
	try {
		return await checkExemptCoverage({ root, sharedRoot, exemptions, host });
	} finally {
		await host.close();
	}
}

beforeAll(async () => {
	base = await mkdtemp(path.join(import.meta.dir, "..", ".gate-exempt-coverage-"));
	const { root, sharedRoot } = dirs();
	await mkdir(root, { recursive: true });
	await mkdir(path.join(sharedRoot, "test"), { recursive: true });
	await Promise.all(Object.entries(SUITES).map(([file, text]) => writeFile(path.join(sharedRoot, file), text)));
});

afterAll(async () => {
	if (base !== undefined) await rm(base, { recursive: true, force: true });
});

describe("exempt-e2e-coverage gate", () => {
	test("passes an exemption whose fast E2E case exists, and names every other gap and stale entry", async () => {
		const failures = await check(
			JSON.stringify({
				covers: [
					cover(covered, "test/fast.test.ts", "covers the replaced prompt"),
					cover(plain, "test/plain.test.ts", "covers the context hook"),
					cover(wrongCase, "test/fast.test.ts", "not declared"),
					cover(goneSuite, "test/missing.test.ts", "covers the replaced prompt"),
					stale,
				],
			}),
			[covered, plain, unlisted, wrongCase, goneSuite],
		);
		expect(failures).toEqual([
			{ kind: "unverified-exempt", exemption: plain, gap: { kind: "suite-not-fast-e2e", suite: "test/plain.test.ts" } },
			{ kind: "unverified-exempt", exemption: unlisted, gap: { kind: "no-coverage" } },
			{ kind: "unverified-exempt", exemption: wrongCase, gap: { kind: "case-missing", suite: "test/fast.test.ts", case: "not declared" } },
			{ kind: "unverified-exempt", exemption: goneSuite, gap: { kind: "suite-missing", suite: "test/missing.test.ts" } },
			{ kind: "orphan-exempt-coverage", cover: stale },
		]);
	});

	test("a coverage entry with a different reason does not cover the marker", async () => {
		const failures = await check(
			JSON.stringify({ covers: [{ ...cover(covered, "test/fast.test.ts", "covers the replaced prompt"), reason: "edited" }] }),
			[covered],
		);
		expect(failures.map((failure) => failure.kind)).toEqual(["unverified-exempt", "orphan-exempt-coverage"]);
	});

	test("reports a list that is not JSON or has the wrong shape instead of passing", async () => {
		const notJson = await check("{covers:", [covered]);
		const wrongShape = await check(JSON.stringify({ covers: [{ file: "src/a.ts", rule: "everything" }] }), [covered]);
		expect(notJson.map((failure) => failure.kind)).toEqual(["invalid-exempt-coverage"]);
		expect(wrongShape.map((failure) => failure.kind)).toEqual(["invalid-exempt-coverage"]);
	});

	test("wire-request exemptions require a fast E2E case that exercises compaction-prefix", async () => {
		const withLiteral: CachePrefixExemption = { rule: "wire-request", file: "src/w1.ts", line: 10, reason: "literal" };
		const withConst: CachePrefixExemption = { rule: "wire-request", file: "src/w2.ts", line: 11, reason: "const" };
		const withoutCompaction: CachePrefixExemption = { rule: "wire-request", file: "src/w3.ts", line: 12, reason: "no-compact" };
		const failures = await check(
			JSON.stringify({
				covers: [
					cover(withLiteral, "test/fast.test.ts", "covers wire request with compaction prefix literal"),
					cover(withConst, "test/fast.test.ts", "covers wire request with compaction prefix const"),
					cover(withoutCompaction, "test/fast.test.ts", "covers the replaced prompt"),
				],
			}),
			[withLiteral, withConst, withoutCompaction],
		);
		expect(failures).toEqual([
			{
				kind: "unverified-exempt",
				exemption: withoutCompaction,
				gap: { kind: "case-missing-compaction-prefix", suite: "test/fast.test.ts", case: "covers the replaced prompt" },
			},
		]);
	});
});
