import { existsSync } from "node:fs";
import path from "node:path";
import type { Manifest } from "../deps.ts";
import { installedHostPackages } from "../host-packages.ts";
import { checkCachePrefix } from "./cache-prefix.ts";
import { checkChainedCasts } from "./casts.ts";
import { checkCrossExtensionImports } from "./cross-extension.ts";
import { checkEntries } from "./entries.ts";
import { checkExemptCoverage, SHARED_ROOT } from "./exempt-coverage.ts";
import { checkHostInternals, probeTests } from "./host-internals.ts";
import {
	type CachePrefixExemption,
	describeFailure,
	type Failure,
	type GatedShape,
	type GateFailure,
	type GateName,
	type Shape,
	type Skip,
	type SourceSet,
	type Summary,
	stageOf,
} from "./model.ts";
import { checkNativeRender } from "./render.ts";
import { collectSources, deriveShape, ompEntries } from "./scope.ts";
import { checkToolDescriptions } from "./tool-description.ts";
import { checkToolEntry } from "./tool-entry.ts";
import type { TsHost } from "./ts-project.ts";
import { openTsHost } from "./ts-project.ts";
import { checkUpstreamExports } from "./upstream.ts";

const GATES: readonly GateName[] = [
	"upstream-exports",
	"cross-plugin-exports",
	"host-internals",
	"tool-entry",
	"tool-description",
	"extension-entries",
	"cross-extension-imports",
	"test-presence",
	"chained-casts",
	"native-render",
	"canonical-active-tools",
	"no-dynamic-system-prompt",
	"context-hook-audit",
	"wire-request-audit",
	"delta-channel-discipline",
	"exempt-e2e-coverage",
];

function entriesOf(shape: GatedShape): readonly string[] {
	switch (shape.kind) {
		case "plugin-single":
		case "plugin-multi":
			return shape.entries;
		case "config-bundle":
		case "shared-source":
			return [];
	}
}

async function astGates(
	root: string,
	shape: GatedShape,
	sources: SourceSet,
	host: TsHost,
): Promise<{ failures: GateFailure[]; skipped: Skip[]; exemptions: CachePrefixExemption[] }> {
	const entries = entriesOf(shape);
	const absolute = (file: string) => path.join(root, file);
	const production = sources.production.map(absolute);
	const probes = probeTests(sources.tests).map(absolute);
	const project = await host.open([...new Set([...production, ...entries.map(absolute).filter((file) => existsSync(file)), ...probes])]);
	const failures: GateFailure[] = [];
	const skipped: Skip[] = [];
	switch (shape.kind) {
		case "plugin-single":
		case "plugin-multi":
			failures.push(...(await checkEntries({ root, entries, project })));
			break;
		case "config-bundle":
		case "shared-source":
			skipped.push({ gate: "extension-entries", reason: `shape ${shape.kind} declares no omp.extensions entries` });
	}
	switch (shape.kind) {
		case "plugin-multi":
		case "config-bundle":
			failures.push(...(await checkCrossExtensionImports({ root, shape, production, project })));
			break;
		case "plugin-single":
		case "shared-source":
			skipped.push({ gate: "cross-extension-imports", reason: `shape ${shape.kind} holds a single extension or none` });
	}
	if (sources.tests.length === 0) failures.push({ kind: "no-tests" });
	failures.push(...(await checkToolEntry({ root, production, project })));
	failures.push(...(await checkToolDescriptions({ root, production, project })));
	failures.push(...(await checkHostInternals({ root, production, tests: sources.tests, project })));
	failures.push(...(await checkChainedCasts({ root, production, project })));
	failures.push(...(await checkNativeRender({ root, production, project })));
	const cachePrefix = await checkCachePrefix({ root, production, project });
	failures.push(...cachePrefix.failures);
	failures.push(...(await checkExemptCoverage({ root, sharedRoot: SHARED_ROOT, exemptions: cachePrefix.exemptions, host })));
	return { failures, skipped, exemptions: cachePrefix.exemptions };
}

export async function runGate(root: string, manifest: Manifest | undefined): Promise<Summary> {
	const [shape, hostPackages] = await Promise.all([deriveShape(root), installedHostPackages(root)]);
	if (shape.kind === "exempt") {
		return {
			root,
			shape,
			hostPackages,
			sources: { production: 0, ompLoaded: 0, nonProduction: 0, tests: 0 },
			hostRuntime: { exports: 0, members: 0, unlocated: 0 },
			skipped: GATES.map((gate) => ({ gate, reason: shape.reason })),
			failures: [],
			nonProduction: [],
			exemptions: [],
		};
	}
	const [sources, entries] = await Promise.all([collectSources(root, shape), ompEntries(root, shape)]);
	const host = openTsHost(root);
	try {
		const upstream = await checkUpstreamExports({ root, entries, manifest, sources, host });
		const gates = await astGates(root, shape, sources, host);
		return {
			root,
			shape,
			hostPackages,
			sources: {
				production: sources.production.length,
				ompLoaded: upstream.ompLoaded,
				nonProduction: sources.nonProduction.length,
				tests: sources.tests.length,
			},
			hostRuntime: upstream.hostRuntime,
			skipped: gates.skipped,
			failures: [...upstream.failures, ...gates.failures],
			nonProduction: upstream.nonProduction,
			exemptions: gates.exemptions,
		};
	} finally {
		await host.close();
	}
}

function shapeText(shape: Shape): string {
	switch (shape.kind) {
		case "plugin-single":
		case "plugin-multi":
			return `${shape.kind} (${shape.entries.join(", ")})`;
		case "config-bundle":
		case "shared-source":
			return shape.kind;
		case "exempt":
			return `exempt: ${shape.reason}`;
	}
}

export function renderSummary(summary: Summary): string[] {
	const lines = [`${summary.root}: shape ${shapeText(summary.shape)}`];
	if (summary.shape.kind === "exempt") {
		lines.push(`${summary.root}: every gate skipped`);
		return lines;
	}
	const hosts = summary.hostPackages.map((p) => `${p.name}@${p.version}`).join(", ");
	lines.push(`  @oh-my-pi packages: ${hosts === "" ? "none installed" : hosts}`);
	lines.push(
		`  sources: ${summary.sources.production} production (${summary.sources.ompLoaded} omp-loaded), ${summary.sources.nonProduction} non-production, ${summary.sources.tests} test files`,
	);
	const { exports, members, unlocated } = summary.hostRuntime;
	const unreflected = unlocated === 0 ? "" : `; ${unlocated} class members have no runtime module and were not reflected`;
	lines.push(`  host runtime: ${exports} exports and ${members} class members reflected on the installed packages${unreflected}`);
	for (const skip of summary.skipped) lines.push(`  skipped ${skip.gate}: ${skip.reason}`);
	for (const failure of summary.nonProduction) lines.push(`  non-production (not gated): ${describeFailure(failure)}`);
	for (const exemption of summary.exemptions) {
		lines.push(`  exempt ${exemption.rule}: ${exemption.file}:${exemption.line}: ${exemption.reason}`);
	}
	for (const failure of summary.failures) lines.push(`  ${stageOf(failure)}: ${describeFailure(failure)}`);
	const count = summary.failures.length;
	lines.push(
		count === 0 ? `${summary.root}: passes the omomp gate` : `${summary.root}: ${count} gate ${count === 1 ? "failure" : "failures"}`,
	);
	return lines;
}

function failureRecord(failure: Failure) {
	return { stage: stageOf(failure), ...failure, message: describeFailure(failure) };
}

export function summaryJson(summary: Summary): string {
	return `${JSON.stringify(
		{
			...summary,
			failures: summary.failures.map(failureRecord),
			nonProduction: summary.nonProduction.map(failureRecord),
		},
		null,
		"\t",
	)}\n`;
}
