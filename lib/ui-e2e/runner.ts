import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { UiBackend } from "../../src/ui-e2e.ts";
import { createE2eLogger, type E2eLogger } from "./logger.ts";
import type { BackendRunResult } from "./scenario-run.ts";
import { checkUiE2eGate, describeUiE2eFailure, loadSuiteModule, type UiE2eGateReport } from "./surface-gate.ts";
import { startTernUiSession, type TernUiSession } from "./tern-runner.ts";
import { runTuiScenario } from "./tui-runner.ts";

export type RepoE2eOptions = {
	readonly repoRoot: string;
	readonly sharedRoot: string;
	readonly backends: readonly UiBackend[];
	readonly gateOnly: boolean;
	readonly requireTern: boolean;
	readonly scenarioFilter?: string;
	readonly ompPath?: string;
	readonly ternPath?: string;
	readonly logDir: string;
	readonly logger?: E2eLogger;
	readonly ternSession?: TernUiSession;
};

export type RepoE2eReport = {
	readonly repo: string;
	readonly root: string;
	readonly logDir: string;
	readonly gate: UiE2eGateReport;
	readonly results: readonly BackendRunResult[];
	readonly ok: boolean;
};

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function writeGalleryHtml(reportDir: string, repo: string, results: readonly BackendRunResult[]): Promise<void> {
	const byScenario = new Map<string, BackendRunResult[]>();
	for (const result of results) {
		const list = byScenario.get(result.scenarioId) ?? [];
		list.push(result);
		byScenario.set(result.scenarioId, list);
	}
	const cards: string[] = [];
	for (const [id, entries] of byScenario) {
		const tui = entries.find((e) => e.backend === "tui");
		const tern = entries.find((e) => e.backend === "tern");
		const tuiHtml = tui?.artifacts.find((a) => a.endsWith(".html"));
		const ternPng = tern?.artifacts.find((a) => a.endsWith(".png"));
		const badge = (r: BackendRunResult | undefined) =>
			r === undefined ? "—" : `${r.backend.toUpperCase()}: ${r.status} (${r.durationMs}ms)`;
		cards.push(
			[
				'<section class="card">',
				`<h2>${escapeHtml(id)}</h2>`,
				`<p class="meta">${escapeHtml(badge(tui))} · ${escapeHtml(badge(tern))}</p>`,
				'<div class="grid">',
				tuiHtml !== undefined
					? `<div><h3>omp TUI</h3><iframe src="${escapeHtml(path.basename(tuiHtml))}"></iframe></div>`
					: "<div><h3>omp TUI</h3><p>No artifact</p></div>",
				ternPng !== undefined
					? `<div><h3>Tern GUI</h3><img src="${escapeHtml(path.basename(ternPng))}" alt="${escapeHtml(id)}"></div>`
					: "<div><h3>Tern GUI</h3><p>No artifact</p></div>",
				"</div>",
				"</section>",
			].join("\n"),
		);
	}
	const html = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		`<title>UI E2E Report — ${escapeHtml(repo)}</title>`,
		"<style>body{font-family:system-ui,sans-serif;background:#101218;color:#e6eaf2;margin:24px}h1{margin:0 0 16px}.card{border:1px solid #2b3040;border-radius:10px;padding:16px;margin-bottom:20px;background:#161a24}.meta{color:#9ca3b0;font-size:13px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}iframe{width:100%;height:480px;border:1px solid #2b3040;border-radius:6px;background:#14161c}img{max-width:100%;border:1px solid #2b3040;border-radius:6px}</style>",
		`<h1>UI E2E Report — ${escapeHtml(repo)}</h1>`,
		...cards,
		"",
	].join("\n");
	await mkdir(reportDir, { recursive: true });
	await writeFile(path.join(reportDir, "index.html"), html);
}

export async function runRepoUiE2e(options: RepoE2eOptions): Promise<RepoE2eReport> {
	const root = path.resolve(options.repoRoot);
	const repo = path.basename(root);
	const logger = options.logger ?? createE2eLogger(options.logDir);
	const repoLogDir = path.join(path.resolve(options.logDir), repo);
	const gateLog = logger.child(`gate/${repo}`);
	gateLog.info("scanning production UI/E2E surfaces");
	const gate = await checkUiE2eGate(root);
	if (gate.failures.length === 0) {
		gateLog.info(`PASS (${gate.surfaces.length} surface${gate.surfaces.length === 1 ? "" : "s"})`);
	} else {
		gateLog.error(`FAIL (${gate.failures.length} failure${gate.failures.length === 1 ? "" : "s"})`);
		for (const failure of gate.failures) gateLog.error(describeUiE2eFailure(failure));
	}
	if (options.gateOnly || gate.failures.length > 0 || gate.suiteFile === undefined) {
		return { repo, root, logDir: repoLogDir, gate, results: [], ok: gate.failures.length === 0 };
	}

	const loaded = await loadSuiteModule(path.join(root, gate.suiteFile));
	if (!loaded.ok) {
		gateLog.error(`suite load failed: ${loaded.reason}`);
		return {
			repo,
			root,
			logDir: repoLogDir,
			gate: { ...gate, failures: [...gate.failures, { kind: "suite-invalid", suiteFile: gate.suiteFile, reason: loaded.reason }] },
			results: [],
			ok: false,
		};
	}

	const scenarios = loaded.suite.scenarios.filter((scenario) =>
		options.scenarioFilter === undefined ? true : scenario.id.includes(options.scenarioFilter),
	);
	const results: BackendRunResult[] = [];
	const wantsTern =
		options.backends.includes("tern") && scenarios.some((scenario) => (scenario.backends ?? ["tui", "tern"]).includes("tern"));
	const ternBinary = options.ternPath ?? Bun.which("tern") ?? undefined;
	let ownedTern: TernUiSession | undefined;
	let activeTern = options.ternSession;

	try {
		if (wantsTern && activeTern === undefined && ternBinary !== undefined) {
			ownedTern = await startTernUiSession(logger, ternBinary);
			activeTern = ownedTern;
		}
		for (const scenario of scenarios) {
			const declaredBackends = scenario.backends ?? ["tui", "tern"];
			if (options.backends.includes("tui") && declaredBackends.includes("tui")) {
				results.push(
					await runTuiScenario(scenario, {
						repoRoot: root,
						sharedRoot: options.sharedRoot,
						ompPath: options.ompPath,
						reportDir: repoLogDir,
						logger,
					}),
				);
			}
			if (options.backends.includes("tern") && declaredBackends.includes("tern")) {
				if (activeTern === undefined) {
					logger.warn(`tern/${scenario.id}`, "SKIPPED: tern binary is not on PATH");
					results.push({
						scenarioId: scenario.id,
						backend: "tern",
						status: options.requireTern ? "failed" : "skipped",
						durationMs: 0,
						error: "tern binary is not on PATH",
						artifacts: [],
					});
				} else {
					results.push(
						await activeTern.runScenario(scenario, {
							repoRoot: root,
							sharedRoot: options.sharedRoot,
							ompPath: options.ompPath,
							reportDir: repoLogDir,
							logger,
						}),
					);
				}
			}
		}
	} finally {
		if (ownedTern !== undefined) await ownedTern.quit();
	}

	if (results.length > 0) {
		await writeGalleryHtml(repoLogDir, repo, results);
	}

	const ok = gate.failures.length === 0 && results.every((result) => result.status !== "failed");
	return { repo, root, logDir: repoLogDir, gate, results, ok };
}

export function formatRepoReport(report: RepoE2eReport): string[] {
	const lines: string[] = [];
	const surfaceCount = report.gate.surfaces.length;
	const gateTag = report.gate.failures.length === 0 ? "PASS" : "FAIL";
	lines.push(`${report.repo}: gate ${gateTag} (${surfaceCount} surface${surfaceCount === 1 ? "" : "s"})`);
	for (const failure of report.gate.failures) {
		lines.push(`  gate failure: ${describeUiE2eFailure(failure)}`);
	}
	for (const result of report.results) {
		const status = result.status.toUpperCase();
		lines.push(`  [${result.backend}] ${result.scenarioId}: ${status} (${result.durationMs}ms)`);
		if (result.error !== undefined) {
			for (const line of result.error.split("\n")) lines.push(`    ${line}`);
		}
	}
	return lines;
}
