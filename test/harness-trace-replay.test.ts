import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { CompiledFixtures } from "../lib/harness/compile-traces.ts";
import { compileScenario, type ProtocolTrace, replayProtocol, TraceCompileError } from "../lib/harness/trace-compiler.ts";
import { WIRE_APIS } from "../lib/harness/wire-schema.ts";
import { CHANNEL_B_OPTIONS, CHANNEL_B_RUNS, WITNESSES, witnessTrace } from "./fixtures/cache-prefix/high-risk.ts";

const FIXTURES = path.join(import.meta.dir, "fixtures", "cache-prefix");

const b1 = { kind: "text", body: "b1" } as const;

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
});

describe("channel B: witnesses omp cannot drive are refused before omp starts", () => {
	test("every witness compiles on the wires channel B runs it on, and a remote compaction elsewhere names the Responses wire", async () => {
		const outcomes: string[] = [];
		for (const witness of WITNESSES) {
			const trace = await witnessTrace(witness);
			for (const api of WIRE_APIS) {
				const planned = CHANNEL_B_RUNS.some((run) => run.witness === witness && run.api === api);
				try {
					compileScenario(trace, { ...CHANNEL_B_OPTIONS, id: `${witness}-${api}`, api });
					outcomes.push(`${witness} ${api}: ${planned ? "runs" : "compiled but not run"}`);
				} catch (error) {
					if (!(error instanceof TraceCompileError)) throw error;
					outcomes.push(`${witness} ${api}: ${planned ? "planned but refused" : "refused"}: ${error.message}`);
				}
			}
		}
		const remoteOnly = (witness: string, api: string) =>
			`${witness} ${api}: refused: channel B drives remote_compact on openai-responses and anthropic-messages only: omp has no provider-native compaction for ${api}`;
		expect(outcomes).toEqual([
			"witnessToolBatchAbortNextPrompt anthropic-messages: runs",
			remoteOnly("witnessToolBatchAbortNextPrompt", "openai-completions"),
			"witnessToolBatchAbortNextPrompt openai-responses: runs",
			...WIRE_APIS.map((api) => `witnessMultiDeltaLocalCompactResume ${api}: runs`),
			"witnessRemoteCompactResume anthropic-messages: runs",
			remoteOnly("witnessRemoteCompactResume", "openai-completions"),
			"witnessRemoteCompactResume openai-responses: runs",
			...WIRE_APIS.map((api) => `witnessSetActiveToolsMultiTurn ${api}: runs`),
			...WIRE_APIS.map((api) => `witnessBranchSwitchResume ${api}: runs`),
		]);
	});

	test("a branch switch that keeps part of the history names no omp session entry and is refused", async () => {
		const trace = await witnessTrace("witnessBranchSwitchResume");
		const kept: ProtocolTrace = {
			...trace,
			actions: trace.actions.map((action) => (action.kind === "branch_switch" ? { ...action, keepUnits: 2 } : action)),
		};
		expect(() => compileScenario(kept, { ...CHANNEL_B_OPTIONS, id: "kept", api: "anthropic-messages" })).toThrow(
			/branch_switch back to the session start only: step \d+ keeps 2 units/,
		);
	});

	test("a trace mixing local and provider-native compaction is refused", async () => {
		const trace = await witnessTrace("witnessToolBatchAbortNextPrompt");
		const mixed: ProtocolTrace = { ...trace, actions: [...trace.actions, { kind: "local_compact" }] };
		expect(() => compileScenario(mixed, { ...CHANNEL_B_OPTIONS, id: "mixed", api: "openai-responses" })).toThrow(
			/one compaction kind per trace/,
		);
	});
});
