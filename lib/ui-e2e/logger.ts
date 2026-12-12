import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type E2eLogger = {
	readonly logDir: string;
	readonly runLogFile: string;
	info(scope: string, message: string): void;
	warn(scope: string, message: string): void;
	error(scope: string, message: string): void;
	child(scope: string): ScopedLogger;
};

export type ScopedLogger = {
	info(message: string): void;
	warn(message: string): void;
	error(message: string): void;
};

function timestamp(startedMs: number): string {
	const elapsed = Math.round(performance.now() - startedMs);
	const now = new Date();
	const hh = String(now.getHours()).padStart(2, "0");
	const mm = String(now.getMinutes()).padStart(2, "0");
	const ss = String(now.getSeconds()).padStart(2, "0");
	const ms = String(now.getMilliseconds()).padStart(3, "0");
	return `${hh}:${mm}:${ss}.${ms} +${String(elapsed).padStart(5, " ")}ms`;
}

export function createE2eLogger(logDir: string, options: { readonly quiet?: boolean } = {}): E2eLogger {
	const resolvedDir = path.resolve(logDir);
	mkdirSync(resolvedDir, { recursive: true });
	const runLogFile = path.join(resolvedDir, "run.log");
	const startedMs = performance.now();
	const quiet = options.quiet === true;

	const emit = (level: "INFO" | "WARN" | "ERR ", scope: string, message: string): void => {
		const prefix = `[${timestamp(startedMs)}] [${level}] [${scope}]`;
		const lines = message.split("\n");
		const formatted = lines.map((line, index) => (index === 0 ? `${prefix} ${line}` : `${" ".repeat(prefix.length)} ${line}`)).join("\n");
		appendFileSync(runLogFile, `${formatted}\n`);
		if (!quiet) {
			if (level === "ERR " || level === "WARN") process.stderr.write(`${formatted}\n`);
			else process.stdout.write(`${formatted}\n`);
		}
	};

	const logger: E2eLogger = {
		logDir: resolvedDir,
		runLogFile,
		info: (scope, message) => emit("INFO", scope, message),
		warn: (scope, message) => emit("WARN", scope, message),
		error: (scope, message) => emit("ERR ", scope, message),
		child: (scope) => ({
			info: (message) => emit("INFO", scope, message),
			warn: (message) => emit("WARN", scope, message),
			error: (message) => emit("ERR ", scope, message),
		}),
	};
	return logger;
}
