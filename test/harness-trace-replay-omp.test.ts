import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runOmpScenario } from "../lib/harness/omp-runner.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { matches } from "../lib/harness/scenario.ts";
import { type CompactionPlan, compileScenario, wireEffectiveReminder } from "../lib/harness/trace-compiler.ts";
import { CHANNEL_B_OPTIONS, CHANNEL_B_RUNS, witnessTrace } from "./fixtures/cache-prefix/high-risk.ts";

const REAL_OMP_TIMEOUT_MS = 90_000;

let provider: HarnessProvider | undefined;

function compactionServed(plan: CompactionPlan, hits: readonly (number | undefined)[]): boolean {
	switch (plan.kind) {
		case "none":
			return true;
		case "local":
			return hits.filter((hit) => hit === plan.rule).length >= plan.count;
		case "provider-native":
			return hits.filter((hit) => hit === plan.rule).length === plan.count;
	}
}

beforeAll(() => {
	provider = startHarnessProvider();
});

afterAll(async () => {
	await provider?.stop();
});

describe("channel B: Quint witnesses on real omp --mode rpc", () => {
	for (const { witness, api } of CHANNEL_B_RUNS) {
		test(
			`${witness} on ${api}: byte-level prefix oracle, wire effective reminders and compact handoffs`,
			async () => {
				if (provider === undefined) throw new Error("provider did not start");
				const id = `${witness}-${api}`;
				const compiled = compileScenario(await witnessTrace(witness), { ...CHANNEL_B_OPTIONS, id, api });
				const report = await runOmpScenario(provider, compiled.spec, { env: compiled.env });
				const fallback = compiled.spec.rules.length - 1;
				console.info(
					JSON.stringify({ channel: "B", trace: id, ms: report.durationMs, requests: report.snapshots.length, hits: report.ruleHits }),
				);
				expect(report.hostDiagnostics).toEqual([]);
				expect(report.exitCode).toBe(0);
				expect(report.prefixViolations).toEqual([]);
				expect(report.ruleHits.filter((hit) => hit === undefined || hit === fallback)).toEqual([]);
				const checked = report.snapshots.flatMap(({ snapshot }, index) =>
					compiled.expectations
						.filter((expectation) => expectation.rule === report.ruleHits[index])
						.map((expectation) => ({
							rule: expectation.rule,
							source: expectation.source,
							effective: wireEffectiveReminder(snapshot, expectation.source),
						})),
				);
				expect(checked).toEqual(
					compiled.expectations
						.filter((expectation) => report.ruleHits.includes(expectation.rule))
						.map((expectation) => ({ ...expectation })),
				);
				expect(new Set(checked.map((entry) => entry.rule)).size).toBe(new Set(compiled.expectations.map((entry) => entry.rule)).size);
				expect(compactionServed(compiled.compaction, report.ruleHits)).toBe(true);
				const cuts = compiled.branchCuts.map((cut) => {
					const snapshot = report.snapshots[report.ruleHits.indexOf(cut.rule)]?.snapshot;
					return snapshot !== undefined && !matches({ kind: "containsText", text: cut.dropped, scope: "messages" }, snapshot);
				});
				expect(cuts).toEqual(compiled.branchCuts.map(() => true));
			},
			REAL_OMP_TIMEOUT_MS,
		);
	}
});
