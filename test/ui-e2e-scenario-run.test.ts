import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createE2eLogger } from "../lib/ui-e2e/logger.ts";
import { type IsolatedRun, runIsolatedScenario, type ScenarioRunOptions } from "../lib/ui-e2e/scenario-run.ts";
import type { UiE2eScenario } from "../src/ui-e2e.ts";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function options(): Promise<ScenarioRunOptions> {
	const dir = await mkdtemp("/tmp/omomp-ui-e2e-run-test-");
	dirs.push(dir);
	return {
		repoRoot: dir,
		sharedRoot: dir,
		ompPath: "/usr/bin/true",
		reportDir: path.join(dir, "report"),
		logger: createE2eLogger(path.join(dir, "logs"), { quiet: true }),
	};
}

function scenario(overrides: Partial<UiE2eScenario>): UiE2eScenario {
	return {
		id: "lifecycle",
		covers: [],
		extensions: [],
		provider: { kind: "by-model", turns: {} },
		steps: [],
		activationMarkers: ["ready"],
		...overrides,
	};
}

type Probe = { readonly event: string; readonly rootExists: boolean };

describe("runIsolatedScenario", () => {
	test("runs the fixture after the default files and cleans up after the backend, before the run directory goes", async () => {
		const events: Probe[] = [];
		let seen: IsolatedRun | undefined;
		let root = "";
		const result = await runIsolatedScenario(
			"tui",
			scenario({
				pluginSettings: { demo: { enabled: true } },
				env: { SCENARIO_VALUE: "scenario" },
				extraArgs: ["--scenario-flag"],
				async fixture(context) {
					root = path.dirname(context.cwd);
					expect(context.backend).toBe("tui");
					expect(path.dirname(context.homeDir)).toBe(root);
					expect(context.agentDir).toBe(path.join(context.homeDir, ".omp", "agent"));
					expect(await readFile(path.join(context.agentDir, "models.yml"), "utf8")).toContain(context.providerBaseUrl);
					expect(existsSync(path.join(context.agentDir, "config.yml"))).toBe(true);
					expect(existsSync(path.join(context.cwd, ".omp", "plugin-overrides.json"))).toBe(true);
					expect(context.env.HOME).toBe(context.homeDir);
					expect(context.env.XDG_CONFIG_HOME).toBe(path.join(context.homeDir, ".config"));
					expect(context.env.SCENARIO_VALUE).toBe("scenario");
					events.push({ event: "fixture", rootExists: existsSync(root) });
					return {
						env: { FIXTURE_VALUE: "fixture" },
						extraArgs: ["--fixture-flag"],
						cleanup: () => {
							events.push({ event: "cleanup", rootExists: existsSync(root) });
						},
					};
				},
			}),
			await options(),
			async (run) => {
				seen = run;
				events.push({ event: "drive", rootExists: existsSync(root) });
				return { pid: undefined };
			},
		);
		expect(result.status).toBe("passed");
		expect(events).toEqual([
			{ event: "fixture", rootExists: true },
			{ event: "drive", rootExists: true },
			{ event: "cleanup", rootExists: true },
		]);
		expect(existsSync(root)).toBe(false);
		expect(seen?.args).toContain("--no-session");
		expect(seen?.args.slice(-2)).toEqual(["--scenario-flag", "--fixture-flag"]);
		expect(seen?.env).toEqual({ OMOMP_LANG: "en", SCENARIO_VALUE: "scenario", FIXTURE_VALUE: "fixture" });
	});

	test("runs the cleanup when the backend fails, and fails the run when the cleanup throws", async () => {
		const cleaned: boolean[] = [];
		let root = "";
		const failed = await runIsolatedScenario(
			"tern",
			scenario({
				fixture: (context) => {
					root = path.dirname(context.cwd);
					return { cleanup: () => void cleaned.push(existsSync(root)) };
				},
			}),
			await options(),
			async () => {
				throw new Error("tern timeout (30000ms) waiting for text");
			},
		);
		expect(failed.status).toBe("failed");
		expect(failed.error).toBe("tern timeout (30000ms) waiting for text");
		expect(cleaned).toEqual([true]);
		expect(existsSync(root)).toBe(false);

		const cleanupFailed = await runIsolatedScenario(
			"tui",
			scenario({
				fixture: () => ({
					cleanup: () => {
						throw new Error("workspace left dirty");
					},
				}),
			}),
			await options(),
			async () => ({ pid: undefined }),
		);
		expect(cleanupFailed.status).toBe("failed");
		expect(cleanupFailed.error).toBe("fixture cleanup failed: workspace left dirty");
	});

	test("refuses scenario and fixture env naming a locked isolation variable", async () => {
		let driven = false;
		const drive = async (): Promise<{ readonly pid: undefined }> => {
			driven = true;
			return { pid: undefined };
		};
		const fromScenario = await runIsolatedScenario("tui", scenario({ env: { OMP_AUTH_ENCRYPT: "1" } }), await options(), drive);
		expect(fromScenario.error).toBe("ui-e2e: scenario env cannot set OMP_AUTH_ENCRYPT: the runner locks it to the isolated run");

		let cleaned = false;
		const fromFixture = await runIsolatedScenario(
			"tern",
			scenario({
				fixture: () => ({
					env: { XDG_CONFIG_HOME: "/Users/someone/.config" },
					cleanup: () => {
						cleaned = true;
					},
				}),
			}),
			await options(),
			drive,
		);
		expect(fromFixture.error).toBe("ui-e2e: fixture env cannot set XDG_CONFIG_HOME: the runner locks it to the isolated run");
		expect(cleaned).toBe(true);
		expect(driven).toBe(false);
	});

	test("isolates XDG directories and the home from a host that sets them", async () => {
		const hostCache = process.env.XDG_CACHE_HOME;
		process.env.XDG_CACHE_HOME = "/Users/someone/.cache";
		let fixtureCache: string | undefined;
		let seen: IsolatedRun | undefined;
		try {
			const result = await runIsolatedScenario(
				"tern",
				scenario({
					fixture: (context) => {
						fixtureCache = context.env.XDG_CACHE_HOME;
					},
				}),
				await options(),
				async (run) => {
					seen = run;
					return { pid: undefined };
				},
			);
			expect(result.status).toBe("passed");
		} finally {
			if (hostCache === undefined) delete process.env.XDG_CACHE_HOME;
			else process.env.XDG_CACHE_HOME = hostCache;
		}
		const homeDir = seen?.homeDir ?? "";
		expect(fixtureCache).toBe(path.join(homeDir, ".cache"));
		expect(seen?.locked).toEqual({
			HOME: homeDir,
			PI_CODING_AGENT_DIR: path.join(homeDir, ".omp", "agent"),
			OMP_DAEMON_DIR: path.join(homeDir, ".omp", "agent", "daemon"),
			XDG_CONFIG_HOME: path.join(homeDir, ".config"),
			XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
			XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
			XDG_CACHE_HOME: path.join(homeDir, ".cache"),
			NODE_ENV: "test",
			BUN_ENV: "test",
			OMP_AUTH_ENCRYPT: "0",
			OMOMP_UI_E2E_OBSERVE_URL: seen?.provider.observeUrl ?? "",
		});
		expect(homeDir.startsWith("/tmp/omomp-ui-e2e-tern-lifecycle-")).toBe(true);
	});

	test("passes the session flags the scenario declares and refuses session flags elsewhere", async () => {
		const launch = async (overrides: Partial<UiE2eScenario>): Promise<{ readonly args?: readonly string[]; readonly error?: string }> => {
			let args: readonly string[] | undefined;
			const result = await runIsolatedScenario("tui", scenario(overrides), await options(), async (run) => {
				args = run.args;
				return { pid: undefined };
			});
			return { args, error: result.error };
		};
		const sessionFlags = (args: readonly string[] | undefined): readonly string[] =>
			(args ?? []).filter((arg) => arg === "--no-session" || arg.startsWith("--resume"));

		expect(sessionFlags((await launch({})).args)).toEqual(["--no-session"]);
		const persisted = await launch({ session: { kind: "persist" } });
		expect(persisted.error).toBeUndefined();
		expect(sessionFlags(persisted.args)).toEqual([]);

		let sessionFile = "";
		const resumed = await launch({
			session: { kind: "resume", file: "replay.jsonl" },
			fixture: async (context) => {
				sessionFile = path.join(context.cwd, "replay.jsonl");
				await writeFile(sessionFile, "{}\n");
			},
		});
		expect(sessionFlags(resumed.args)).toEqual([`--resume=${sessionFile}`]);

		expect((await launch({ session: { kind: "resume", file: "missing.jsonl" } })).error).toMatch(
			/^ui-e2e: session file \/tmp\/omomp-ui-e2e-tui-lifecycle-\w+\/work\/missing\.jsonl does not exist when omp starts$/,
		);
		expect((await launch({ session: { kind: "resume", file: "/Users/someone/.omp/agent/sessions/real.jsonl" } })).error).toMatch(
			/outside the run's isolated directory/,
		);
		expect((await launch({ extraArgs: ["--no-session"] })).error).toBe(
			"ui-e2e: scenario extraArgs cannot pass --no-session; declare the scenario's session instead",
		);
		expect((await launch({ fixture: () => ({ extraArgs: ["--resume=/tmp/x.jsonl"] }) })).error).toBe(
			"ui-e2e: fixture extraArgs cannot pass --resume=/tmp/x.jsonl; declare the scenario's session instead",
		);
	});
});
