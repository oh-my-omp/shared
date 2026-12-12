import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UiE2eScenario, UiE2eStep } from "../../src/ui-e2e.ts";
import type { E2eLogger } from "./logger.ts";
import {
	buildConfigJson,
	buildModelsYaml,
	defaultModelRef,
	isSessionStart,
	OBSERVE_ENV,
	persistOmpLogs,
	readHostErrorLogs,
	resolveOmpBinary,
	resolveScenarioExtensions,
	startUiE2eProvider,
} from "./provider.ts";
import { createVtScreen } from "./vt-screen.ts";

export type TuiRunOptions = {
	readonly repoRoot: string;
	readonly sharedRoot: string;
	readonly ompPath?: string;
	readonly reportDir: string;
	readonly logger: E2eLogger;
};

export type BackendRunResult = {
	readonly scenarioId: string;
	readonly backend: "tui" | "tern";
	readonly status: "passed" | "failed" | "skipped";
	readonly durationMs: number;
	readonly error?: string;
	readonly artifacts: readonly string[];
};

const OBSERVER_EXT = path.join(import.meta.dir, "observer-ext.ts");
const DEFAULT_COLS = 140;
const DEFAULT_ROWS = 45;
const DEFAULT_TIMEOUT_MS = 30_000;
const TYPE_ECHO_TIMEOUT_MS = 1_500;
const EXIT_GRACE_MS = 5_000;
const STRIPPED_ENV = ["PI_TEST_RUNTIME", "TERN_SOCKET", "TERN_CONTROL", "TERN_PANE_SOCKET", "OMP_AUTH_BROKER_URL"] as const;

function encodeKeyCombo(combo: string): string {
	switch (combo) {
		case "Enter":
			return "\r";
		case "Escape":
			return "\u001b";
		case "Tab":
			return "\t";
		case "Space":
			return " ";
		case "Backspace":
			return "\u007f";
		case "ArrowUp":
			return "\u001b[A";
		case "ArrowDown":
			return "\u001b[B";
		case "ArrowRight":
			return "\u001b[C";
		case "ArrowLeft":
			return "\u001b[D";
		default: {
			const ctrl = /^Ctrl\+([A-Za-z])$/.exec(combo);
			if (ctrl?.[1] !== undefined) {
				const code = ctrl[1].toUpperCase().charCodeAt(0) - 64;
				return String.fromCharCode(code);
			}
			throw new Error(`tui-runner: unsupported key combo '${combo}'`);
		}
	}
}

function buildEnv(
	homeDir: string,
	agentDir: string,
	observeUrl: string,
	extra: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	for (const key of STRIPPED_ENV) delete env[key];
	env.TERM = "xterm-256color";
	env.COLORTERM = "truecolor";
	env.OMOMP_LANG = "en";
	if (extra !== undefined) {
		for (const [key, value] of Object.entries(extra)) env[key] = value;
	}
	env.HOME = homeDir;
	env.PI_CODING_AGENT_DIR = agentDir;
	env.OMP_DAEMON_DIR = path.join(agentDir, "daemon");
	env.NODE_ENV = "test";
	env.BUN_ENV = "test";
	env.OMP_AUTH_ENCRYPT = "0";
	env[OBSERVE_ENV] = observeUrl;
	return env;
}

function describeStep(step: UiE2eStep): string {
	switch (step.kind) {
		case "expect-text":
			return `expect-text ${JSON.stringify(step.text)}`;
		case "type":
			return `type ${JSON.stringify(step.text)}`;
		case "key":
			return `key ${step.combo}`;
		case "wait":
			return `wait ${step.ms}ms`;
		case "resize":
			return `resize ${step.cols}x${step.rows}`;
		default:
			return `${step.kind} (tern-only, skipped on tui)`;
	}
}

export async function runTuiScenario(scenario: UiE2eScenario, options: TuiRunOptions): Promise<BackendRunResult> {
	const started = performance.now();
	const log = options.logger.child(`tui/${scenario.id}`);
	const timeoutMs = scenario.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const cols = scenario.cols ?? DEFAULT_COLS;
	const rows = scenario.rows ?? DEFAULT_ROWS;
	const appearance = scenario.appearance ?? "dark";
	const artifacts: string[] = [];
	const root = await mkdtemp(path.join("/tmp", `omomp-ui-e2e-tui-${scenario.id}-`));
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
	let proc: Bun.Subprocess | undefined;
	let writeQueue = Promise.resolve();
	const waiters = new Set<() => void>();
	const notify = (): void => {
		for (const waiter of [...waiters]) waiter();
	};
	let exitedError: Error | undefined;
	let lastStallNotice = "";
	const vt = createVtScreen({
		cols,
		rows,
		appearance,
		onResponse: (reply) => {
			proc?.terminal?.write(reply);
		},
	});

	const waitUntil = (holds: () => boolean, limitMs: number, description: string): Promise<void> => {
		if (holds()) return Promise.resolve();
		if (exitedError !== undefined) return Promise.reject(exitedError);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = (): void => {
			if (holds()) {
				clearTimeout(timer);
				waiters.delete(check);
				resolve();
				return;
			}
			if (exitedError !== undefined) {
				clearTimeout(timer);
				waiters.delete(check);
				reject(exitedError);
			}
		};
		const timer = setTimeout(() => {
			waiters.delete(check);
			reject(new Error(`tui timeout (${limitMs}ms) waiting for ${description}\n${vt.snapshot().dumpAnnotated()}`));
		}, limitMs);
		waiters.add(check);
		return promise;
	};

	const saveArtifacts = async (snap = vt.snapshot(), html = vt.renderHtml(`${scenario.id} (TUI ${appearance})`)): Promise<void> => {
		await mkdir(options.reportDir, { recursive: true });
		const htmlPath = path.join(options.reportDir, `${scenario.id}.tui.html`);
		const txtPath = path.join(options.reportDir, `${scenario.id}.tui.annotated.txt`);
		const rawPath = path.join(options.reportDir, `${scenario.id}.tui.raw.ansi`);
		const tracePath = path.join(options.reportDir, `${scenario.id}.tui.provider.json`);
		await writeFile(htmlPath, html);
		await writeFile(txtPath, `${snap.dumpAnnotated()}\n`);
		await writeFile(rawPath, snap.rawAnsi);
		await writeFile(tracePath, `${JSON.stringify({ requests: provider.requests, observations: provider.observations }, null, 2)}\n`);
		artifacts.push(htmlPath, txtPath, rawPath, tracePath);
		const ompLog = await persistOmpLogs(homeDir, path.join(options.reportDir, `${scenario.id}.tui.omp.log`));
		if (ompLog !== undefined) artifacts.push(ompLog);
	};

	try {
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
		const omp = resolveOmpBinary(options.repoRoot, options.sharedRoot, options.ompPath);
		const extensions = await resolveScenarioExtensions(options.repoRoot, scenario);
		const args = [
			"--no-extensions",
			...extensions.flatMap((ext) => ["-e", ext]),
			"-e",
			OBSERVER_EXT,
			"--no-session",
			"--no-title",
			"--offline",
			"--model",
			defaultModelRef(scenario),
			...(scenario.extraArgs ?? []),
		];
		log.info(`spawning omp=${omp} size=${cols}x${rows} appearance=${appearance} extensions=${extensions.length}`);

		proc = Bun.spawn([omp, ...args], {
			cwd,
			env: buildEnv(homeDir, agentDir, provider.observeUrl, scenario.env),
			terminal: {
				cols,
				rows,
				data(_terminal, data) {
					const copy = new Uint8Array(data);
					writeQueue = writeQueue
						.then(() => vt.write(copy))
						.then(() => {
							const text = Bun.stripANSI(new TextDecoder().decode(copy));
							if (text.includes("Still starting after") && text.trim() !== lastStallNotice) {
								lastStallNotice = text.trim();
								log.warn(`omp startup stall: ${lastStallNotice}`);
							}
							notify();
						});
				},
			},
		});
		const terminal = proc.terminal;
		if (terminal === undefined) throw new Error("tui-runner: Bun.spawn did not attach a PTY");
		void proc.exited.then((code) => {
			exitedError = new Error(`omp exited early with code ${code}\n${vt.snapshot().dumpAnnotated()}`);
			notify();
		});

		const ready = await provider.waitForObservation(isSessionStart, timeoutMs);
		if (!ready) throw new Error(`tui-runner: omp did not emit session_start within ${timeoutMs}ms\n${vt.snapshot().dumpAnnotated()}`);
		await writeQueue;
		log.info("session ready");

		const runStep = async (step: UiE2eStep, index: number): Promise<void> => {
			log.info(`step ${index + 1}/${scenario.steps.length}: ${describeStep(step)}`);
			switch (step.kind) {
				case "expect-text":
					await waitUntil(
						() => vt.snapshot().findText(step.text).length > 0,
						step.timeoutMs ?? timeoutMs,
						`text ${JSON.stringify(step.text)}`,
					);
					return;
				case "type": {
					const probe = step.text.trim();
					const before = probe === "" ? 0 : vt.snapshot().findText(probe).length;
					terminal.write(step.text);
					if (probe !== "") {
						await waitUntil(
							() => vt.snapshot().findText(probe).length > before,
							TYPE_ECHO_TIMEOUT_MS,
							`echo ${JSON.stringify(probe)}`,
						).catch(() => undefined);
					}
					await writeQueue;
					return;
				}
				case "key":
					terminal.write(encodeKeyCombo(step.combo));
					await Bun.sleep(40);
					await writeQueue;
					return;
				case "wait":
					await Bun.sleep(step.ms);
					await writeQueue;
					return;
				case "resize":
					terminal.resize(step.cols, step.rows);
					vt.resize(step.cols, step.rows);
					await Bun.sleep(80);
					await writeQueue;
					return;
				case "tern-click":
				case "tern-appearance":
				case "tern-css":
				case "tern-shot":
					return;
			}
		};

		for (const [index, step] of scenario.steps.entries()) await runStep(step, index);
		await writeQueue;

		const screen = vt.snapshot();
		for (const marker of scenario.activationMarkers) {
			if (screen.findText(marker).length === 0) {
				throw new Error(`tui activation marker ${JSON.stringify(marker)} not rendered on screen\n${screen.dumpAnnotated()}`);
			}
		}
		const leaks = screen.hasControlLeak();
		if (leaks.length > 0) {
			throw new Error(`tui screen contains ${leaks.length} control character leak(s): ${JSON.stringify(leaks.slice(0, 5))}`);
		}

		const ctx = {
			backend: "tui" as const,
			screen,
			requests: provider.requests,
			observations: provider.observations,
		};
		await scenario.assertCommon?.(ctx);
		await scenario.assertTui?.(ctx);
		log.info("assertions passed");

		const verifiedHtml = vt.renderHtml(`${scenario.id} (TUI ${appearance})`);
		const pid = proc.pid;
		terminal.write("\u0004");
		const grace = Promise.withResolvers<undefined>();
		const timer = setTimeout(() => grace.resolve(undefined), EXIT_GRACE_MS);
		const exitCode = await Promise.race([proc.exited, grace.promise]);
		clearTimeout(timer);
		if (exitCode === undefined) {
			proc.kill("SIGTERM");
			const termGrace = Promise.withResolvers<undefined>();
			const termTimer = setTimeout(() => termGrace.resolve(undefined), 1_000);
			const terminated = await Promise.race([proc.exited, termGrace.promise]);
			clearTimeout(termTimer);
			if (terminated === undefined) {
				proc.kill("SIGKILL");
				await proc.exited;
			}
		}
		days.push(new Date());
		await saveArtifacts(screen, verifiedHtml);
		const logErrors = await readHostErrorLogs(homeDir, pid, days);
		if (logErrors.length > 0) {
			throw new Error(`tui host error logs:\n${logErrors.join("\n")}`);
		}

		const durationMs = Math.round(performance.now() - started);
		log.info(`PASSED (${durationMs}ms)`);
		return {
			scenarioId: scenario.id,
			backend: "tui",
			status: "passed",
			durationMs,
			artifacts,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await saveArtifacts().catch(() => undefined);
		const durationMs = Math.round(performance.now() - started);
		log.error(`FAILED (${durationMs}ms): ${message}`);
		return {
			scenarioId: scenario.id,
			backend: "tui",
			status: "failed",
			durationMs,
			error: message,
			artifacts,
		};
	} finally {
		if (proc !== undefined) {
			proc.kill("SIGKILL");
			await proc.exited.catch(() => undefined);
		}
		vt.dispose();
		await provider.stop();
		await rm(root, { recursive: true, force: true });
	}
}
