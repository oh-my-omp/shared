import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UiBackend, UiE2eFixtureRun, UiE2eScenario, UiE2eSession } from "../../src/ui-e2e.ts";
import type { E2eLogger, ScopedLogger } from "./logger.ts";
import {
	buildConfigJson,
	buildModelsYaml,
	defaultModelRef,
	OBSERVE_ENV,
	persistOmpLogs,
	readHostErrorLogs,
	resolveOmpBinary,
	resolveScenarioExtensions,
	startUiE2eProvider,
	type UiE2eServer,
} from "./provider.ts";

export type ScenarioRunOptions = {
	readonly repoRoot: string;
	readonly sharedRoot: string;
	readonly ompPath?: string;
	readonly reportDir: string;
	readonly logger: E2eLogger;
};

export type BackendRunResult = {
	readonly scenarioId: string;
	readonly backend: UiBackend;
	readonly status: "passed" | "failed" | "skipped";
	readonly durationMs: number;
	readonly error?: string;
	readonly artifacts: readonly string[];
};

/** One scenario run's isolated directories, provider and `omp` command line, handed to the backend that drives it. */
export type IsolatedRun = {
	readonly log: ScopedLogger;
	readonly timeoutMs: number;
	readonly root: string;
	readonly homeDir: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly provider: UiE2eServer;
	readonly omp: string;
	readonly args: readonly string[];
	readonly extensionCount: number;
	/** Variables the scenario and its fixture give `omp` (`OMOMP_LANG` defaults to `en`); no locked name among them. */
	readonly env: Readonly<Record<string, string>>;
	/** Isolation variables the backend applies after `env`. */
	readonly locked: Readonly<Record<string, string>>;
	readonly artifacts: string[];
};

/** What a backend reports once its `omp` has exited: the process id whose host log the run checks for errors. */
export type DrivenRun = { readonly pid: number | undefined };

/** Host variables no run's `omp` inherits. */
export const HOST_ENV_STRIPPED = ["PI_TEST_RUNTIME", "OMP_AUTH_BROKER_URL"] as const;

const OBSERVER_EXT = path.join(import.meta.dir, "observer-ext.ts");
const DEFAULT_TIMEOUT_MS = 30_000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION_FLAGS = ["--no-session", "--resume", "--continue", "--restore", "--fork", "--session-dir", "--session-id"] as const;
const SESSION_SHORT_FLAGS = ["-r", "-c"] as const;

export function lockedEnv(homeDir: string, agentDir: string, observeUrl: string): Readonly<Record<string, string>> {
	return {
		HOME: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		OMP_DAEMON_DIR: path.join(agentDir, "daemon"),
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
		XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
		XDG_CACHE_HOME: path.join(homeDir, ".cache"),
		NODE_ENV: "test",
		BUN_ENV: "test",
		OMP_AUTH_ENCRYPT: "0",
		[OBSERVE_ENV]: observeUrl,
	};
}

/** The host environment without `HOST_ENV_STRIPPED` and without every name `strip` holds for. */
export function hostEnv(strip: (name: string) => boolean = () => false): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || HOST_ENV_STRIPPED.some((name) => name === key) || strip(key)) continue;
		env[key] = value;
	}
	return env;
}

/** `env` from `source` once every name is a shell variable name and none is one of `locked`'s. */
export function checkedEnv(
	source: "scenario" | "fixture",
	env: Readonly<Record<string, string>> | undefined,
	locked: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
	for (const name of Object.keys(env ?? {})) {
		if (!ENV_NAME.test(name)) throw new Error(`ui-e2e: ${source} env name ${JSON.stringify(name)} is not a shell variable name`);
		if (Object.hasOwn(locked, name)) throw new Error(`ui-e2e: ${source} env cannot set ${name}: the runner locks it to the isolated run`);
	}
	return env ?? {};
}

/** `args` from `source` once none of them is a session flag; the scenario's `session` alone picks those. */
export function checkedArgs(source: "scenario" | "fixture", args: readonly string[] | undefined): readonly string[] {
	const flag = args?.find(
		(arg) => SESSION_SHORT_FLAGS.some((short) => arg === short) || SESSION_FLAGS.some((long) => arg === long || arg.startsWith(`${long}=`)),
	);
	if (flag !== undefined) throw new Error(`ui-e2e: ${source} extraArgs cannot pass ${flag}; declare the scenario's session instead`);
	return args ?? [];
}

/** The `omp` session flags for `session`, run under `root` with `cwd`; a resumed file must exist inside `root`. */
export function sessionArgs(session: UiE2eSession | undefined, root: string, cwd: string): readonly string[] {
	switch (session?.kind) {
		case undefined:
		case "ephemeral":
			return ["--no-session"];
		case "persist":
			return [];
		case "resume": {
			const file = path.resolve(cwd, session.file);
			const inside = path.relative(root, file);
			if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) {
				throw new Error(`ui-e2e: session file ${session.file} resolves to ${file}, outside the run's isolated directory ${root}`);
			}
			if (!existsSync(file)) throw new Error(`ui-e2e: session file ${file} does not exist when omp starts`);
			return [`--resume=${file}`];
		}
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `scenario` on `backend` in its own temporary directory: writes the default `models.yml`, `config.yml` and
 * `plugin-overrides.json`, runs the scenario fixture, builds the `omp` command line and hands it to `drive`. Whatever
 * `drive` does, the run then persists the provider trace and `omp` logs, runs the fixture's cleanup, stops the
 * provider and removes the directory, in that order.
 */
export async function runIsolatedScenario(
	backend: UiBackend,
	scenario: UiE2eScenario,
	options: ScenarioRunOptions,
	drive: (run: IsolatedRun) => Promise<DrivenRun>,
): Promise<BackendRunResult> {
	const started = performance.now();
	const log = options.logger.child(`${backend}/${scenario.id}`);
	const artifacts: string[] = [];
	const root = await mkdtemp(path.join("/tmp", `omomp-ui-e2e-${backend}-${scenario.id}-`));
	const homeDir = path.join(root, "home");
	const agentDir = path.join(homeDir, ".omp", "agent");
	const cwd = path.join(root, "work");
	const provider = startUiE2eProvider(scenario.provider, {
		onRequest(request, turn) {
			log.info(
				`provider req #${request.index} model=${request.model} stream=${request.stream} -> ${turn === undefined ? "unscripted" : `thinking=${turn.thinking ? "yes" : "no"} text=${turn.text ? "yes" : "no"} calls=${turn.calls?.length ?? 0}`}`,
			);
		},
		onObservation(record) {
			log.info(`observe ${JSON.stringify(record)}`);
		},
	});
	const days = [new Date()];
	let fixture: UiE2eFixtureRun | undefined;
	let failure: string | undefined;
	try {
		try {
			const locked = lockedEnv(homeDir, agentDir, provider.observeUrl);
			const scenarioEnv = { OMOMP_LANG: "en", ...checkedEnv("scenario", scenario.env, locked) };
			const scenarioArgs = checkedArgs("scenario", scenario.extraArgs);
			await mkdir(agentDir, { recursive: true });
			await mkdir(cwd, { recursive: true });
			await writeFile(path.join(agentDir, "models.yml"), buildModelsYaml(provider.baseUrl, scenario.models ?? []));
			await writeFile(path.join(agentDir, "config.yml"), buildConfigJson(scenario));
			if (scenario.pluginSettings !== undefined) {
				await mkdir(path.join(cwd, ".omp"), { recursive: true });
				await writeFile(
					path.join(cwd, ".omp", "plugin-overrides.json"),
					`${JSON.stringify({ settings: scenario.pluginSettings }, null, 2)}\n`,
				);
			}
			if (scenario.fixture !== undefined) {
				fixture = await scenario.fixture({
					backend,
					cwd,
					homeDir,
					agentDir,
					providerBaseUrl: provider.baseUrl,
					observeUrl: provider.observeUrl,
					env: { ...hostEnv(), ...scenarioEnv, ...locked },
				});
				log.info(
					`fixture ready: env=[${Object.keys(fixture?.env ?? {}).join(",")}] extraArgs=${JSON.stringify(fixture?.extraArgs ?? [])} cleanup=${fixture?.cleanup === undefined ? "no" : "yes"}`,
				);
			}
			const env = { ...scenarioEnv, ...checkedEnv("fixture", fixture?.env, locked) };
			const fixtureArgs = checkedArgs("fixture", fixture?.extraArgs);
			const session = sessionArgs(scenario.session, root, cwd);
			const omp = resolveOmpBinary(options.repoRoot, options.sharedRoot, options.ompPath);
			const extensions = await resolveScenarioExtensions(options.repoRoot, scenario);
			const args = [
				"--no-extensions",
				...extensions.flatMap((ext) => ["-e", ext]),
				"-e",
				OBSERVER_EXT,
				...session,
				"--no-title",
				"--offline",
				"--model",
				defaultModelRef(scenario),
				...scenarioArgs,
				...fixtureArgs,
			];
			log.info(`session ${scenario.session?.kind ?? "ephemeral"}: ${session.join(" ") || "saved under the isolated agent directory"}`);
			const { pid } = await drive({
				log,
				timeoutMs: scenario.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				root,
				homeDir,
				agentDir,
				cwd,
				provider,
				omp,
				args,
				extensionCount: extensions.length,
				env,
				locked,
				artifacts,
			});
			days.push(new Date());
			if (pid !== undefined) {
				const logErrors = await readHostErrorLogs(homeDir, pid, days);
				if (logErrors.length > 0) failure = `${backend} host error logs:\n${logErrors.join("\n")}`;
			}
		} catch (error) {
			failure = errorText(error);
		}
		try {
			await mkdir(options.reportDir, { recursive: true });
			const tracePath = path.join(options.reportDir, `${scenario.id}.${backend}.provider.json`);
			await writeFile(tracePath, `${JSON.stringify({ requests: provider.requests, observations: provider.observations }, null, 2)}\n`);
			artifacts.push(tracePath);
			const ompLog = await persistOmpLogs(homeDir, path.join(options.reportDir, `${scenario.id}.${backend}.omp.log`));
			if (ompLog !== undefined) artifacts.push(ompLog);
		} catch (error) {
			log.warn(`could not persist the provider trace and omp logs: ${errorText(error)}`);
		}
	} finally {
		const cleanup = fixture?.cleanup;
		if (cleanup !== undefined) {
			try {
				await cleanup();
				log.info("fixture cleanup done");
			} catch (error) {
				const message = `fixture cleanup failed: ${errorText(error)}`;
				log.error(message);
				failure = failure === undefined ? message : `${failure}\n${message}`;
			}
		}
		await provider.stop();
		await rm(root, { recursive: true, force: true });
	}
	const durationMs = Math.round(performance.now() - started);
	if (failure !== undefined) {
		log.error(`FAILED (${durationMs}ms): ${failure}`);
		return { scenarioId: scenario.id, backend, status: "failed", durationMs, error: failure, artifacts };
	}
	log.info(`PASSED (${durationMs}ms)`);
	return { scenarioId: scenario.id, backend, status: "passed", durationMs, artifacts };
}
