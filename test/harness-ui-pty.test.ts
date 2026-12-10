import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { extractToolManifest } from "../lib/harness/manifest.ts";
import { runOmpScenario, type ScenarioReport } from "../lib/harness/omp-runner.ts";
import { type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import { startTernSuite, type TernExit, type TernSuite } from "../lib/harness/tern-driver.ts";
import { createTriggerKit } from "../lib/harness/trigger-gen.ts";

const OMOMP = path.resolve(import.meta.dir, "..", "..");
const ASK_ENTRY = path.join(OMOMP, "omp-ask-more", "index.ts");
const REAL_OMP_TIMEOUT_MS = 90_000;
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

beforeAll(async () => {
	provider = startHarnessProvider();
	suite = await startTernSuite();
});

afterAll(async () => {
	if (suite !== undefined && serveExit === undefined) await suite.quit();
	await provider?.stop();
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
