import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runOmpScenario } from "../lib/harness/omp-runner.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { compileScenario, wireEffectiveReminder } from "../lib/harness/trace-compiler.ts";
import { CHANNEL_B_OPTIONS, HIGH_RISK_TRACES } from "./fixtures/cache-prefix/high-risk.ts";

const REAL_OMP_TIMEOUT_MS = 90_000;

let provider: HarnessProvider | undefined;

beforeAll(() => {
	provider = startHarnessProvider();
});

afterAll(async () => {
	await provider?.stop();
});

describe("channel B: high-risk interleavings on real omp --mode rpc", () => {
	for (const trace of HIGH_RISK_TRACES) {
		test(
			`${trace.name}: byte-level prefix oracle and wire effective reminders`,
			async () => {
				if (provider === undefined) throw new Error("provider did not start");
				const compiled = compileScenario(trace, { ...CHANNEL_B_OPTIONS, id: trace.name, api: "anthropic-messages" });
				const report = await runOmpScenario(provider, compiled.spec, { env: compiled.env });
				const fallback = compiled.spec.rules.length - 1;
				console.info(
					JSON.stringify({
						channel: "B",
						trace: trace.name,
						ms: report.durationMs,
						requests: report.snapshots.length,
						hits: report.ruleHits,
					}),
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
			},
			REAL_OMP_TIMEOUT_MS,
		);
	}
});
