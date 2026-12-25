import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { extractToolManifest, reconcileManifestWithWire } from "../lib/harness/manifest.ts";
import { runOmpScenario, type ScenarioReport } from "../lib/harness/omp-runner.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { createTriggerKit } from "../lib/harness/trigger-gen.ts";
import { trailingToolResults } from "../lib/harness/wire-codecs.ts";
import type { WireRequestSnapshot } from "../lib/harness/wire-schema.ts";

const TERMINAL_ENTRY = path.resolve(import.meta.dir, "..", "..", "omp-actual-terminal", "src", "index.ts");
const REAL_OMP_TIMEOUT_MS = 90_000;
const ECHO_LINE = "harness-pty-line";

let provider: HarnessProvider | undefined;

function live(): HarnessProvider {
	if (provider === undefined) throw new Error("harness provider did not start");
	return provider;
}

function resultText(report: ScenarioReport, tool: string): string {
	return report.toolResults
		.filter((result) => result.toolName === tool)
		.map((result) => JSON.stringify(result.result))
		.join("\n");
}

beforeAll(() => {
	provider = startHarnessProvider();
});

afterAll(async () => {
	await provider?.stop();
});

describe("omp-actual-terminal real PTY over omp --mode rpc", () => {
	test(
		"start, input, read and close a real terminal with an append-only prefix and a clean host",
		async () => {
			const manifest = await extractToolManifest([TERMINAL_ENTRY]);
			const kit = createTriggerKit(manifest);
			let jobId = "";
			const captureJobId = (snapshot: WireRequestSnapshot): string => {
				const text = trailingToolResults(snapshot).find((result) => result.toolName === "bash")?.text ?? "";
				const match = /^job_id:\s*(\S+)/m.exec(text);
				if (match?.[1] === undefined) throw new Error(`bash tool result lacked job_id:\n${text}`);
				jobId = match[1];
				return jobId;
			};
			const report = await runOmpScenario(live(), {
				id: "actual-terminal-pty",
				api: "anthropic-messages",
				extensions: [TERMINAL_ENTRY],
				driverSteps: [kit.prompt("drive a terminal")],
				rules: [
					{
						when: { kind: "turnIndex", equals: 0 },
						action: {
							kind: "emit_tool_calls",
							calls: [{ name: "bash", args: { command: "cat", pty: true, title: "harness echo", yield_time_ms: 300 } }],
						},
					},
					{
						when: { kind: "lastToolResult", tool: "bash" },
						action: (snapshot) => kit.tool("terminal_steps", { job_id: captureJobId(snapshot), steps: `line ${ECHO_LINE}\nidle 300ms` }),
					},
					{
						when: { kind: "lastToolResult", tool: "terminal_steps" },
						action: () => ({ kind: "emit_tool_calls", calls: [{ name: "read", args: { path: `term://${jobId}/screen` } }] }),
					},
					{ when: { kind: "lastToolResult", tool: "read" }, action: () => kit.tool("kill_session", { job_id: jobId }) },
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "terminal closed" } },
				],
			});
			console.info(
				JSON.stringify({ id: report.id, durationMs: report.durationMs, requests: report.snapshots.length, hits: report.ruleHits }),
			);
			expect(report.hostDiagnostics).toEqual([]);
			expect(report.prefixViolations).toEqual([]);
			expect(report.exitCode).toBe(0);
			expect(reconcileManifestWithWire(manifest, report.snapshots[0]?.snapshot.tools ?? [])).toEqual([]);
			expect(report.toolResults.map((result) => [result.toolName, result.isError])).toEqual([
				["bash", false],
				["terminal_steps", false],
				["read", false],
				["kill_session", false],
			]);
			expect(resultText(report, "terminal_steps")).toContain(ECHO_LINE);
			expect(resultText(report, "read")).toContain(ECHO_LINE);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});
