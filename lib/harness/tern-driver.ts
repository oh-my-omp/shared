import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { TernStep } from "./scenario.ts";

export type TernReply = { readonly command: string; readonly reply: Readonly<Record<string, unknown>> };

export type TernFileOutcome =
	| { readonly ok: true; readonly replies: readonly TernReply[] }
	| {
			readonly ok: false;
			readonly replies: readonly TernReply[];
			readonly failed: TernReply | undefined;
			readonly exitCode: number;
			readonly output: string;
	  };

export type TernExit = { readonly code: number | null; readonly forced: boolean };

export type TernQuery = Extract<TernStep, { readonly kind: "tree" }>;

export type TernAction = Exclude<TernStep, TernQuery>;

export type TernSuite = {
	readonly dir: string;
	readonly control: string;
	readonly shots: string;
	runFile(name: string, lines: readonly string[]): Promise<TernFileOutcome>;
	query(query: TernQuery): Promise<TernReply>;
	quit(): Promise<TernExit>;
};

export type TernSuiteOptions = {
	readonly tern?: string;
	readonly readyTimeoutMs?: number;
	readonly keepShots?: boolean;
};

const TEMP_ROOT = "/tmp";
const ISOLATING_ENV = ["TERN_CONFIG_DIR", "TERN_DAEMON_SOCKET"] as const;
const READY_TIMEOUT_MS = 10_000;
const QUIT_GRACE_MS = 10_000;
const FILE_NAME = /^[A-Za-z0-9_.-]+$/;

export class TernLineError extends Error {
	constructor(step: TernStep, reason: string) {
		super(`tern step ${JSON.stringify(step)} cannot be written as a scenario line: ${reason}`);
		this.name = "TernLineError";
	}
}

function quoted(step: TernStep, text: string): string {
	if (text.includes('"')) throw new TernLineError(step, "the text holds a double quote");
	if (/[\r\n]/.test(text)) throw new TernLineError(step, "the text holds a line break");
	return `"${text}"`;
}

function bare(step: TernStep, text: string): string {
	if (/[\r\n]/.test(text) || text.trim() === "") throw new TernLineError(step, "the argument is empty or spans lines");
	return text;
}

export function ternLine(step: TernAction): string {
	switch (step.kind) {
		case "type":
			return `type ${quoted(step, step.text)}`;
		case "key":
			return `key ${bare(step, step.combo)}`;
		case "click":
			return `click ${bare(step, step.selector)}`;
		case "surface":
			return `plugins expect ${quoted(step, step.text)}`;
		case "wait":
			return `wait ${Math.max(0, Math.round(step.ms))}`;
		case "shot":
			if (!FILE_NAME.test(step.name)) throw new TernLineError(step, "shot names match [A-Za-z0-9_.-]+");
			return `shot ${step.name}`;
	}
}

function parseReply(lines: readonly string[]): Readonly<Record<string, unknown>> {
	const text = lines.join("\n");
	try {
		const parsed: unknown = JSON.parse(text);
		if (isRecord(parsed)) return parsed;
	} catch {}
	return { ok: false, error: `unparsable ctl reply: ${text.slice(0, 400)}` };
}

export function parseTernTranscript(output: string, commands: readonly string[]): readonly TernReply[] {
	const replies: TernReply[] = [];
	const lines = output.split("\n");
	let at = 0;
	for (const [index, command] of commands.entries()) {
		const start = lines.indexOf(`> ${command}`, at);
		if (start < 0) break;
		const next = commands[index + 1];
		const found = next === undefined ? -1 : lines.indexOf(`> ${next}`, start + 1);
		const end = found < 0 ? lines.length : found;
		const body = lines.slice(start + 1, end);
		while (body.length > 0 && body.at(-1)?.trim() === "") body.pop();
		const first = body[0];
		if (first?.startsWith("< ")) replies.push({ command, reply: parseReply([first.slice(2), ...body.slice(1)]) });
		at = end;
	}
	return replies;
}

function assertNormalConfig(): void {
	for (const key of ISOLATING_ENV) {
		const value = process.env[key];
		if (value !== undefined && path.resolve(value).startsWith(`${TEMP_ROOT}/`)) {
			throw new Error(`startTernSuite: ${key}=${value} isolates Tern config under ${TEMP_ROOT}; run on the normal configuration`);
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

export async function startTernSuite(options: TernSuiteOptions = {}): Promise<TernSuite> {
	assertNormalConfig();
	const tern = options.tern ?? Bun.which("tern");
	if (tern === null || tern === undefined) throw new Error("startTernSuite: tern is not on PATH");
	const dir = await mkdtemp(path.join(TEMP_ROOT, "tern-e2e-"));
	const control = path.join(dir, "ctl.sock");
	const shots = path.join(dir, "shots");
	await mkdir(shots);
	const serve = Bun.spawn([tern, "serve", "--control", control, "--out", shots], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const serveOutput = Promise.all([new Response(serve.stdout).text(), new Response(serve.stderr).text()]).then((parts) => parts.join(""));
	if (!(await waitForSocket(control, serve.exited, options.readyTimeoutMs ?? READY_TIMEOUT_MS))) {
		serve.kill("SIGKILL");
		await serve.exited;
		await rm(dir, { recursive: true, force: true });
		throw new Error(`startTernSuite: tern serve did not open ${control}: ${await serveOutput}`);
	}
	const ctl = (args: readonly string[]) =>
		Bun.spawn([tern, "ctl", "--control", control, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	return {
		dir,
		control,
		shots,
		async runFile(name, lines) {
			if (!FILE_NAME.test(name)) throw new Error(`tern scenario name ${name} must match [A-Za-z0-9_.-]+`);
			const file = path.join(dir, `${name}.txt`);
			await writeFile(file, `${lines.join("\n")}\n`);
			const child = ctl(["--file", file]);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			const replies = parseTernTranscript(
				stdout,
				lines.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#")),
			);
			if (exitCode === 0 && replies.every((entry) => entry.reply.ok === true)) return { ok: true, replies };
			return {
				ok: false,
				replies,
				failed: replies.find((entry) => entry.reply.ok !== true),
				exitCode,
				output: `${stdout}${stderr}`.slice(-4000),
			};
		},
		async query(query) {
			const command = `${query.kind} ${bare(query, query.selector)}`;
			const child = ctl([query.kind, query.selector]);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			const reply = parseReply(stdout.trimEnd().split("\n"));
			return exitCode === 0 ? { command, reply } : { command, reply: { ok: false, error: `${stdout}${stderr}`.slice(-2000) } };
		},
		async quit() {
			const child = ctl(["quit"]);
			await child.exited;
			const expiry = Promise.withResolvers<undefined>();
			const grace = setTimeout(() => expiry.resolve(undefined), QUIT_GRACE_MS);
			const exited = await Promise.race([serve.exited, expiry.promise]);
			clearTimeout(grace);
			if (exited === undefined) serve.kill("SIGKILL");
			const code = exited ?? (await serve.exited);
			await serveOutput;
			if (options.keepShots !== true) await rm(dir, { recursive: true, force: true });
			return { code, forced: exited === undefined };
		},
	};
}
