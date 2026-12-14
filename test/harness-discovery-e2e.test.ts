import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { isRecord } from "@oh-my-pi/pi-utils";
import { HARNESS_PROVIDER, prepareAgentDir, type RpcFrame } from "../lib/harness/omp-runner.ts";
import { HARNESS_MODEL_ID, type HarnessProvider, startHarnessProvider } from "../lib/harness/provider-server.ts";
import type { RpcScenarioSpec } from "../lib/harness/scenario.ts";
import { buildConfigJson, buildModelsYaml, defaultModelRef } from "../lib/ui-e2e/provider.ts";
import type { UiE2eScenario } from "../src/ui-e2e.ts";

const REAL_OMP_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 30_000;
const REPLY_DEADLINE_MS = 30_000;
const FAST_REPLY_MS = 5_000;
const EXIT_GRACE_MS = 10_000;
const DAEMON_IDLE_GRACE_MS = "200";
const DAEMON_EXIT_DEADLINE_MS = 15_000;
const DAEMON_POLL_MS = 50;
const DAEMON_WORKER_ARG = "__omp_worker_daemon";
const TEMP_ROOT = "/tmp";
const HARNESS_MODEL_REF = `${HARNESS_PROVIDER}/${HARNESS_MODEL_ID}`;
const CODEX_VERSION_LOOKUP_HOST = "registry.npmjs.org";
const PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] as const;
const NO_PROXY_VARIABLES = ["NO_PROXY", "no_proxy"] as const;
const DIRECT_HOSTS = "127.0.0.1,localhost";
const LIST_ID = "list-models";

const UI_E2E_SCENARIO: UiE2eScenario = {
	id: "discovery-off",
	covers: [],
	provider: { kind: "by-model", turns: {} },
	steps: [],
	activationMarkers: ["ok"],
};

const AvailableModelsReply = z.object({
	success: z.literal(true),
	data: z.object({ models: z.array(z.object({ provider: z.string(), id: z.string() })) }),
});

type ProxyBehavior = "hang" | "refuse";

type Proxy = {
	readonly url: string;
	readonly hosts: () => readonly string[];
	readonly stop: () => void;
};

type Endpoint = {
	readonly url: string;
	readonly requests: () => readonly string[];
	readonly stop: () => void;
};

type Observation = {
	readonly models: readonly string[];
	readonly replyMs: number | undefined;
	readonly discoveryHosts: readonly string[];
	readonly endpointRequests: readonly string[];
	readonly reportedLogLines: readonly string[];
	readonly exitCode: number;
};

type FrameTest = (frame: RpcFrame) => boolean;

type AwaitFrame = (test: FrameTest, timeoutMs: number) => Promise<RpcFrame | undefined>;

let provider: HarnessProvider | undefined;
const owned: string[] = [];

function harness(): HarnessProvider {
	if (provider === undefined) throw new Error("discovery e2e setup did not finish");
	return provider;
}

function proxiedHost(requestLine: string): string | undefined {
	const [method, target] = requestLine.split(" ");
	if (target === undefined) return undefined;
	const absolute = method === "CONNECT" ? `https://${target}` : target;
	return URL.canParse(absolute) ? new URL(absolute).hostname : undefined;
}

function startProxy(behavior: ProxyBehavior): Proxy {
	const requested: string[] = [];
	const server = Bun.listen<{ buffered: string; seen: boolean }>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				socket.data = { buffered: "", seen: false };
			},
			data(socket, chunk) {
				if (socket.data.seen) return;
				socket.data.buffered += chunk.toString("utf8");
				const end = socket.data.buffered.indexOf("\r\n");
				if (end < 0) return;
				socket.data.seen = true;
				const host = proxiedHost(socket.data.buffered.slice(0, end));
				if (host !== undefined) requested.push(host);
				if (behavior === "refuse") {
					socket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
					socket.end();
				}
			},
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, hosts: () => [...requested], stop: () => server.stop(true) };
}

function startNotFoundEndpoint(): Endpoint {
	const requested: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			requested.push(`${request.method} ${new URL(request.url).pathname}`);
			return new Response("not found", { status: 404 });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, requests: () => [...requested], stop: () => void server.stop(true) };
}

function childEnv(home: string, agentDir: string, proxyUrl: string, endpointUrl: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		OLLAMA_BASE_URL: endpointUrl,
		...Object.fromEntries(PROXY_VARIABLES.map((name) => [name, proxyUrl])),
		...Object.fromEntries(NO_PROXY_VARIABLES.map((name) => [name, DIRECT_HOSTS])),
		PI_CODING_AGENT_DIR: agentDir,
		OMP_DAEMON_DIR: path.join(agentDir, "daemon"),
		OMP_DAEMON_IDLE_GRACE_MS: DAEMON_IDLE_GRACE_MS,
	};
}

async function ownedDaemons(agentDir: string): Promise<number[]> {
	const listing = await new Response(Bun.spawn(["ps", "eww", "-Ao", "pid=,command="], { stdout: "pipe" }).stdout).text();
	const marker = `OMP_DAEMON_DIR=${path.join(agentDir, "daemon")}`;
	return listing
		.split("\n")
		.filter((line) => line.includes(DAEMON_WORKER_ARG) && line.includes(marker))
		.map((line) => Number.parseInt(line.trim(), 10));
}

async function settleDaemons(agentDir: string): Promise<void> {
	const deadline = performance.now() + DAEMON_EXIT_DEADLINE_MS;
	for (let pids = await ownedDaemons(agentDir); pids.length > 0; pids = await ownedDaemons(agentDir)) {
		if (performance.now() >= deadline) {
			for (const pid of pids) process.kill(pid, "SIGKILL");
			return;
		}
		await Bun.sleep(DAEMON_POLL_MS);
	}
}

function frameAwaiter(stdout: ReadableStream<Uint8Array>): AwaitFrame {
	const seen: RpcFrame[] = [];
	const waiting = new Set<{ readonly test: FrameTest; readonly resolve: (frame: RpcFrame) => void }>();
	const accept = (line: string): void => {
		if (!line.startsWith("{")) return;
		const parsed: unknown = JSON.parse(line);
		if (!isRecord(parsed)) return;
		seen.push(parsed);
		for (const waiter of waiting) {
			if (!waiter.test(parsed)) continue;
			waiting.delete(waiter);
			waiter.resolve(parsed);
		}
	};
	void (async () => {
		const decoder = new TextDecoder();
		let buffered = "";
		for await (const chunk of stdout) {
			buffered += decoder.decode(chunk, { stream: true });
			for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
				accept(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
			}
		}
	})();
	return (test, timeoutMs) => {
		const found = seen.find(test);
		if (found !== undefined) return Promise.resolve(found);
		const { promise, resolve } = Promise.withResolvers<RpcFrame | undefined>();
		const waiter = { test, resolve };
		waiting.add(waiter);
		const timer = setTimeout(() => {
			waiting.delete(waiter);
			resolve(undefined);
		}, timeoutMs);
		return promise.finally(() => clearTimeout(timer));
	};
}

async function reportedLogLines(home: string): Promise<string[]> {
	const dir = path.join(home, ".omp", "logs");
	const files = (await readdir(dir)).filter((name) => name.endsWith(".log"));
	if (files.length === 0) throw new Error(`omp wrote no log under ${dir}`);
	const lines: string[] = [];
	for (const file of files) {
		for (const line of (await readFile(path.join(dir, file), "utf8")).split("\n")) {
			if (line.trim() === "") continue;
			const record: unknown = JSON.parse(line);
			if (isRecord(record) && (record.level === "warn" || record.level === "error")) lines.push(line);
		}
	}
	return lines;
}

async function observe(agentDir: string, model: string, behavior: ProxyBehavior): Promise<Observation> {
	const omp = Bun.which("omp");
	if (omp === null) throw new Error("omp is not on PATH");
	const home = await mkdtemp(path.join(TEMP_ROOT, "omomp-discovery-home-"));
	const cwd = await mkdtemp(path.join(TEMP_ROOT, "omomp-discovery-cwd-"));
	const proxy = startProxy(behavior);
	const endpoint = startNotFoundEndpoint();
	const child = Bun.spawn([omp, "--mode", "rpc", "--no-extensions", "--no-title", "--no-session", "--model", model], {
		cwd,
		env: childEnv(home, agentDir, proxy.url, endpoint.url),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	try {
		const next = frameAwaiter(child.stdout);
		if ((await next((frame) => frame.type === "ready", READY_TIMEOUT_MS)) === undefined) throw new Error("omp never became ready");
		const asked = performance.now();
		child.stdin.write(`${JSON.stringify({ id: LIST_ID, type: "get_available_models" })}\n`);
		child.stdin.flush();
		const reply = await next((frame) => frame.type === "response" && frame.id === LIST_ID, REPLY_DEADLINE_MS);
		const replyMs = reply === undefined ? undefined : Math.round(performance.now() - asked);
		const parsed = reply === undefined ? undefined : AvailableModelsReply.safeParse(reply);
		if (parsed !== undefined && !parsed.success) throw new Error(`get_available_models was rejected: ${JSON.stringify(reply)}`);
		child.stdin.end();
		const expiry = Promise.withResolvers<undefined>();
		const grace = setTimeout(() => expiry.resolve(undefined), EXIT_GRACE_MS);
		const exited = await Promise.race([child.exited, expiry.promise]);
		clearTimeout(grace);
		if (exited === undefined) child.kill("SIGKILL");
		const exitCode = exited ?? (await child.exited);
		await stderr;
		await settleDaemons(agentDir);
		const hosts = new Set(proxy.hosts());
		hosts.delete(CODEX_VERSION_LOOKUP_HOST);
		return {
			models: parsed?.data.data.models.map((entry) => `${entry.provider}/${entry.id}`) ?? [],
			replyMs,
			discoveryHosts: [...hosts].sort(),
			endpointRequests: endpoint.requests(),
			reportedLogLines: await reportedLogLines(home),
			exitCode,
		};
	} finally {
		child.kill("SIGKILL");
		proxy.stop();
		endpoint.stop();
		await Promise.all([rm(home, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]);
	}
}

function laneSpec(id: string): RpcScenarioSpec {
	return { id, api: "openai-completions", extensions: [], rules: [], driverSteps: [] };
}

async function inLane<T>(id: string, use: (spec: RpcScenarioSpec) => Promise<T>): Promise<T> {
	const spec = laneSpec(id);
	harness().open(spec);
	try {
		return await use(spec);
	} finally {
		harness().close(id);
	}
}

async function harnessAgentDir(spec: RpcScenarioSpec): Promise<string> {
	const agentDir = await prepareAgentDir(harness(), spec);
	owned.push(agentDir);
	return agentDir;
}

async function dropDisabledProviders(agentDir: string): Promise<void> {
	const file = path.join(agentDir, "config.yml");
	const config: unknown = JSON.parse(await readFile(file, "utf8"));
	if (!isRecord(config)) throw new Error("harness config.yml is not an object");
	const kept = Object.fromEntries(Object.entries(config).filter(([key]) => key !== "disabledProviders"));
	await writeFile(file, `${JSON.stringify(kept, null, 2)}\n`);
}

async function uiE2eAgentDir(baseUrl: string): Promise<string> {
	const agentDir = await mkdtemp(path.join(TEMP_ROOT, "omomp-discovery-ui-e2e-"));
	owned.push(agentDir);
	await writeFile(path.join(agentDir, "models.yml"), buildModelsYaml(baseUrl, []));
	await writeFile(path.join(agentDir, "config.yml"), buildConfigJson(UI_E2E_SCENARIO));
	return agentDir;
}

function expectQuietDiscovery(seen: Observation, model: string): void {
	console.info(
		JSON.stringify({
			model,
			replyMs: seen.replyMs,
			discoveryHosts: seen.discoveryHosts,
			endpointRequests: seen.endpointRequests,
			exitCode: seen.exitCode,
		}),
	);
	expect(seen.discoveryHosts).toEqual([]);
	expect(seen.endpointRequests).toEqual([]);
	expect(seen.reportedLogLines).toEqual([]);
	expect(seen.models).toContain(model);
	expect(seen.replyMs ?? Number.POSITIVE_INFINITY).toBeLessThan(FAST_REPLY_MS);
	expect(seen.exitCode).toBe(0);
}

beforeAll(() => {
	provider = startHarnessProvider();
});

afterAll(async () => {
	await Promise.all(owned.map((dir) => rm(dir, { recursive: true, force: true })));
	await provider?.stop();
});

describe("omp children configured by the harness skip built-in provider discovery (real omp --mode rpc, hanging proxy, private 404 catalog)", () => {
	test(
		"harness agentDir: no built-in provider catalog is requested, the harness model lists at once and nothing warns",
		async () => {
			const seen = await inLane("discovery-harness", async (spec) => observe(await harnessAgentDir(spec), HARNESS_MODEL_REF, "hang"));
			expectQuietDiscovery(seen, HARNESS_MODEL_REF);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"ui-e2e agentDir: buildConfigJson keeps omp from requesting any built-in provider catalog",
		async () => {
			const model = defaultModelRef(UI_E2E_SCENARIO);
			const seen = await inLane("discovery-ui-e2e", async (spec) =>
				observe(await uiE2eAgentDir(harness().baseUrl(spec.id, spec.api)), model, "hang"),
			);
			expectQuietDiscovery(seen, model);
		},
		REAL_OMP_TIMEOUT_MS,
	);

	test(
		"calibration: the same harness agentDir without disabledProviders makes omp query provider catalogs and warn",
		async () => {
			const seen = await inLane("discovery-control", async (spec) => {
				const agentDir = await harnessAgentDir(spec);
				await dropDisabledProviders(agentDir);
				return observe(agentDir, HARNESS_MODEL_REF, "refuse");
			});
			console.info(
				JSON.stringify({
					replyMs: seen.replyMs,
					discoveryHosts: seen.discoveryHosts,
					endpointRequests: seen.endpointRequests,
					reportedLogLines: seen.reportedLogLines.length,
				}),
			);
			expect(seen.discoveryHosts).not.toEqual([]);
			expect(seen.endpointRequests).not.toEqual([]);
			expect(seen.reportedLogLines).not.toEqual([]);
			expect(seen.models).toContain(HARNESS_MODEL_REF);
		},
		REAL_OMP_TIMEOUT_MS,
	);
});
