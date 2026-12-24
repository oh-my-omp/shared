import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { isRecord } from "@oh-my-pi/pi-utils";
import { DISCOVERY_DISABLED_PROVIDERS } from "../omp-discovery.ts";
import type { PolicedSnapshot, PrefixViolation } from "./prefix-oracle.ts";
import { HARNESS_MODEL_ID, type HarnessProvider, type ProviderDiagnostic } from "./provider-server.ts";
import type { DriverStep, RpcScenarioSpec, ScenarioSpec, TernScenarioSpec, TernStep } from "./scenario.ts";
import { type TernFileOutcome, type TernReply, type TernSuite, ternLine } from "./tern-driver.ts";
import { trailingToolResults } from "./wire-codecs.ts";
import type { WireApi } from "./wire-schema.ts";

export type RpcFrame = Readonly<Record<string, unknown>>;

export type HostDiagnostic =
	| { readonly kind: "extension-error"; readonly extensionPath: string; readonly event: string; readonly error: string }
	| { readonly kind: "non-json-stdout"; readonly line: string }
	| { readonly kind: "exit"; readonly code: number | null; readonly forced: boolean }
	| { readonly kind: "log"; readonly level: string; readonly message: string }
	| { readonly kind: "prompt-failed"; readonly step: number; readonly status: string; readonly error: string }
	| { readonly kind: "rpc-rejected"; readonly step: number; readonly command: string; readonly error: string }
	| { readonly kind: "step-timeout"; readonly step: number; readonly waitingFor: string }
	| { readonly kind: "tern-step-failed"; readonly scenario: string; readonly command: string; readonly error: string }
	| { readonly kind: "provider"; readonly diagnostic: ProviderDiagnostic };

export type ToolExecution = {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly isError: boolean;
	readonly result: unknown;
};

export type ScenarioReport = {
	readonly id: string;
	readonly api: WireApi;
	readonly durationMs: number;
	readonly exitCode: number | null;
	readonly snapshots: readonly PolicedSnapshot[];
	readonly ruleHits: readonly (number | undefined)[];
	readonly prefixViolations: readonly PrefixViolation[];
	readonly hostDiagnostics: readonly HostDiagnostic[];
	readonly rpcEvents: readonly RpcFrame[];
	readonly toolResults: readonly ToolExecution[];
	readonly ternReplies: readonly TernReply[];
	readonly stderr: string;
};

export type RunOptions = {
	readonly ompPath?: string;
	readonly extraArgs?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
};

export type TernRunOptions = Omit<RunOptions, "env"> & { readonly tern: TernSuite };

export const HARNESS_PROVIDER = "harness";
const TEMP_ROOT = "/tmp";
const DEFAULT_STEP_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 10_000;
const REPORTED_LOG_LEVELS: Readonly<Record<string, true>> = { error: true, warn: true };
const STRIPPED_ENV = ["NODE_ENV", "BUN_ENV", "PI_TEST_RUNTIME", "PI_CODING_AGENT_DIR"] as const;

const SessionEntriesSchema = z.object({
	entries: z.array(
		z.object({
			id: z.string(),
			parentId: z.union([z.string(), z.null()]),
			type: z.string(),
			message: z.object({ role: z.string() }).optional(),
		}),
	),
	leafId: z.union([z.string(), z.null()]),
});

type Waiter = { readonly test: (frame: RpcFrame) => boolean; readonly resolve: (frame: RpcFrame) => void };

type Channel = {
	readonly frames: RpcFrame[];
	readonly diagnostics: HostDiagnostic[];
	send(command: Record<string, unknown>): void;
	wait(test: (frame: RpcFrame) => boolean, timeoutMs: number): Promise<RpcFrame | undefined>;
};

function modelsYaml(baseUrl: string, api: WireApi, compaction: "local" | "provider-native", modelId: string): string {
	const anthropicNative = compaction === "provider-native" && api === "anthropic-messages";
	const responsesNative = compaction === "provider-native" && api === "openai-responses";
	return `${JSON.stringify(
		{
			providers: {
				[HARNESS_PROVIDER]: {
					baseUrl,
					api,
					auth: "none",
					authHeader: false,
					models: [
						{
							id: modelId,
							name: "Harness Scenario Model",
							reasoning: anthropicNative,
							input: ["text"],
							contextWindow: 200_000,
							maxTokens: 8_192,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							...(anthropicNative
								? {
										thinking: {
											mode: "anthropic-adaptive",
											efforts: ["low", "medium", "high", "xhigh"],
											supportsDisplay: true,
										},
										compat: {
											supportsServerCompaction: true,
											supportsMidConversationToolChanges: true,
											supportsPerMessageEffort: true,
											supportsOutputEffort: true,
											supportsLongCacheRetention: true,
											supportsMidConversationSystem: true,
										},
										remoteCompaction: { api: "anthropic-messages", enabled: true },
									}
								: {}),
							...(responsesNative ? { remoteCompaction: { v2StreamingEnabled: true } } : {}),
						},
					],
				},
			},
		},
		null,
		2,
	)}\n`;
}

export async function prepareAgentDir(provider: HarnessProvider, spec: ScenarioSpec): Promise<string> {
	const agentDir = await mkdtemp(path.join(TEMP_ROOT, `omomp-harness-${spec.id}-`));
	const compactionMode = spec.compaction ?? "local";
	await writeFile(
		path.join(agentDir, "models.yml"),
		modelsYaml(provider.baseUrl(spec.id, spec.api), spec.api, compactionMode, spec.modelId ?? HARNESS_MODEL_ID),
	);
	const specCompaction = isRecord(spec.settings?.compaction) ? spec.settings.compaction : {};
	const config = {
		skills: { enabled: false },
		startup: { showSplash: false, setupWizard: false },
		spelling: { autocomplete: "off" },
		composer: { predictions: false },
		models: { noSpotlight: true },
		power: { sleepPrevention: "off" },
		disabledProviders: DISCOVERY_DISABLED_PROVIDERS,
		...spec.settings,
		...(compactionMode === "provider-native" && spec.api === "anthropic-messages"
			? { compaction: { methodOrder: ["remote"], ...specCompaction } }
			: {}),
	};
	await writeFile(path.join(agentDir, "config.yml"), `${JSON.stringify(config, null, 2)}\n`);
	return agentDir;
}

function childEnv(agentDir: string, extra: Readonly<Record<string, string>>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	for (const key of STRIPPED_ENV) delete env[key];
	return { ...env, ...extra, PI_CODING_AGENT_DIR: agentDir, OMP_DAEMON_DIR: path.join(agentDir, "daemon") };
}

function decodeChunks(parts: Map<string, string[]>, frame: RpcFrame): RpcFrame | undefined {
	const chunkId = String(frame.chunkId);
	const count = Number(frame.count);
	const list = parts.get(chunkId) ?? [];
	list[Number(frame.index)] = String(frame.data);
	parts.set(chunkId, list);
	if (list.filter((part) => part !== undefined).length < count) return undefined;
	parts.delete(chunkId);
	const parsed: unknown = JSON.parse(Buffer.concat(list.map((part) => Buffer.from(part, "base64"))).toString("utf8"));
	return isRecord(parsed) ? parsed : undefined;
}

function openChannel(stdout: ReadableStream<Uint8Array>, write: (line: string) => void): Channel {
	const frames: RpcFrame[] = [];
	const diagnostics: HostDiagnostic[] = [];
	const waiters = new Set<Waiter>();
	const chunks = new Map<string, string[]>();
	const accept = (frame: RpcFrame): void => {
		if (frame.type === "rpc_chunk") {
			const whole = decodeChunks(chunks, frame);
			if (whole !== undefined) accept(whole);
			return;
		}
		frames.push(frame);
		if (frame.type === "extension_error") {
			diagnostics.push({
				kind: "extension-error",
				extensionPath: String(frame.extensionPath),
				event: String(frame.event),
				error: String(frame.error),
			});
		}
		for (const waiter of waiters) {
			if (!waiter.test(frame)) continue;
			waiters.delete(waiter);
			waiter.resolve(frame);
		}
	};
	const line = (text: string): void => {
		if (text.trim() === "") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			diagnostics.push({ kind: "non-json-stdout", line: text.slice(0, 400) });
			return;
		}
		if (isRecord(parsed)) accept(parsed);
		else diagnostics.push({ kind: "non-json-stdout", line: text.slice(0, 400) });
	};
	void (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				line(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
			}
		}
		line(buffer + decoder.decode());
	})();
	return {
		frames,
		diagnostics,
		send: (command) => write(`${JSON.stringify(command)}\n`),
		wait(test, timeoutMs) {
			const seen = frames.find(test);
			if (seen !== undefined) return Promise.resolve(seen);
			const { promise, resolve } = Promise.withResolvers<RpcFrame | undefined>();
			const waiter: Waiter = { test, resolve };
			waiters.add(waiter);
			const timer = setTimeout(() => {
				waiters.delete(waiter);
				resolve(undefined);
			}, timeoutMs);
			return promise.finally(() => clearTimeout(timer));
		},
	};
}

function errorText(frame: RpcFrame): string {
	const error = frame.error;
	if (typeof error === "string") return error;
	if (isRecord(error) && typeof error.message === "string") return error.message;
	return JSON.stringify(error ?? frame);
}

async function awaitPromptResult(
	channel: Channel,
	id: string,
	index: number,
	timeoutMs: number,
	expected: "completed" | "aborted",
): Promise<HostDiagnostic[]> {
	const result = await channel.wait((frame) => frame.type === "prompt_result" && frame.id === id, timeoutMs);
	if (result === undefined) return [{ kind: "step-timeout", step: index, waitingFor: "prompt_result" }];
	if (result.status === expected) return [];
	return [{ kind: "prompt-failed", step: index, status: String(result.status), error: errorText(result) }];
}

async function acknowledged(
	channel: Channel,
	command: Readonly<Record<string, unknown>> & { readonly id: string; readonly type: string },
	index: number,
	timeoutMs: number,
): Promise<HostDiagnostic[] | RpcFrame> {
	channel.send(command);
	const response = await channel.wait((frame) => frame.type === "response" && frame.id === command.id, timeoutMs);
	if (response === undefined) return [{ kind: "step-timeout", step: index, waitingFor: `response to ${command.type}` }];
	if (response.success !== true) return [{ kind: "rpc-rejected", step: index, command: command.type, error: errorText(response) }];
	return response;
}

async function runPromptAbort(
	channel: Channel,
	step: Extract<DriverStep, { kind: "prompt_abort" }>,
	index: number,
	timeoutMs: number,
): Promise<HostDiagnostic[]> {
	const id = `harness-step-${index}`;
	const from = channel.frames.length;
	const settled = (frame: RpcFrame): boolean =>
		frame.type === "tool_execution_end" &&
		channel.frames.slice(from).filter((seen) => seen.type === "tool_execution_end").length >= step.afterToolResults;
	const response = await acknowledged(channel, { id, type: "prompt", message: step.text }, index, timeoutMs);
	if (Array.isArray(response)) return response;
	if ((await channel.wait(settled, timeoutMs)) === undefined) {
		return [{ kind: "step-timeout", step: index, waitingFor: `${step.afterToolResults} tool_execution_end before abort` }];
	}
	const abort = await acknowledged(channel, { id: `${id}-abort`, type: "abort" }, index, timeoutMs);
	if (Array.isArray(abort)) return abort;
	return awaitPromptResult(channel, id, index, timeoutMs, "aborted");
}

async function branchToStart(channel: Channel, index: number, timeoutMs: number): Promise<HostDiagnostic[]> {
	const id = `harness-step-${index}`;
	const listed = await acknowledged(channel, { id: `${id}-entries`, type: "get_entries" }, index, timeoutMs);
	if (Array.isArray(listed)) return listed;
	const parsed = SessionEntriesSchema.safeParse(listed.data);
	if (!parsed.success) return [{ kind: "rpc-rejected", step: index, command: "get_entries", error: parsed.error.message }];
	const byId = new Map(parsed.data.entries.map((entry) => [entry.id, entry]));
	const branch: (typeof parsed.data.entries)[number][] = [];
	for (let at = parsed.data.leafId; at !== null; ) {
		const entry = byId.get(at);
		if (entry === undefined) break;
		branch.unshift(entry);
		at = entry.parentId;
	}
	const first = branch.find((entry) => entry.type === "message" && entry.message?.role === "user");
	if (first === undefined)
		return [{ kind: "rpc-rejected", step: index, command: "navigate_tree", error: "the branch holds no user message" }];
	const moved = await acknowledged(channel, { id, type: "navigate_tree", entryId: first.id, summarize: false }, index, timeoutMs);
	return Array.isArray(moved) ? moved : [];
}

type StepHost = { readonly channel: Channel; readonly served: (rule: number, timeoutMs: number) => Promise<boolean> };

async function runStep(host: StepHost, step: DriverStep, index: number, timeoutMs: number): Promise<HostDiagnostic[]> {
	const { channel } = host;
	if (step.kind === "wait") {
		await Bun.sleep(step.ms);
		return [];
	}
	if (step.kind === "prompt_abort") return runPromptAbort(channel, step, index, timeoutMs);
	if (step.kind === "branch_to_start") return branchToStart(channel, index, timeoutMs);
	if (step.kind === "await_rule") {
		return (await host.served(step.rule, timeoutMs)) ? [] : [{ kind: "step-timeout", step: index, waitingFor: `rule ${step.rule}` }];
	}
	const id = `harness-step-${index}`;
	const compact = step.kind === "command" ? /^\/compact(?:\s+([\s\S]*))?$/.exec(step.command.trim()) : null;
	const command =
		step.kind === "abort"
			? { id, type: "abort" }
			: compact !== null
				? { id, type: "compact", ...(compact[1] === undefined ? {} : { customInstructions: compact[1] }) }
				: { id, type: "prompt", message: step.kind === "prompt" ? step.text : step.command };
	const response = await acknowledged(channel, command, index, timeoutMs);
	if (Array.isArray(response)) return response;
	if (command.type !== "prompt") return [];
	const data = response.data;
	if (isRecord(data) && data.agentInvoked === false) return [];
	return awaitPromptResult(channel, id, index, timeoutMs, "completed");
}

function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function logDiagnostics(pid: number, days: readonly Date[], allowed: readonly RegExp[]): Promise<HostDiagnostic[]> {
	const found: HostDiagnostic[] = [];
	const startedAt = Math.min(...days.map((day) => day.getTime()));
	for (const day of new Set(days.map(localDay))) {
		const file = path.join(homedir(), ".omp", "logs", `omp.${day}.${pid}.log`);
		const text = await readFile(file, "utf8").catch(() => "");
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			const record: unknown = JSON.parse(line);
			if (!isRecord(record) || typeof record.level !== "string" || REPORTED_LOG_LEVELS[record.level] !== true) continue;
			if (typeof record.timestamp === "string" && Date.parse(record.timestamp) < startedAt) continue;
			const message = `${String(record.message)}${Object.keys(record).length > 4 ? ` ${line}` : ""}`;
			if (allowed.some((pattern) => pattern.test(message))) continue;
			found.push({ kind: "log", level: record.level, message });
		}
	}
	return found;
}

function toolExecutions(frames: readonly RpcFrame[]): ToolExecution[] {
	return frames
		.filter((frame) => frame.type === "tool_execution_end")
		.map((frame) => ({
			toolCallId: String(frame.toolCallId),
			toolName: String(frame.toolName),
			isError: frame.isError === true,
			result: frame.result,
		}));
}

function sessionArgs(session: "ephemeral" | "persisted"): readonly string[] {
	switch (session) {
		case "ephemeral":
			return ["--no-session"];
		case "persisted":
			return [];
	}
}

function ompArgs(spec: ScenarioSpec, options: RunOptions): string[] {
	return [
		"--no-extensions",
		...spec.extensions.flatMap((extension) => ["-e", extension]),
		"--no-title",
		...sessionArgs(spec.session ?? "ephemeral"),
		"--model",
		`${HARNESS_PROVIDER}/${spec.modelId ?? HARNESS_MODEL_ID}`,
		...(options.extraArgs ?? []),
	];
}

function wireToolExecutions(timeline: readonly PolicedSnapshot[]): ToolExecution[] {
	const seen = new Map<string, ToolExecution>();
	for (const { snapshot } of timeline) {
		for (const result of trailingToolResults(snapshot)) {
			if (seen.has(result.callId)) continue;
			seen.set(result.callId, {
				toolCallId: result.callId,
				toolName: result.toolName ?? "<unresolved>",
				isError: result.isError,
				result: result.text,
			});
		}
	}
	return [...seen.values()];
}

export function runOmpScenario(provider: HarnessProvider, spec: RpcScenarioSpec, options?: RunOptions): Promise<ScenarioReport>;
export function runOmpScenario(provider: HarnessProvider, spec: TernScenarioSpec, options: TernRunOptions): Promise<ScenarioReport>;
export async function runOmpScenario(
	provider: HarnessProvider,
	spec: ScenarioSpec,
	options: RunOptions & { readonly tern?: TernSuite } = {},
): Promise<ScenarioReport> {
	const started = performance.now();
	const omp = options.ompPath ?? Bun.which("omp");
	if (omp === null || omp === undefined) throw new Error("runOmpScenario: omp is not on PATH");
	const suite = options.tern;
	const givenCwd = spec.uiMode === "headless-tern" ? undefined : spec.cwd;
	if (givenCwd !== undefined && spec.pluginSettings !== undefined) {
		throw new Error("runOmpScenario: pluginSettings are written into a harness-owned cwd; drop cwd or pluginSettings");
	}
	provider.open(spec);
	let open = true;
	const agentDir = await prepareAgentDir(provider, spec);
	const cwd = givenCwd ?? (await mkdtemp(path.join(TEMP_ROOT, `omomp-harness-cwd-${spec.id}-`)));
	try {
		await mkdir(cwd, { recursive: true });
		if (spec.pluginSettings !== undefined) {
			await mkdir(path.join(cwd, ".omp"), { recursive: true });
			await writeFile(path.join(cwd, ".omp", "plugin-overrides.json"), `${JSON.stringify({ settings: spec.pluginSettings }, null, 2)}\n`);
		}
		const run =
			spec.uiMode === "headless-tern"
				? await runInTern(spec, ternSuiteOf(suite), omp, ompArgs(spec, options), agentDir, cwd)
				: await runOverRpc(spec, options, omp, agentDir, cwd, (rule, timeoutMs) => provider.served(spec.id, rule, timeoutMs));
		const trace = provider.close(spec.id);
		open = false;
		const logs = run.pid === undefined ? [] : await logDiagnostics(run.pid, run.days, spec.allowedLogs ?? []);
		return {
			id: spec.id,
			api: spec.api,
			durationMs: Math.round(performance.now() - started),
			exitCode: run.exitCode,
			snapshots: trace.timeline,
			ruleHits: trace.ruleHits,
			prefixViolations: trace.prefixViolations,
			hostDiagnostics: [
				...run.diagnostics,
				...logs,
				...trace.diagnostics.map((diagnostic): HostDiagnostic => ({ kind: "provider", diagnostic })),
			],
			rpcEvents: run.rpcEvents,
			toolResults: run.toolResults ?? wireToolExecutions(trace.timeline),
			ternReplies: run.ternReplies,
			stderr: run.stderr,
		};
	} finally {
		if (open) provider.close(spec.id);
		await rm(agentDir, { recursive: true, force: true });
		if (givenCwd === undefined) await rm(cwd, { recursive: true, force: true });
	}
}

function ternSuiteOf(suite: TernSuite | undefined): TernSuite {
	if (suite === undefined) throw new Error("runOmpScenario: a headless-tern scenario needs options.tern");
	return suite;
}

type HostRun = {
	readonly exitCode: number | null;
	readonly pid: number | undefined;
	readonly days: readonly Date[];
	readonly diagnostics: readonly HostDiagnostic[];
	readonly rpcEvents: readonly RpcFrame[];
	readonly toolResults: readonly ToolExecution[] | undefined;
	readonly ternReplies: readonly TernReply[];
	readonly stderr: string;
};

function shellWord(word: string): string {
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

function launcherScript(files: TernRunFiles, cwd: string, agentDir: string, omp: string, args: readonly string[]): string {
	return [
		"#!/bin/sh",
		`echo $$ > ${shellWord(files.pid)}`,
		`cd ${shellWord(cwd)} || exit 97`,
		`unset ${STRIPPED_ENV.join(" ")}`,
		`PI_CODING_AGENT_DIR=${shellWord(agentDir)}`,
		`OMP_DAEMON_DIR=${shellWord(path.join(agentDir, "daemon"))}`,
		"export PI_CODING_AGENT_DIR OMP_DAEMON_DIR",
		`exec ${[omp, ...args, "--hide-thinking"].map(shellWord).join(" ")}`,
		"",
	].join("\n");
}

type TernRunFiles = { readonly launcher: string; readonly pid: string; readonly exit: string };

function exitMarkers(scenarioId: string): { readonly typed: string; readonly shown: string } {
	return { typed: `omp-harness-${scenarioId}-$((40+2))-exited`, shown: `omp-harness-${scenarioId}-42-exited` };
}

function failedSteps(scenario: string, outcome: TernFileOutcome): HostDiagnostic[] {
	if (outcome.ok) return [];
	return [
		{
			kind: "tern-step-failed",
			scenario,
			command: outcome.failed?.command ?? "(none)",
			error: outcome.failed === undefined ? outcome.output : JSON.stringify(outcome.failed.reply),
		},
	];
}

type TernSegment = { readonly kind: "file"; readonly lines: readonly string[] } | { readonly kind: "query"; readonly selector: string };

function ternSegments(setup: readonly string[], steps: readonly TernStep[]): TernSegment[] {
	const segments: TernSegment[] = [];
	let lines = [...setup];
	for (const step of steps) {
		if (step.kind !== "tree") {
			lines.push(ternLine(step));
			continue;
		}
		if (lines.length > 0) segments.push({ kind: "file", lines });
		lines = [];
		segments.push({ kind: "query", selector: step.selector });
	}
	if (lines.length > 0) segments.push({ kind: "file", lines });
	return segments;
}

async function runTernSegments(suite: TernSuite, spec: TernScenarioSpec, setup: readonly string[]): Promise<TernFileOutcome> {
	const replies: TernReply[] = [];
	for (const [index, segment] of ternSegments(setup, spec.ternSteps).entries()) {
		if (segment.kind === "query") {
			const reply = await suite.query({ kind: "tree", selector: segment.selector });
			replies.push(reply);
			if (reply.reply.ok !== true) return { ok: false, replies, failed: reply, exitCode: 1, output: "" };
			continue;
		}
		const outcome = await suite.runFile(`${spec.id}-steps-${index}`, segment.lines);
		replies.push(...outcome.replies);
		if (!outcome.ok) return { ...outcome, replies };
	}
	return { ok: true, replies };
}

async function readNumber(file: string): Promise<number | undefined> {
	const text = await readFile(file, "utf8").catch(() => "");
	const value = Number.parseInt(text.trim(), 10);
	return Number.isFinite(value) ? value : undefined;
}

async function runInTern(
	spec: TernScenarioSpec,
	suite: TernSuite,
	omp: string,
	args: readonly string[],
	agentDir: string,
	cwd: string,
): Promise<HostRun> {
	const files: TernRunFiles = {
		launcher: path.join(agentDir, "launch.sh"),
		pid: path.join(agentDir, "omp.pid"),
		exit: path.join(agentDir, "omp.exit"),
	};
	await writeFile(files.launcher, launcherScript(files, cwd, agentDir, omp, args));
	const days = [new Date()];
	const marker = exitMarkers(spec.id);
	const steps = await runTernSegments(suite, spec, [
		"size 1120 760 1",
		"ready",
		`run "sh ${files.launcher}; echo $? > ${files.exit}; echo ${marker.typed}"`,
	]);
	const exit = await suite.runFile(`${spec.id}-exit`, ["key Escape", "wait 100", 'type "/exit"', "key Enter", `expect "${marker.shown}"`]);
	const pid = await readNumber(files.pid);
	const exitCode = (await readNumber(files.exit)) ?? null;
	const diagnostics: HostDiagnostic[] = [...failedSteps(`${spec.id}-steps`, steps), ...failedSteps(`${spec.id}-exit`, exit)];
	if (exitCode === null && pid !== undefined) {
		process.kill(pid, "SIGKILL");
		diagnostics.push({ kind: "exit", code: null, forced: true });
	} else if (exitCode !== 0) diagnostics.push({ kind: "exit", code: exitCode, forced: false });
	days.push(new Date());
	return {
		exitCode,
		pid,
		days,
		diagnostics,
		rpcEvents: [],
		toolResults: undefined,
		ternReplies: [...steps.replies, ...exit.replies],
		stderr: "",
	};
}

async function runOverRpc(
	spec: RpcScenarioSpec,
	options: RunOptions,
	omp: string,
	agentDir: string,
	cwd: string,
	served: StepHost["served"],
): Promise<HostRun> {
	const args = ["--mode", "rpc", ...ompArgs(spec, options)];
	const days = [new Date()];
	const child = Bun.spawn([omp, ...args], {
		cwd,
		env: childEnv(agentDir, options.env ?? {}),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	const channel = openChannel(child.stdout, (line) => {
		child.stdin.write(line);
		child.stdin.flush();
	});
	const timeoutMs = spec.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
	const diagnostics: HostDiagnostic[] = [];
	const ready = await channel.wait((frame) => frame.type === "ready", timeoutMs);
	if (ready === undefined) diagnostics.push({ kind: "step-timeout", step: -1, waitingFor: "ready" });
	else {
		for (const [index, step] of spec.driverSteps.entries()) {
			const failures = await runStep({ channel, served }, step, index, timeoutMs);
			diagnostics.push(...failures);
			if (failures.some((failure) => failure.kind === "step-timeout")) break;
		}
	}
	child.stdin.end();
	const expiry = Promise.withResolvers<undefined>();
	const grace = setTimeout(() => expiry.resolve(undefined), EXIT_GRACE_MS);
	const exited = await Promise.race([child.exited, expiry.promise]);
	clearTimeout(grace);
	if (exited === undefined) child.kill("SIGKILL");
	const exitCode = exited ?? (await child.exited);
	days.push(new Date());
	if (exited === undefined || exitCode !== 0) diagnostics.push({ kind: "exit", code: exitCode, forced: exited === undefined });
	return {
		exitCode,
		pid: child.pid,
		days,
		diagnostics: [...channel.diagnostics, ...diagnostics],
		rpcEvents: channel.frames,
		toolResults: toolExecutions(channel.frames),
		ternReplies: [],
		stderr: await stderr,
	};
}
