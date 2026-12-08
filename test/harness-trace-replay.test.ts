import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { CompiledFixtures } from "../lib/harness/compile-traces.ts";
import { compileItfTrace, compileScenario, type ProtocolTrace, replayProtocol, TraceCompileError } from "../lib/harness/trace-compiler.ts";
import { CHANNEL_B_OPTIONS, HIGH_RISK_TRACES } from "./fixtures/cache-prefix/high-risk.ts";

const FIXTURES = path.join(import.meta.dir, "fixtures", "cache-prefix");
const WITNESSES = [
	"witnessToolBatchAbortNextPrompt",
	"witnessMultiDeltaLocalCompactResume",
	"witnessRemoteCompactResume",
	"witnessSetActiveToolsMultiTurn",
	"witnessBranchSwitchResume",
] as const;

const b1 = { kind: "text", body: "b1" } as const;

async function witnessTrace(name: string): Promise<ProtocolTrace> {
	const outcome = compileItfTrace(name, JSON.parse(await readFile(path.join(FIXTURES, `${name}.itf.json`), "utf8")));
	if (outcome.kind !== "compiled") throw new Error(`${name} was skipped: ${outcome.reason} at state ${outcome.state}`);
	return outcome.trace;
}

describe("channel A: Quint traces replayed through the real shared modules", () => {
	test("the witness fixtures are exactly the Quint coverage targets", async () => {
		const files = (await readdir(FIXTURES)).filter((file) => file.endsWith(".itf.json")).map((file) => file.replace(/\.itf\.json$/, ""));
		expect(files.sort()).toEqual([...WITNESSES].sort());
	});

	for (const witness of WITNESSES) {
		test(`${witness}: every step matches the Quint result and every request keeps the three invariants`, async () => {
			const trace = await witnessTrace(witness);
			const report = replayProtocol(trace);
			console.info(
				JSON.stringify({ channel: "A", trace: witness, actions: trace.actions.length, requests: report.requests, emits: report.emits }),
			);
			expect(report.findings).toEqual([]);
			expect(report.emits).toBeGreaterThanOrEqual(trace.expected.length);
		});
	}

	test("100 random Quint simulations replay with 0 findings", async () => {
		const fixtures: CompiledFixtures = JSON.parse(await readFile(path.join(FIXTURES, "random-traces.json"), "utf8"));
		const started = performance.now();
		const reports = fixtures.random.map(replayProtocol);
		const elapsed = performance.now() - started;
		const kinds = new Set(fixtures.random.flatMap((trace) => trace.actions.map((action) => action.kind)));
		console.info(
			JSON.stringify({
				channel: "A",
				traces: reports.length,
				skipped: fixtures.skipped.length,
				requests: reports.reduce((sum, report) => sum + report.requests, 0),
				emits: reports.reduce((sum, report) => sum + report.emits, 0),
				ms: Math.round(elapsed),
			}),
		);
		expect(fixtures.skipped).toEqual([]);
		expect([...kinds].sort()).toEqual([
			"abort",
			"branch_switch",
			"local_compact",
			"prompt",
			"remote_compact",
			"set_active_tools",
			"tool_call",
			"tool_result_delta",
		]);
		expect(reports.flatMap((report) => report.findings.map((finding) => ({ trace: report.name, ...finding })))).toEqual([]);
	});

	test("a step whose real result departs from the Quint result is reported with both results", async () => {
		const trace = await witnessTrace("witnessToolBatchAbortNextPrompt");
		const [first] = trace.expected;
		if (first === undefined) throw new Error("the witness trace has no expected results");
		const forged = { kind: "body", body: "forged" } as const;
		const report = replayProtocol({ ...trace, expected: [{ ...first, emit: forged }, ...trace.expected.slice(1)] });
		expect(report.findings).toEqual([
			{ kind: "conformance", step: first.step, source: first.source, expected: forged, actual: first.emit },
		]);
	});

	test("a handoff kept by a remote compaction is not delivered again after the next compaction", () => {
		const report = replayProtocol({
			name: "remote-keep-redelivery",
			handoffs: [{ pluginId: "pTodo", source: "todo/handoff" }],
			handoffBody: "handoff",
			actions: [
				{ kind: "prompt", text: "p1", deltas: [{ source: "todo", delta: b1 }] },
				{ kind: "tool_call", calls: [] },
				{ kind: "local_compact" },
				{ kind: "prompt", text: "p2", deltas: [{ source: "todo", delta: b1 }] },
				{ kind: "tool_call", calls: [] },
				{ kind: "remote_compact", keepReminders: true },
				{ kind: "prompt", text: "p3", deltas: [{ source: "todo", delta: b1 }] },
			],
			expected: [
				{ step: 3, source: "todo/handoff", emit: { kind: "body", body: "handoff" } },
				{ step: 6, source: "todo/handoff", emit: { kind: "silent" } },
				{ step: 6, source: "todo", emit: { kind: "silent" } },
			],
		});
		expect(report.findings).toEqual([]);
	});

	test("the high-risk channel B traces also hold in the protocol replay", () => {
		for (const trace of HIGH_RISK_TRACES) expect(replayProtocol(trace).findings).toEqual([]);
	});

	test("a trace channel B cannot drive is refused before omp starts", () => {
		const branching: ProtocolTrace = {
			...HIGH_RISK_TRACES[0],
			name: "branching",
			actions: [{ kind: "branch_switch", keepUnits: 0 }],
		} as ProtocolTrace;
		expect(() => compileScenario(branching, { ...CHANNEL_B_OPTIONS, id: "branching", api: "anthropic-messages" })).toThrow(
			TraceCompileError,
		);
	});
});
