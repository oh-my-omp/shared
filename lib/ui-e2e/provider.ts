import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { UiE2eModel, UiE2eProviderScript, UiE2eRequest, UiE2eScenario, UiE2eTurn } from "../../src/ui-e2e.ts";
import { DISCOVERY_DISABLED_PROVIDERS } from "../omp-discovery.ts";

export const UI_E2E_PROVIDER = "scripted";
export const OBSERVE_ENV = "OMOMP_UI_E2E_OBSERVE_URL";

const OBSERVE_PATH = "/observe";
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const UNSCRIPTED_TEXT = "ok";

const CompletionRequestSchema = z.object({
	model: z.string(),
	stream: z.boolean().optional(),
	messages: z.array(z.unknown()),
	tools: z.array(z.unknown()).optional(),
});

const ToolNameSchema = z.object({ function: z.object({ name: z.string() }) });

export type UiE2eProviderHooks = {
	readonly onRequest?: (request: UiE2eRequest, reply: UiE2eTurn | undefined) => void;
	readonly onObservation?: (record: unknown) => void;
};

export type UiE2eServer = {
	readonly baseUrl: string;
	readonly observeUrl: string;
	readonly requests: readonly UiE2eRequest[];
	readonly observations: readonly unknown[];
	waitForObservation(predicate: (record: unknown) => boolean, timeoutMs: number): Promise<boolean>;
	stop(): Promise<void>;
};

function streamOf(model: string, turn: UiE2eTurn, prefix: string): string {
	const chunk = (delta: Readonly<Record<string, unknown>>, finish: "tool_calls" | "stop" | null) => ({
		id: `chatcmpl-${prefix}`,
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	});
	const calls = turn.calls ?? [];
	const chunks: Record<string, unknown>[] = [chunk({ role: "assistant", content: "" }, null)];
	if (turn.thinking !== undefined && turn.thinking !== "") chunks.push(chunk({ reasoning_content: turn.thinking }, null));
	if (turn.text !== undefined && turn.text !== "") chunks.push(chunk({ content: turn.text }, null));
	for (const [index, call] of calls.entries()) {
		chunks.push(
			chunk(
				{
					tool_calls: [
						{
							index,
							id: `${prefix}_${index}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.arguments) },
						},
					],
				},
				null,
			),
		);
	}
	chunks.push({ ...chunk({}, calls.length > 0 ? "tool_calls" : "stop"), usage: USAGE });
	return `${chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`;
}

function completionOf(model: string, turn: UiE2eTurn, prefix: string): Record<string, unknown> {
	const calls = (turn.calls ?? []).map((call, index) => ({
		id: `${prefix}_${index}`,
		type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.arguments) },
	}));
	return {
		id: `chatcmpl-${prefix}`,
		object: "chat.completion",
		created: 0,
		model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: turn.text ?? "",
					...(turn.thinking === undefined ? {} : { reasoning_content: turn.thinking }),
					...(calls.length > 0 ? { tool_calls: calls } : {}),
				},
				finish_reason: calls.length > 0 ? "tool_calls" : "stop",
			},
		],
		usage: USAGE,
	};
}

function pickTurn(script: UiE2eProviderScript, queues: Map<string, UiE2eTurn[]>, request: UiE2eRequest): UiE2eTurn | undefined {
	switch (script.kind) {
		case "by-model":
			return queues.get(request.model)?.shift();
		case "dynamic":
			return script.reply(request);
	}
}

export function startUiE2eProvider(script: UiE2eProviderScript, hooks: UiE2eProviderHooks = {}): UiE2eServer {
	const queues = new Map<string, UiE2eTurn[]>(
		script.kind === "by-model" ? Object.entries(script.turns).map(([model, turns]) => [model, [...turns]]) : [],
	);
	const requests: UiE2eRequest[] = [];
	const observations: unknown[] = [];
	const watchers = new Set<() => void>();
	const notify = (): void => {
		for (const watcher of [...watchers]) watcher();
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			if (request.method !== "POST") return new Response("not served", { status: 404 });
			const body = await request.text();
			if (pathname === OBSERVE_PATH) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(body);
				} catch {
					parsed = { raw: body };
				}
				observations.push(parsed);
				hooks.onObservation?.(parsed);
				notify();
				return new Response(null, { status: 204 });
			}
			if (!pathname.endsWith("/chat/completions")) return new Response("not served", { status: 404 });
			const parsed = CompletionRequestSchema.safeParse(JSON.parse(body));
			if (!parsed.success) return Response.json({ error: { message: parsed.error.message } }, { status: 400 });
			const tools = parsed.data.tools ?? [];
			const served: UiE2eRequest = {
				index: requests.length + 1,
				model: parsed.data.model,
				stream: parsed.data.stream === true,
				messages: parsed.data.messages,
				tools,
				toolNames: tools.flatMap((tool) => {
					const named = ToolNameSchema.safeParse(tool);
					return named.success ? [named.data.function.name] : [];
				}),
				body,
			};
			requests.push(served);
			const turn = pickTurn(script, queues, served);
			hooks.onRequest?.(served, turn);
			const answer = turn ?? { text: UNSCRIPTED_TEXT };
			const prefix = `call_${served.index}`;
			if (!served.stream) return Response.json(completionOf(served.model, answer, prefix));
			return new Response(streamOf(served.model, answer, prefix), {
				headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
			});
		},
	});
	const origin = `http://127.0.0.1:${server.port}`;
	return {
		baseUrl: `${origin}/v1`,
		observeUrl: `${origin}${OBSERVE_PATH}`,
		requests,
		observations,
		waitForObservation(predicate, timeoutMs) {
			if (observations.some(predicate)) return Promise.resolve(true);
			const { promise, resolve } = Promise.withResolvers<boolean>();
			const check = (): void => {
				if (!observations.some(predicate)) return;
				clearTimeout(timer);
				watchers.delete(check);
				resolve(true);
			};
			const timer = setTimeout(() => {
				watchers.delete(check);
				resolve(false);
			}, timeoutMs);
			watchers.add(check);
			return promise;
		},
		stop: () => server.stop(true),
	};
}

export function buildModelsYaml(baseUrl: string, models: readonly UiE2eModel[]): string {
	const entries = models.length > 0 ? models : [{ id: "main", reasoning: true }];
	return `${JSON.stringify(
		{
			providers: {
				[UI_E2E_PROVIDER]: {
					baseUrl,
					api: "openai-completions",
					auth: "none",
					authHeader: false,
					models: entries.map((model) => ({
						id: model.id,
						name: model.id,
						reasoning: model.reasoning ?? false,
						input: ["text"],
						contextWindow: 200_000,
						maxTokens: 8_192,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: "openai" },
					})),
				},
			},
		},
		null,
		2,
	)}\n`;
}

export function buildConfigJson(scenario: UiE2eScenario): string {
	const existingAuth = isRecord(scenario.config?.auth) ? scenario.config.auth : {};
	return `${JSON.stringify(
		{
			skills: { enabled: false },
			startup: { showSplash: false, setupWizard: false },
			spelling: { autocomplete: "off" },
			composer: { predictions: false },
			models: { noSpotlight: true },
			disabledProviders: DISCOVERY_DISABLED_PROVIDERS,
			...scenario.config,
			auth: { encrypt: false, ...existingAuth },
		},
		null,
		2,
	)}\n`;
}

export function defaultModelRef(scenario: UiE2eScenario): string {
	if (scenario.model !== undefined) return scenario.model;
	const first = scenario.models?.[0]?.id ?? "main";
	return `${UI_E2E_PROVIDER}/${first}`;
}

export function resolveOmpBinary(repoRoot: string, sharedRoot: string, override?: string): string {
	if (override !== undefined) return path.resolve(override);
	const onPath = Bun.which("omp");
	if (onPath !== null) return onPath;
	for (const candidate of [path.join(repoRoot, "node_modules", ".bin", "omp"), path.join(sharedRoot, "node_modules", ".bin", "omp")]) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error("ui-e2e: omp binary not found on PATH or in node_modules/.bin/omp");
}

const ManifestSchema = z.object({ omp: z.object({ extensions: z.array(z.string()).optional() }).optional() });

export async function resolveScenarioExtensions(repoRoot: string, scenario: UiE2eScenario): Promise<readonly string[]> {
	if (scenario.extensions !== undefined) {
		return scenario.extensions.map((entry) => path.resolve(repoRoot, entry));
	}
	const manifestFile = path.join(repoRoot, "package.json");
	if (!existsSync(manifestFile)) return [];
	const parsed = ManifestSchema.safeParse(JSON.parse(await readFile(manifestFile, "utf8")));
	if (!parsed.success) return [];
	return (parsed.data.omp?.extensions ?? []).map((entry) => path.resolve(repoRoot, entry));
}

function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export async function readHostErrorLogs(homeDir: string, pid: number, days: readonly Date[]): Promise<readonly string[]> {
	const errors: string[] = [];
	for (const day of new Set(days.map(localDay))) {
		const file = path.join(homeDir, ".omp", "logs", `omp.${day}.${pid}.log`);
		const text = await readFile(file, "utf8").catch(() => "");
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			try {
				const record: unknown = JSON.parse(line);
				if (isRecord(record) && record.level === "error") {
					errors.push(`${String(record.message ?? "")} ${line}`.trim());
				}
			} catch {}
		}
	}
	return errors;
}

export async function persistOmpLogs(homeDir: string, targetFile: string): Promise<string | undefined> {
	const logsDir = path.join(homeDir, ".omp", "logs");
	if (!existsSync(logsDir)) return undefined;
	const entries = (await readdir(logsDir).catch(() => [])).filter((name) => name.endsWith(".log")).sort();
	if (entries.length === 0) return undefined;
	const parts: string[] = [];
	for (const name of entries) {
		const content = await readFile(path.join(logsDir, name), "utf8").catch(() => "");
		if (content.length > 0) parts.push(`=== ${name} ===\n${content}`);
	}
	if (parts.length === 0) return undefined;
	await mkdir(path.dirname(targetFile), { recursive: true });
	await writeFile(targetFile, parts.join("\n"));
	return targetFile;
}

export function isSessionStart(record: unknown): boolean {
	return isRecord(record) && record.event === "session_start";
}
