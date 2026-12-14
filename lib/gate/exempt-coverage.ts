import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";
import type { CallExpression, Node } from "typescript/unstable/ast";
import { isCallExpression, isIdentifier, isPropertyAccessExpression, isStringLiteral } from "typescript/unstable/ast/is";
import type { CachePrefixExemption, CachePrefixRule, ExemptCoverage, GateFailure } from "./model.ts";
import type { TsHost, TsProject } from "./ts-project.ts";

export const EXEMPT_COVERAGE_FILE = "cache-prefix-exempt-e2e.json";
export const SHARED_ROOT = path.resolve(import.meta.dir, "..", "..");

type CoverageFailure = Extract<GateFailure, { readonly kind: "unverified-exempt" | "orphan-exempt-coverage" | "invalid-exempt-coverage" }>;

type Suite =
	| { readonly kind: "missing" }
	| { readonly kind: "not-fast-e2e" }
	| { readonly kind: "fast-e2e"; readonly cases: ReadonlySet<string>; readonly compactionPrefixCases: ReadonlySet<string> };

const RULE: ZodLikeSchema<CachePrefixRule> = z.enum(["system-prompt", "context-mutation", "wire-request"]);

const COVERAGE: ZodLikeSchema<{ readonly covers: readonly ExemptCoverage[] }> = z.object({
	covers: z.array(z.object({ file: z.string(), rule: RULE, reason: z.string(), sharedSuite: z.string(), case: z.string() })),
});

const TEST_CALLEES: Readonly<Record<string, true>> = { test: true, it: true };

function sameSite(exemption: CachePrefixExemption, cover: ExemptCoverage): boolean {
	return exemption.file === cover.file && exemption.rule === cover.rule && exemption.reason === cover.reason;
}

async function readCoverage(root: string): Promise<{ readonly covers: readonly ExemptCoverage[] } | CoverageFailure> {
	const file = path.join(root, EXEMPT_COVERAGE_FILE);
	if (!existsSync(file)) return { covers: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		return { kind: "invalid-exempt-coverage", reason: error instanceof Error ? error.message : String(error) };
	}
	const parsed = COVERAGE.safeParse(raw);
	if (parsed.success) return parsed.data;
	return { kind: "invalid-exempt-coverage", reason: parsed.error.issues.map((issue) => issue.message).join("; ") };
}

function calls(node: Node, into: CallExpression[]): CallExpression[] {
	if (isCallExpression(node)) into.push(node);
	node.forEachChild((child) => {
		calls(child, into);
	});
	return into;
}

async function usesCompactionPrefix(project: TsProject, root: Node): Promise<boolean> {
	const candidates: Node[] = [];
	const visit = (node: Node): void => {
		if (isStringLiteral(node) || isIdentifier(node) || isPropertyAccessExpression(node)) candidates.push(node);
		node.forEachChild(visit);
	};
	visit(root);
	for (const candidate of candidates) {
		if (isStringLiteral(candidate)) {
			if (candidate.text === "compaction-prefix") return true;
			continue;
		}
		if ((await project.stringLiteralType(candidate)) === "compaction-prefix") return true;
	}
	return false;
}

async function inspectSuite(host: TsHost, file: string): Promise<Suite> {
	if (!existsSync(file)) return { kind: "missing" };
	const project = await host.open([file]);
	const source = await project.sourceFile(file);
	if (source === undefined) return { kind: "missing" };
	const found = calls(source, []);
	const cases = new Set<string>();
	const compactionPrefixCases = new Set<string>();
	let drivesOmp = false;
	for (const call of found) {
		const [first, second] = call.arguments;
		if (isIdentifier(call.expression) && TEST_CALLEES[call.expression.text] === true && first !== undefined && isStringLiteral(first)) {
			cases.add(first.text);
			if (second !== undefined && (await usesCompactionPrefix(project, second))) {
				compactionPrefixCases.add(first.text);
			}
		}
		if ((await project.resolvedSymbolName(call.expression))?.name === "runOmpScenario") drivesOmp = true;
	}
	return drivesOmp ? { kind: "fast-e2e", cases, compactionPrefixCases } : { kind: "not-fast-e2e" };
}

export async function checkExemptCoverage(input: {
	readonly root: string;
	readonly sharedRoot: string;
	readonly exemptions: readonly CachePrefixExemption[];
	readonly host: TsHost;
}): Promise<CoverageFailure[]> {
	const coverage = await readCoverage(input.root);
	if ("kind" in coverage) return [coverage];
	const suites = new Map<string, Suite>();
	const suiteOf = async (relative: string): Promise<Suite> => {
		const known = suites.get(relative);
		if (known !== undefined) return known;
		const inspected = await inspectSuite(input.host, path.join(input.sharedRoot, relative));
		suites.set(relative, inspected);
		return inspected;
	};
	const failures: CoverageFailure[] = [];
	for (const exemption of input.exemptions) {
		const cover = coverage.covers.find((entry) => sameSite(exemption, entry));
		if (cover === undefined) {
			failures.push({ kind: "unverified-exempt", exemption, gap: { kind: "no-coverage" } });
			continue;
		}
		const suite = await suiteOf(cover.sharedSuite);
		switch (suite.kind) {
			case "missing":
				failures.push({ kind: "unverified-exempt", exemption, gap: { kind: "suite-missing", suite: cover.sharedSuite } });
				break;
			case "not-fast-e2e":
				failures.push({ kind: "unverified-exempt", exemption, gap: { kind: "suite-not-fast-e2e", suite: cover.sharedSuite } });
				break;
			case "fast-e2e":
				if (!suite.cases.has(cover.case)) {
					failures.push({
						kind: "unverified-exempt",
						exemption,
						gap: { kind: "case-missing", suite: cover.sharedSuite, case: cover.case },
					});
				} else if (exemption.rule === "wire-request" && !suite.compactionPrefixCases.has(cover.case)) {
					failures.push({
						kind: "unverified-exempt",
						exemption,
						gap: { kind: "case-missing-compaction-prefix", suite: cover.sharedSuite, case: cover.case },
					});
				}
				break;
		}
	}
	for (const cover of coverage.covers) {
		if (!input.exemptions.some((exemption) => sameSite(exemption, cover))) failures.push({ kind: "orphan-exempt-coverage", cover });
	}
	return failures;
}
