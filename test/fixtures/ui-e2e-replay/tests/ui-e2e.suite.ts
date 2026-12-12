import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { type CommonVerifyContext, defineUiE2eSuite, type TuiVerifyContext, type UiE2eFixtureContext } from "../../../../src/ui-e2e.ts";
import { ENV_REPORT_EVENT, REPLAY_CUSTOM_TYPE, REPORTED_ENV } from "../index.ts";

const FIXTURE_BRANCH = "ui-e2e-fixture-branch";
const FIXTURE_MODEL = "replay";
const FIXTURE_ENV_VALUE = "set-by-fixture";
const FIXTURE_SYSTEM_NOTE = "UI-E2E-FIXTURE-SYSTEM-NOTE";
const SESSION_FILE = "replayed-session.jsonl";
const REPLAY_USER = "Earlier question kept in the replayed session";
const REPLAY_ASSISTANT = "Earlier answer kept in the replayed session";
const REPLAY_NOTE = "custom message restored from JSONL";
const RENDERED_NOTE = `Replayed note: ${REPLAY_NOTE}`;
const LIVE_PROMPT = "continue after the replay";
const LIVE_REPLY = "Live reply on top of the replayed history";
const PERSIST_PROMPT = "keep this turn on disk";
const PERSIST_REPLY = "Persisted reply";

const EnvReportSchema = z.object({
	event: z.literal(ENV_REPORT_EVENT),
	env: z.record(z.string(), z.string().nullable()),
	terminal: z.record(z.string(), z.string()),
});

async function run(command: readonly string[], context: UiE2eFixtureContext): Promise<void> {
	const child = Bun.spawn([...command], { cwd: context.cwd, env: context.env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}: ${stdout}${stderr}`);
}

function replaySession(cwd: string): string {
	const at = (second: number): string => new Date(Date.UTC(2026, 11, 12, 0, 0, second)).toISOString();
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-00000000e2e0", timestamp: at(0), cwd },
		{
			type: "message",
			id: "e2e00001",
			parentId: null,
			timestamp: at(1),
			message: { role: "user", content: [{ type: "text", text: REPLAY_USER }], timestamp: Date.parse(at(1)) },
		},
		{
			type: "message",
			id: "e2e00002",
			parentId: "e2e00001",
			timestamp: at(2),
			message: {
				role: "assistant",
				content: [{ type: "text", text: REPLAY_ASSISTANT }],
				api: "openai-completions",
				provider: "scripted",
				model: FIXTURE_MODEL,
				usage,
				stopReason: "stop",
				timestamp: Date.parse(at(2)),
			},
		},
		{
			type: "custom_message",
			id: "e2e00003",
			parentId: "e2e00002",
			timestamp: at(3),
			customType: REPLAY_CUSTOM_TYPE,
			content: REPLAY_NOTE,
			display: true,
		},
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function fixtureModelsYaml(providerBaseUrl: string): string {
	const model = {
		id: FIXTURE_MODEL,
		name: FIXTURE_MODEL,
		reasoning: false,
		input: ["text"],
		contextWindow: 200_000,
		maxTokens: 8_192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: "openai" },
	};
	const providers = { scripted: { baseUrl: providerBaseUrl, api: "openai-completions", auth: "none", authHeader: false, models: [model] } };
	return `${JSON.stringify({ providers }, null, 2)}\n`;
}

function envReport(ctx: CommonVerifyContext): z.infer<typeof EnvReportSchema> {
	const report = ctx.observations.map((record) => EnvReportSchema.safeParse(record)).find((parsed) => parsed.success)?.data;
	assert.ok(report !== undefined, `the plugin reported no environment: ${JSON.stringify(ctx.observations)}`);
	return report;
}

function assertIsolatedEnv(ctx: CommonVerifyContext): void {
	const env = envReport(ctx).env;
	for (const name of REPORTED_ENV) assert.equal(typeof env[name], "string", `${name} is unset inside omp`);
	const home = String(env.HOME);
	assert.match(home, new RegExp(`^/tmp/omomp-ui-e2e-${ctx.backend}-`), `HOME ${home} is not the run's isolated home`);
	assert.equal(env.PI_CODING_AGENT_DIR, path.join(home, ".omp", "agent"));
	assert.equal(env.OMP_DAEMON_DIR, path.join(home, ".omp", "agent", "daemon"));
	assert.equal(env.XDG_CONFIG_HOME, path.join(home, ".config"));
	assert.equal(env.XDG_DATA_HOME, path.join(home, ".local", "share"));
	assert.equal(env.XDG_STATE_HOME, path.join(home, ".local", "state"));
	assert.equal(env.XDG_CACHE_HOME, path.join(home, ".cache"));
	assert.equal(env.NODE_ENV, "test");
	assert.equal(env.BUN_ENV, "test");
	assert.equal(env.OMP_AUTH_ENCRYPT, "0");
	assert.equal(env.UI_E2E_REPLAY_FIXTURE, FIXTURE_ENV_VALUE);
}

/** Whichever terminal runs `e2e.ts`, `omp` in the TUI backend's PTY sees a plain true-color xterm-256color. */
function assertPlainTerminal(ctx: TuiVerifyContext): void {
	assert.deepEqual(envReport(ctx).terminal, { TERM: "xterm-256color", COLORTERM: "truecolor" });
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "fixture-session-replay",
			covers: [{ kind: "message-renderer", file: "index.ts", name: REPLAY_CUSTOM_TYPE }],
			model: `scripted/${FIXTURE_MODEL}`,
			session: { kind: "resume", file: SESSION_FILE },
			async fixture(context) {
				await writeFile(path.join(context.agentDir, "models.yml"), fixtureModelsYaml(context.providerBaseUrl));
				const sessionFile = path.join(context.cwd, SESSION_FILE);
				await writeFile(sessionFile, replaySession(context.cwd));
				return {
					env: { UI_E2E_REPLAY_FIXTURE: FIXTURE_ENV_VALUE },
					extraArgs: [`--append-system-prompt=${FIXTURE_SYSTEM_NOTE}`],
					async cleanup() {
						assert.ok(existsSync(context.cwd), `cleanup ran after ${context.cwd} was removed`);
						const saved = await readFile(sessionFile, "utf8");
						assert.ok(saved.includes(LIVE_PROMPT), `omp did not append the live turn to the resumed ${sessionFile}`);
					},
				};
			},
			provider: { kind: "dynamic", reply: () => ({ text: LIVE_REPLY }) },
			steps: [
				{ kind: "expect-text", text: REPLAY_USER },
				{ kind: "expect-text", text: REPLAY_ASSISTANT },
				{ kind: "expect-text", text: RENDERED_NOTE },
				{ kind: "type", text: LIVE_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: LIVE_REPLY },
			],
			activationMarkers: [REPLAY_USER, REPLAY_ASSISTANT, RENDERED_NOTE, LIVE_REPLY],
			assertCommon(ctx) {
				assertIsolatedEnv(ctx);
				const live = ctx.requests.at(-1);
				assert.ok(live !== undefined, "omp sent no request after the replay");
				assert.equal(live.model, FIXTURE_MODEL, "the request did not use the model the fixture added to models.yml");
				for (const text of [FIXTURE_SYSTEM_NOTE, REPLAY_USER, REPLAY_ASSISTANT, REPLAY_NOTE, LIVE_PROMPT]) {
					assert.ok(live.body.includes(text), `the live request lacks ${JSON.stringify(text)}`);
				}
			},
			assertTui: assertPlainTerminal,
			async assertTern({ screen }) {
				const note = (await screen.tree()).find((node) => node.text.includes(RENDERED_NOTE));
				assert.ok(note !== undefined && note.rect[2] > 0 && note.rect[3] > 0, "the replayed custom message is not visible in Tern");
			},
		},
		{
			id: "fixture-git-branch",
			covers: [],
			// Tern shows the checkout itself, outside the plugin tree: only the TUI status line draws omp's own reading.
			backends: ["tui"],
			async fixture(context) {
				await writeFile(path.join(context.cwd, "NOTES.md"), "# Fixture workspace\n");
				await run(["git", "init", "--quiet", "-b", FIXTURE_BRANCH], context);
				await run(["git", "add", "NOTES.md"], context);
				await run(
					["git", "-c", "user.name=ui-e2e", "-c", "user.email=ui-e2e@example.invalid", "commit", "--quiet", "-m", "fixture"],
					context,
				);
			},
			provider: { kind: "by-model", turns: {} },
			// omp reads the checkout only once startup has gone quiet: wait for the branch instead of asserting it at once.
			steps: [{ kind: "expect-text", text: FIXTURE_BRANCH }],
			activationMarkers: [FIXTURE_BRANCH],
			assertTui: assertPlainTerminal,
		},
		{
			id: "fixture-session-persist",
			covers: [],
			session: { kind: "persist" },
			fixture(context) {
				return {
					env: { UI_E2E_REPLAY_FIXTURE: FIXTURE_ENV_VALUE },
					async cleanup() {
						const sessions = path.join(context.agentDir, "sessions");
						const files = existsSync(sessions)
							? (await readdir(sessions, { recursive: true })).filter((file) => file.endsWith(".jsonl"))
							: [];
						const texts = await Promise.all(files.map((file) => readFile(path.join(sessions, file), "utf8")));
						assert.ok(
							texts.some((text) => text.includes(PERSIST_PROMPT)),
							`no session under ${sessions} holds the prompt (files: ${files.join(", ") || "none"})`,
						);
					},
				};
			},
			provider: { kind: "dynamic", reply: () => ({ text: PERSIST_REPLY }) },
			steps: [
				{ kind: "type", text: PERSIST_PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: PERSIST_REPLY },
			],
			activationMarkers: [PERSIST_REPLY],
			assertCommon: assertIsolatedEnv,
			assertTui: assertPlainTerminal,
		},
	],
});
