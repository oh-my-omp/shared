import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UiE2eScenario, UiE2eStep } from "../../src/ui-e2e.ts";
import { isSessionStart } from "./provider.ts";
import {
	type BackendRunResult,
	type DrivenRun,
	hostEnv,
	type IsolatedRun,
	runIsolatedScenario,
	type ScenarioRunOptions,
} from "./scenario-run.ts";
import { createVtScreen } from "./vt-screen.ts";

const DEFAULT_COLS = 140;
const DEFAULT_ROWS = 45;
const TYPE_ECHO_TIMEOUT_MS = 1_500;
const EXIT_GRACE_MS = 5_000;
/**
 * Prefixes of the variables a terminal emulator or multiplexer exports into its panes (`TERM_PROGRAM`, `TERN_PANE`,
 * `KITTY_WINDOW_ID`, `ITERM_SESSION_ID`, `ZELLIJ_SESSION_NAME`, …).
 */
const HOST_TERMINAL_PREFIXES = [
	"TERM_",
	"TERN_",
	"KITTY_",
	"ITERM_",
	"GHOSTTY_",
	"WEZTERM_",
	"ALACRITTY_",
	"KONSOLE_",
	"WARP_",
	"ZELLIJ_",
	"BYOBU_",
	"CMUX_",
	"WMUX_",
	"HERDR_",
] as const;

/** The other emulator, multiplexer and SSH markers `omp`'s terminal detection reads. */
const HOST_TERMINAL_NAMES: readonly string[] = [
	"TERMINFO",
	"TERMCAP",
	"TERMINAL_EMULATOR",
	"COLORFGBG",
	"LC_TERMINAL",
	"LC_TERMINAL_VERSION",
	"VTE_VERSION",
	"WT_SESSION",
	"WT_PROFILE_ID",
	"VSCODE_PID",
	"PARADEV_TERMINAL_ID",
	"SUPERSET_TERMINAL_ID",
	"PASEO_TERMINAL_ID",
	"HC_TERMINAL_ID",
	"TMUX",
	"TMUX_PANE",
	"STY",
	"ZELLIJ",
	"WMUX",
	"ORCA_PANE_KEY",
	"ORCA_WORKTREE_ID",
	"SSH_CLIENT",
	"SSH_CONNECTION",
	"SSH_TTY",
];

/**
 * The environment the TUI backend's PTY gives `omp`. The PTY is a local, direct `xterm-256color` with true color that
 * speaks no TSP, whichever emulator, multiplexer or SSH hop runs `e2e.ts`, so no host terminal marker reaches `omp` (a
 * host `TERM_PROGRAM=tern` alone switches its Tern-pane rendering on) and `PI_TUI_NATIVE=0` keeps it from sending the
 * TSP `hello` probe it otherwise sends every terminal.
 */
export function tuiPtyEnv(run: Pick<IsolatedRun, "env" | "locked">): Record<string, string> {
	const host = hostEnv((name) => HOST_TERMINAL_NAMES.includes(name) || HOST_TERMINAL_PREFIXES.some((prefix) => name.startsWith(prefix)));
	return { ...host, TERM: "xterm-256color", COLORTERM: "truecolor", PI_TUI_NATIVE: "0", ...run.env, ...run.locked };
}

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

export function runTuiScenario(scenario: UiE2eScenario, options: ScenarioRunOptions): Promise<BackendRunResult> {
	return runIsolatedScenario("tui", scenario, options, (run) => driveTui(scenario, options, run));
}

async function driveTui(scenario: UiE2eScenario, options: ScenarioRunOptions, run: IsolatedRun): Promise<DrivenRun> {
	const { log, provider, timeoutMs } = run;
	const cols = scenario.cols ?? DEFAULT_COLS;
	const rows = scenario.rows ?? DEFAULT_ROWS;
	const appearance = scenario.appearance ?? "dark";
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

	const saveScreen = async (snap = vt.snapshot(), html = vt.renderHtml(`${scenario.id} (TUI ${appearance})`)): Promise<void> => {
		await mkdir(options.reportDir, { recursive: true });
		const htmlPath = path.join(options.reportDir, `${scenario.id}.tui.html`);
		const txtPath = path.join(options.reportDir, `${scenario.id}.tui.annotated.txt`);
		const rawPath = path.join(options.reportDir, `${scenario.id}.tui.raw.ansi`);
		await writeFile(htmlPath, html);
		await writeFile(txtPath, `${snap.dumpAnnotated()}\n`);
		await writeFile(rawPath, snap.rawAnsi);
		run.artifacts.push(htmlPath, txtPath, rawPath);
	};

	try {
		log.info(`spawning omp=${run.omp} size=${cols}x${rows} appearance=${appearance} extensions=${run.extensionCount}`);
		proc = Bun.spawn([run.omp, ...run.args], {
			cwd: run.cwd,
			env: tuiPtyEnv(run),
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
		await saveScreen(screen, verifiedHtml);
		return { pid };
	} catch (error) {
		await saveScreen().catch(() => undefined);
		throw error;
	} finally {
		if (proc !== undefined) {
			proc.kill("SIGKILL");
			await proc.exited.catch(() => undefined);
		}
		vt.dispose();
	}
}
