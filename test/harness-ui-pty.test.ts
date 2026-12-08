import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { extractToolManifest, reconcileManifestWithWire } from "../lib/harness/manifest.ts";
import { runOmpScenario, type ScenarioReport } from "../lib/harness/omp-runner.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { startTernSuite, type TernExit, type TernSuite } from "../lib/harness/tern-driver.ts";
import { createTriggerKit } from "../lib/harness/trigger-gen.ts";
import { trailingToolResults } from "../lib/harness/wire-codecs.ts";
import type { WireRequestSnapshot } from "../lib/harness/wire-schema.ts";

const OMOMP = path.resolve(import.meta.dir, "..", "..");
const TERMINAL_ENTRY = path.join(OMOMP, "omp-actual-terminal", "src", "index.ts");
const ASK_ENTRY = path.join(OMOMP, "omp-ask-more", "index.ts");
const REAL_OMP_TIMEOUT_MS = 90_000;
const ECHO_LINE = "harness-pty-line";
const QUESTION = "Which wire should the harness pilot use?";
const ANSWERED = "harness received the answer";
const AFK_OBJECTIVE = "ship the afk harness";
const AFK_ENDED = "AFK goal ended: completed.";

let provider: HarnessProvider | undefined;
let suite: TernSuite | undefined;
let serveExit: TernExit | undefined;

function live(): { readonly provider: HarnessProvider; readonly suite: TernSuite } {
	if (provider === undefined || suite === undefined) throw new Error("harness ui setup did not finish");
	return { provider, suite };
}

function reported(report: ScenarioReport): string {
	return JSON.stringify({ id: report.id, durationMs: report.durationMs, requests: report.snapshots.length, hits: report.ruleHits });
}

function resultText(report: ScenarioReport, tool: string): string {
	return report.toolResults
		.filter((result) => result.toolName === tool)
		.map((result) => JSON.stringify(result.result))
		.join("\n");
}

beforeAll(async () => {
	provider = startHarnessProvider();
	suite = await startTernSuite();
});

afterAll(async () => {
	if (suite !== undefined && serveExit === undefined) await suite.quit();
	await provider?.stop();
});

describe("omp-actual-terminal real PTY over omp --mode rpc", () => {
	test(
		"start, input, read and close a real terminal with an append-only prefix and a clean host",
		async () => {
			const { provider } = live();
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
			const report = await runOmpScenario(provider, {
				id: "actual-terminal-pty",
				api: "anthropic-messages",
				extensions: [TERMINAL_ENTRY],
				driverSteps: [kit.prompt("drive a terminal")],
				rules: [
					{
						when: { kind: "turnIndex", equals: 0 },
						action: kit.tool("bash", { command: "cat", pty: true, title: "harness echo", yield_time_ms: 300 }),
					},
					{
						when: { kind: "lastToolResult", tool: "bash" },
						action: (snapshot) => kit.tool("write_stdin", { job_id: captureJobId(snapshot), chars: `${ECHO_LINE}\r`, yield_time_ms: 300 }),
					},
					{
						when: { kind: "lastToolResult", tool: "write_stdin" },
						action: () => ({ kind: "emit_tool_calls", calls: [{ name: "read", args: { path: `term://${jobId}/screen` } }] }),
					},
					{ when: { kind: "lastToolResult", tool: "read" }, action: () => kit.tool("kill_session", { job_id: jobId }) },
					{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "terminal closed" } },
				],
			});
			console.info(reported(report));
			expect(report.hostDiagnostics).toEqual([]);
			expect(report.prefixViolations).toEqual([]);
			expect(report.exitCode).toBe(0);
			expect(reconcileManifestWithWire(manifest, report.snapshots[0]?.snapshot.tools ?? [])).toEqual([]);
			expect(report.toolResults.map((result) => [result.toolName, result.isError])).toEqual([
				["bash", false],
				["write_stdin", false],
				["read", false],
				["kill_session", false],
			]);
			expect(resultText(report, "write_stdin")).toContain(ECHO_LINE);
			expect(resultText(report, "read")).toContain(ECHO_LINE);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});

describe("omp-ask-more native form in headless Tern", () => {
	test(
		"the ask form renders on the omp surface, a click and Enter answer it, and the answer reaches the wire",
		async () => {
			const { provider, suite } = live();
			const manifest = await extractToolManifest([ASK_ENTRY]);
			const kit = createTriggerKit(manifest);
			const report = await runOmpScenario(
				provider,
				{
					id: "ask-native-form",
					uiMode: "headless-tern",
					api: "anthropic-messages",
					extensions: [ASK_ENTRY],
					pluginSettings: { "omp-ask-ng": { "readability.judge": false } },
					ternSteps: [
						{ kind: "surface", text: "omp" },
						{ kind: "type", text: "please ask me" },
						{ kind: "key", combo: "Enter" },
						{ kind: "surface", text: QUESTION },
						{ kind: "tree", selector: "[data-role='omp.ask.option']" },
						{ kind: "click", selector: "[data-role='omp.ask.option']" },
						{ kind: "key", combo: "Enter" },
						{ kind: "surface", text: ANSWERED },
						{ kind: "shot", name: "ask-answered" },
					],
					rules: [
						{
							when: { kind: "turnIndex", equals: 0 },
							action: kit.tool("ask", {
								questions: [
									{
										id: "pilot",
										question: QUESTION,
										options: [
											{ label: "Anthropic messages", tradeoff: "native cache_control" },
											{ label: "OpenAI completions", tradeoff: "chat wire" },
										],
										brief: { where: "shared/lib/harness", what: "pick a wire", how: "the pilot runs on it" },
									},
								],
							}),
						},
						{ when: { kind: "lastToolResult", tool: "ask" }, action: { kind: "emit_text", text: ANSWERED } },
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				},
				{ tern: suite },
			);
			console.info(reported(report));
			expect(report.hostDiagnostics).toEqual([]);
			expect(report.prefixViolations).toEqual([]);
			expect(report.exitCode).toBe(0);
			const options = report.ternReplies.find((entry) => entry.command === "tree [data-role='omp.ask.option']")?.reply;
			expect(options).toMatchObject({
				ok: true,
				count: 3,
				nodes: [
					{ text: "Anthropic messages Tradeoff: native cache_control", role: "option" },
					{ text: "OpenAI completions Tradeoff: chat wire", role: "option" },
					{ text: "Other…", role: "option" },
				],
			});
			expect(report.ternReplies.every((entry) => entry.reply.ok === true)).toBe(true);
			expect(report.toolResults).toEqual([
				{ toolCallId: "toolu_harness_0_0", toolName: "ask", isError: false, result: "User answers:\npilot: Anthropic messages" },
			]);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"/afk in the real TUI: the report of a goal completed mid-run is persisted once at a fixed position",
		async () => {
			const { provider, suite } = live();
			const report = await runOmpScenario(
				provider,
				{
					id: "afk-report",
					uiMode: "headless-tern",
					api: "anthropic-messages",
					extensions: [ASK_ENTRY],
					session: "persisted",
					ternSteps: [
						{ kind: "surface", text: "omp" },
						{ kind: "type", text: `/afk ${AFK_OBJECTIVE}` },
						{ kind: "key", combo: "Enter" },
						{ kind: "surface", text: "goal finished" },
						{ kind: "type", text: "what happened" },
						{ kind: "key", combo: "Enter" },
						{ kind: "surface", text: "afk recap" },
					],
					rules: [
						{ when: { kind: "lastToolResult", tool: "goal" }, action: { kind: "emit_text", text: "goal finished" } },
						{
							when: { kind: "containsText", text: "what happened", scope: "last-message" },
							prefixPolicy: "reset-expected",
							action: { kind: "emit_text", text: "afk recap" },
						},
						{
							when: { kind: "containsText", text: AFK_OBJECTIVE, scope: "last-message" },
							times: 1,
							action: { kind: "emit_tool_calls", calls: [{ id: "call-goal", name: "goal", args: { op: "complete" } }] },
						},
						{ when: { kind: "fallback" }, action: { kind: "emit_text", text: "ok" } },
					],
				},
				{ tern: suite },
			);
			console.info(reported(report));
			expect(report.hostDiagnostics).toEqual([]);
			expect(report.prefixViolations).toEqual([]);
			expect(report.exitCode).toBe(0);
			expect(report.ternReplies.every((entry) => entry.reply.ok === true)).toBe(true);
			const afterGoal = report.snapshots.findIndex((entry) =>
				entry.snapshot.messages.some((message) => message.rawJson.includes("call-goal")),
			);
			expect(afterGoal).toBeGreaterThan(0);
			for (const entry of report.snapshots.slice(afterGoal)) {
				const carriers = entry.snapshot.messages.filter((message) => message.contentWithoutCacheControlJson.includes(AFK_ENDED));
				expect(carriers.length).toBe(1);
			}
			const positions = report.snapshots
				.slice(afterGoal)
				.map((entry) => entry.snapshot.messages.findIndex((message) => message.contentWithoutCacheControlJson.includes(AFK_ENDED)));
			expect(new Set(positions).size).toBe(1);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test("the suite-level tern serve quits with code 0 and leaves nothing under its run directory", async () => {
		const { suite } = live();
		serveExit = await suite.quit();
		expect(serveExit).toEqual({ code: 0, forced: false });
		expect(existsSync(suite.dir)).toBe(false);
	});
});
