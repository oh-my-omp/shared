import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Rect, TernComputedNode, TernMatchedElement, TernScreen, TernTreeNode, UiE2eScenario, UiE2eStep } from "../../src/ui-e2e.ts";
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
import type { BackendRunResult } from "./tui-runner.ts";

export type TernUiSession = {
	readonly control: string;
	readonly shots: string;
	runScenario(scenario: UiE2eScenario, options: TernRunOptions): Promise<BackendRunResult>;
	quit(): Promise<void>;
};

export type TernRunOptions = {
	readonly repoRoot: string;
	readonly sharedRoot: string;
	readonly ompPath?: string;
	readonly reportDir: string;
	readonly logger: E2eLogger;
};

const OBSERVER_EXT = path.join(import.meta.dir, "observer-ext.ts");
const ISOLATING_ENV = ["TERN_CONFIG_DIR", "TERN_DAEMON_SOCKET"] as const;
const STRIPPED_ENV = ["PI_TEST_RUNTIME", "PI_CODING_AGENT_DIR", "OMP_AUTH_BROKER_URL"] as const;
const READY_TIMEOUT_MS = 10_000;
const QUIT_GRACE_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_WIDTH_PX = 1120;
const DEFAULT_HEIGHT_PX = 760;
const SHOT_NAME = /^[A-Za-z0-9_.-]+$/;

const RectSchema = z.array(z.number()).min(4).max(4);

function toRect(values: readonly number[]): Rect {
	return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 0];
}

const TreeItemSchema = z.object({
	tag: z.string(),
	class: z.string().optional(),
	role: z.string().optional(),
	text: z.string().optional(),
	title: z.string().optional(),
	rect: RectSchema,
	focus: z.boolean().optional(),
	children: z.array(z.unknown()).optional(),
});

const TreeResponseSchema = z.object({
	ok: z.literal(true),
	nodes: z.array(TreeItemSchema).optional(),
	tree: z.array(z.unknown()).optional(),
});

function flattenTreeNodes(items: readonly unknown[], out: TernTreeNode[]): void {
	for (const item of items) {
		const parsed = TreeItemSchema.safeParse(item);
		if (!parsed.success) continue;
		const node = parsed.data;
		out.push({
			tag: node.tag,
			className: node.class ?? "",
			role: node.role,
			text: node.text ?? "",
			title: node.title,
			rect: toRect(node.rect),
			focus: node.focus === true,
		});
		if (node.children !== undefined) flattenTreeNodes(node.children, out);
	}
}

const DumpResponseSchema = z.object({
	ok: z.literal(true),
	elements: z.array(
		z.object({
			path: z.string(),
			nth: z.string(),
			rect: RectSchema,
			visible: z.boolean(),
			fontFamily: z.string(),
			fontSize: z.string(),
			fontWeight: z.string(),
			color: z.string(),
			backgroundColor: z.string(),
			opacity: z.string(),
			transform: z.string(),
		}),
	),
});

function assertNormalConfig(): void {
	for (const key of ISOLATING_ENV) {
		const value = process.env[key];
		if (value !== undefined && path.resolve(value).startsWith("/tmp/")) {
			throw new Error(`tern-runner: ${key}=${value} isolates Tern config under /tmp; run on the normal configuration`);
		}
	}
}

async function waitForSocket(control: string, exited: Promise<number>, timeoutMs: number): Promise<boolean> {
	let gone = false;
	void exited.then(() => {
		gone = true;
	});
	const deadline = performance.now() + timeoutMs;
	while (!existsSync(control)) {
		if (gone || performance.now() > deadline) return false;
		await Bun.sleep(50);
	}
	return true;
}

function shellWord(word: string): string {
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

function scenarioQuote(text: string): string {
	if (text.includes('"') || /[\r\n]/.test(text)) {
		throw new Error(`tern-runner: scenario text ${JSON.stringify(text)} cannot hold double quotes or line breaks`);
	}
	return `"${text}"`;
}

function launcherScript(input: {
	readonly pidFile: string;
	readonly cwd: string;
	readonly homeDir: string;
	readonly agentDir: string;
	readonly observeUrl: string;
	readonly omp: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>> | undefined;
}): string {
	const envLines: string[] = [
		`HOME=${shellWord(input.homeDir)}`,
		`PI_CODING_AGENT_DIR=${shellWord(input.agentDir)}`,
		`OMP_DAEMON_DIR=${shellWord(path.join(input.agentDir, "daemon"))}`,
		"NODE_ENV=test",
		"BUN_ENV=test",
		"OMP_AUTH_ENCRYPT=0",
		`${OBSERVE_ENV}=${shellWord(input.observeUrl)}`,
		`OMOMP_LANG=${shellWord(input.env?.OMOMP_LANG ?? "en")}`,
	];
	const exportNames = [
		"HOME",
		"PI_CODING_AGENT_DIR",
		"OMP_DAEMON_DIR",
		"NODE_ENV",
		"BUN_ENV",
		"OMP_AUTH_ENCRYPT",
		OBSERVE_ENV,
		"OMOMP_LANG",
	];
	for (const [key, value] of Object.entries(input.env ?? {})) {
		if (key === "OMOMP_LANG" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		envLines.push(`${key}=${shellWord(value)}`);
		exportNames.push(key);
	}
	return [
		"#!/bin/sh",
		`echo $$ > ${shellWord(input.pidFile)}`,
		`cd ${shellWord(input.cwd)} || exit 97`,
		`unset ${STRIPPED_ENV.join(" ")}`,
		...envLines,
		`export ${exportNames.join(" ")}`,
		`exec ${[input.omp, ...input.args].map(shellWord).join(" ")}`,
		"",
	].join("\n");
}

function rectsNear(left: Rect, right: Rect): boolean {
	return (
		Math.abs(left[0] - right[0]) <= 2 &&
		Math.abs(left[1] - right[1]) <= 2 &&
		Math.abs(left[2] - right[2]) <= 2 &&
		Math.abs(left[3] - right[3]) <= 2
	);
}

async function readNumber(file: string): Promise<number | undefined> {
	const text = await readFile(file, "utf8").catch(() => "");
	const parsed = Number.parseInt(text.trim(), 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function describeStep(step: UiE2eStep): string {
	switch (step.kind) {
		case "expect-text":
			return `plugins expect ${JSON.stringify(step.text)}`;
		case "type":
			return `type ${JSON.stringify(step.text)}`;
		case "key":
			return `key ${step.combo}`;
		case "wait":
			return `wait ${step.ms}ms`;
		case "resize":
			return `size ${step.widthPx ?? DEFAULT_WIDTH_PX}x${step.heightPx ?? DEFAULT_HEIGHT_PX}`;
		case "tern-click":
			return `click ${step.selector}`;
		case "tern-appearance":
			return `appearance ${step.theme}`;
		case "tern-css":
			return `css ${step.name} ${step.file}`;
		case "tern-shot":
			return `shot ${step.name}`;
	}
}

export async function startTernUiSession(logger: E2eLogger, ternPath?: string): Promise<TernUiSession> {
	assertNormalConfig();
	const tern = ternPath ?? Bun.which("tern");
	if (tern === null || tern === undefined) throw new Error("tern-runner: tern binary is not on PATH");
	const sessionLog = logger.child("tern-serve");
	const dir = await mkdtemp(path.join("/tmp", "tern-ui-e2e-"));
	const control = path.join(dir, "ctl.sock");
	const shots = path.join(dir, "shots");
	await mkdir(shots, { recursive: true });
	sessionLog.info(`starting ${tern} serve --control ${control}`);
	const serve = Bun.spawn([tern, "serve", "--control", control, "--out", shots], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const serveOutput = Promise.all([new Response(serve.stdout).text(), new Response(serve.stderr).text()]).then((parts) => parts.join(""));
	if (!(await waitForSocket(control, serve.exited, READY_TIMEOUT_MS))) {
		serve.kill("SIGKILL");
		await serve.exited;
		const logText = await serveOutput;
		await rm(dir, { recursive: true, force: true });
		throw new Error(`tern-runner: tern serve did not open ${control}: ${logText}`);
	}
	sessionLog.info(`ready on ${control}`);

	const ctl = async (args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
		const child = Bun.spawn([tern, "ctl", "--control", control, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { exitCode, stdout, stderr };
	};

	let fileCounter = 0;
	const runFile = async (tag: string, lines: readonly string[], transcript: string[]): Promise<void> => {
		const file = path.join(dir, `${tag}-${fileCounter++}.txt`);
		await writeFile(file, `${lines.join("\n")}\n`);
		const result = await ctl(["--file", file]);
		transcript.push(`=== ${tag} (exit ${result.exitCode}) ===\n${lines.join("\n")}\n--- out ---\n${result.stdout}${result.stderr}`);
		if (result.exitCode !== 0 || result.stdout.includes('"ok":false') || result.stdout.includes('"ok": false')) {
			throw new Error(`tern ctl --file failed (${tag}, exit ${result.exitCode}):\n${result.stdout}${result.stderr}`);
		}
	};

	const queryTree = async (selector?: string): Promise<readonly TernTreeNode[]> => {
		const args = selector === undefined ? ["tree"] : ["tree", selector];
		const result = await ctl(args);
		if (result.exitCode !== 0) throw new Error(`tern ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`);
		const parsed = TreeResponseSchema.safeParse(JSON.parse(result.stdout));
		if (!parsed.success) throw new Error(`tern ctl tree unexpected response: ${result.stdout.slice(0, 400)}`);
		if (parsed.data.nodes !== undefined) {
			return parsed.data.nodes.map((node) => ({
				tag: node.tag,
				className: node.class ?? "",
				role: node.role,
				text: node.text ?? "",
				title: node.title,
				rect: toRect(node.rect),
				focus: node.focus === true,
			}));
		}
		const flat: TernTreeNode[] = [];
		if (parsed.data.tree !== undefined) flattenTreeNodes(parsed.data.tree, flat);
		return flat;
	};

	const queryDump = async (selector?: string): Promise<readonly TernComputedNode[]> => {
		const args = selector === undefined ? ["dump"] : ["dump", selector];
		const result = await ctl(args);
		if (result.exitCode !== 0) throw new Error(`tern ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`);
		const parsed = DumpResponseSchema.safeParse(JSON.parse(result.stdout));
		if (!parsed.success) throw new Error(`tern ctl dump unexpected response: ${result.stdout.slice(0, 400)}`);
		return parsed.data.elements.map((element) => ({ ...element, rect: toRect(element.rect) }));
	};

	const takeShot = async (name: string, transcript: string[]): Promise<string> => {
		if (!SHOT_NAME.test(name)) throw new Error(`tern-runner: shot name '${name}' must match [A-Za-z0-9_.-]+`);
		await runFile(`shot-${name}`, [`shot ${name}`], transcript);
		return path.join(shots, "serve", `${name}.png`);
	};

	return {
		control,
		shots,
		async runScenario(scenario, options) {
			const started = performance.now();
			const log = options.logger.child(`tern/${scenario.id}`);
			const timeoutMs = scenario.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const artifacts: string[] = [];
			const transcript: string[] = [];
			let appearance: "dark" | "light" = scenario.appearance ?? "dark";
			const root = await mkdtemp(path.join("/tmp", `omomp-ui-e2e-tern-${scenario.id}-`));
			const homeDir = path.join(root, "home");
			const agentDir = path.join(homeDir, ".omp", "agent");
			const cwd = path.join(root, "work");
			const launchFile = path.join(root, "launch.sh");
			const pidFile = path.join(root, "omp.pid");
			const exitFile = path.join(root, "omp.exit");
			const exitTyped = `omp-ui-e2e-${scenario.id}-$((40+2))-done`;
			const exitShown = `omp-ui-e2e-${scenario.id}-42-done`;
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
			const loadedCssNames: string[] = [];

			const copyShotToReport = async (shotName: string, outBase: string): Promise<void> => {
				await mkdir(options.reportDir, { recursive: true });
				const png = await takeShot(shotName, transcript);
				if (existsSync(png)) {
					const targetPng = path.join(options.reportDir, `${outBase}.png`);
					await copyFile(png, targetPng);
					artifacts.push(targetPng);
				}
				const layout = png.replace(/\.png$/, ".layout.json");
				if (existsSync(layout)) {
					const targetLayout = path.join(options.reportDir, `${outBase}.layout.json`);
					await copyFile(layout, targetLayout);
					artifacts.push(targetLayout);
				}
			};

			const persistLogs = async (): Promise<void> => {
				await mkdir(options.reportDir, { recursive: true });
				const ctlLog = path.join(options.reportDir, `${scenario.id}.tern.ctl.log`);
				const tracePath = path.join(options.reportDir, `${scenario.id}.tern.provider.json`);
				await writeFile(ctlLog, `${transcript.join("\n")}\n`);
				await writeFile(tracePath, `${JSON.stringify({ requests: provider.requests, observations: provider.observations }, null, 2)}\n`);
				artifacts.push(ctlLog, tracePath);
				const ompLog = await persistOmpLogs(homeDir, path.join(options.reportDir, `${scenario.id}.tern.omp.log`));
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
				await writeFile(
					launchFile,
					launcherScript({ pidFile, cwd, homeDir, agentDir, observeUrl: provider.observeUrl, omp, args, env: scenario.env }),
				);
				log.info(`launching omp=${omp} appearance=${appearance} extensions=${extensions.length}`);
				await runFile(
					`${scenario.id}-boot`,
					[
						`size ${DEFAULT_WIDTH_PX} ${DEFAULT_HEIGHT_PX} 1`,
						`appearance ${appearance}`,
						"ready",
						`run "sh ${launchFile}; echo $? > ${exitFile}; echo ${exitTyped}"`,
					],
					transcript,
				);

				const ready = await provider.waitForObservation(isSessionStart, timeoutMs);
				if (!ready) throw new Error(`tern-runner: omp did not emit session_start within ${timeoutMs}ms`);
				log.info("session ready");

				const runStep = async (step: UiE2eStep, index: number): Promise<void> => {
					log.info(`step ${index + 1}/${scenario.steps.length}: ${describeStep(step)}`);
					switch (step.kind) {
						case "expect-text":
							await runFile(`${scenario.id}-expect`, [`plugins expect ${scenarioQuote(step.text)}`], transcript);
							return;
						case "type":
							await runFile(`${scenario.id}-type`, [`type ${scenarioQuote(step.text)}`], transcript);
							return;
						case "key":
							await runFile(`${scenario.id}-key`, [`key ${step.combo}`], transcript);
							return;
						case "wait":
							await runFile(`${scenario.id}-wait`, [`wait ${Math.max(0, Math.round(step.ms))}`], transcript);
							return;
						case "resize":
							await runFile(
								`${scenario.id}-resize`,
								[`size ${step.widthPx ?? DEFAULT_WIDTH_PX} ${step.heightPx ?? DEFAULT_HEIGHT_PX} 1`],
								transcript,
							);
							return;
						case "tern-click":
							await runFile(`${scenario.id}-click`, [`click ${step.selector}`], transcript);
							return;
						case "tern-appearance":
							appearance = step.theme;
							await runFile(`${scenario.id}-theme`, [`appearance ${step.theme}`], transcript);
							return;
						case "tern-css": {
							const absCss = path.resolve(options.repoRoot, step.file);
							await runFile(`${scenario.id}-css`, [`css ${step.name} ${absCss}`], transcript);
							loadedCssNames.push(step.name);
							return;
						}
						case "tern-shot":
							await copyShotToReport(step.name, `${scenario.id}.${step.name}`);
							return;
					}
				};

				for (const [index, step] of scenario.steps.entries()) await runStep(step, index);

				for (const marker of scenario.activationMarkers) {
					await runFile(`${scenario.id}-activate`, [`plugins expect ${scenarioQuote(marker)}`], transcript);
				}

				const screen: TernScreen = {
					get appearance() {
						return appearance;
					},
					tree: queryTree,
					dump: queryDump,
					async findByText(selector, needle): Promise<TernMatchedElement | undefined> {
						const [nodes, elements] = await Promise.all([queryTree(selector), queryDump(selector)]);
						const index = nodes.findIndex((node) => node.text.includes(needle));
						if (index < 0) return undefined;
						const tree = nodes[index];
						if (tree === undefined) return undefined;
						const direct = elements[index];
						const computed =
							direct !== undefined && rectsNear(tree.rect, direct.rect)
								? direct
								: (elements.find((element) => rectsNear(tree.rect, element.rect)) ?? direct);
						if (computed === undefined) return undefined;
						return { tree, computed };
					},
					click: (selector) => runFile(`${scenario.id}-assert-click`, [`click ${selector}`], transcript),
					key: (combo) => runFile(`${scenario.id}-assert-key`, [`key ${combo}`], transcript),
					type: (text) => runFile(`${scenario.id}-assert-type`, [`type ${scenarioQuote(text)}`], transcript),
					expectSurface: (text) => runFile(`${scenario.id}-assert-expect`, [`plugins expect ${scenarioQuote(text)}`], transcript),
					shot: (name) => takeShot(name, transcript),
				};

				const ctx = {
					backend: "tern" as const,
					screen,
					requests: provider.requests,
					observations: provider.observations,
				};
				await scenario.assertCommon?.(ctx);
				await scenario.assertTern?.(ctx);
				log.info("assertions passed");

				await copyShotToReport(`${scenario.id}-final`, `${scenario.id}.tern`);

				await runFile(
					`${scenario.id}-exit`,
					["key Escape", "wait 100", 'type "/exit"', "key Enter", `expect "${exitShown}"`],
					transcript,
				).catch(() => undefined);
				const pid = await readNumber(pidFile);
				const exitCode = await readNumber(exitFile);
				if (exitCode === undefined && pid !== undefined) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				days.push(new Date());
				await persistLogs();
				if (pid !== undefined) {
					const logErrors = await readHostErrorLogs(homeDir, pid, days);
					if (logErrors.length > 0) throw new Error(`tern host error logs:\n${logErrors.join("\n")}`);
				}
				const durationMs = Math.round(performance.now() - started);
				log.info(`PASSED (${durationMs}ms)`);
				return {
					scenarioId: scenario.id,
					backend: "tern",
					status: "passed",
					durationMs,
					artifacts,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await copyShotToReport(`${scenario.id}-fail`, `${scenario.id}.tern.fail`).catch(() => undefined);
				await runFile(
					`${scenario.id}-cleanup`,
					["key Escape", "wait 100", 'type "/exit"', "key Enter", `expect "${exitShown}"`],
					transcript,
				).catch(() => undefined);
				const pid = await readNumber(pidFile);
				if (pid !== undefined) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				await persistLogs().catch(() => undefined);
				const durationMs = Math.round(performance.now() - started);
				log.error(`FAILED (${durationMs}ms): ${message}`);
				return {
					scenarioId: scenario.id,
					backend: "tern",
					status: "failed",
					durationMs,
					error: message,
					artifacts,
				};
			} finally {
				for (const cssName of loadedCssNames) {
					await runFile(`${scenario.id}-css-unload`, [`css ${cssName}`], transcript).catch(() => undefined);
				}
				await provider.stop();
				await rm(root, { recursive: true, force: true });
			}
		},
		async quit() {
			sessionLog.info("stopping tern serve");
			await ctl(["quit"]).catch(() => undefined);
			const expiry = Promise.withResolvers<undefined>();
			const grace = setTimeout(() => expiry.resolve(undefined), QUIT_GRACE_MS);
			const exited = await Promise.race([serve.exited, expiry.promise]);
			clearTimeout(grace);
			if (exited === undefined) serve.kill("SIGKILL");
			await serve.exited.catch(() => undefined);
			const logText = await serveOutput;
			if (logText.trim().length > 0) {
				await writeFile(path.join(logger.logDir, "tern-serve.log"), logText).catch(() => undefined);
			}
			await rm(dir, { recursive: true, force: true });
			sessionLog.info("stopped");
		},
	};
}
