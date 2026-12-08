export type Shape =
	| { readonly kind: "plugin-single"; readonly entries: readonly [string] }
	| { readonly kind: "plugin-multi"; readonly entries: readonly string[] }
	| { readonly kind: "config-bundle" }
	| { readonly kind: "shared-source" }
	| { readonly kind: "exempt"; readonly reason: string };

export type GatedShape = Exclude<Shape, { readonly kind: "exempt" }>;

export type SourceSet = {
	readonly production: readonly string[];
	readonly nonProduction: readonly string[];
	readonly tests: readonly string[];
};

export type OmpEntries = { readonly kind: "every-source" } | { readonly kind: "manifest-entries"; readonly entries: readonly string[] };

export type OmpLoaded = { readonly kind: "every-source" } | { readonly kind: "entry-closure"; readonly files: ReadonlySet<string> };

export type HostPackage = { readonly name: string; readonly version: string };

export type ImportSite = { readonly file: string; readonly line: number; readonly specifier: string };

export type UpstreamFailure =
	| { readonly kind: "unbundled-subpath"; readonly site: ImportSite; readonly package: string }
	| { readonly kind: "undeclared-package"; readonly site: ImportSite; readonly package: string }
	| { readonly kind: "unresolved-target"; readonly site: ImportSite; readonly reason: string }
	| { readonly kind: "module-table-unavailable"; readonly reason: string }
	| { readonly kind: "missing-export"; readonly site: ImportSite; readonly symbol: string; readonly target: string }
	| { readonly kind: "type-only-export"; readonly site: ImportSite; readonly symbol: string; readonly target: string }
	| { readonly kind: "missing-type-export"; readonly site: ImportSite; readonly symbol: string; readonly target: string };

export type GateFailure =
	| { readonly kind: "entry-missing"; readonly entry: string }
	| { readonly kind: "entry-not-factory"; readonly entry: string; readonly reason: string }
	| { readonly kind: "cross-extension-import"; readonly site: ImportSite; readonly from: string; readonly to: string }
	| { readonly kind: "no-tests" }
	| { readonly kind: "unmarked-chained-cast"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "widget-string-array"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "renderer-rows"; readonly file: string; readonly line: number; readonly renderer: string; readonly text: string }
	| { readonly kind: "direct-set-active-tools"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "unordered-active-tools"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "dynamic-system-prompt"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "direct-set-system-prompt"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "unexempted-context-hook"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "raw-sourced-system-reminder"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "dynamic-delta-source"; readonly file: string; readonly line: number; readonly text: string }
	| {
			readonly kind: "duplicate-delta-source";
			readonly file: string;
			readonly line: number;
			readonly source: string;
			readonly first: { readonly file: string; readonly line: number };
	  }
	| { readonly kind: "missing-delta-turn-started"; readonly file: string; readonly line: number; readonly text: string }
	| { readonly kind: "unverified-exempt"; readonly exemption: CachePrefixExemption; readonly gap: CoverageGap }
	| { readonly kind: "orphan-exempt-coverage"; readonly cover: ExemptCoverage }
	| { readonly kind: "invalid-exempt-coverage"; readonly reason: string };

export type CachePrefixRule = "system-prompt" | "context-mutation";

export type ExemptCoverage = {
	readonly file: string;
	readonly rule: CachePrefixRule;
	readonly reason: string;
	readonly sharedSuite: string;
	readonly case: string;
};

export type CoverageGap =
	| { readonly kind: "no-coverage" }
	| { readonly kind: "suite-missing"; readonly suite: string }
	| { readonly kind: "suite-not-fast-e2e"; readonly suite: string }
	| { readonly kind: "case-missing"; readonly suite: string; readonly case: string };

export type CachePrefixExemption = {
	readonly rule: CachePrefixRule;
	readonly file: string;
	readonly line: number;
	readonly reason: string;
};

export type Failure = UpstreamFailure | GateFailure;

export type Stage = "upstream-exports" | "ast-gates";

export type GateName =
	| "upstream-exports"
	| "extension-entries"
	| "cross-extension-imports"
	| "test-presence"
	| "chained-casts"
	| "native-render"
	| "canonical-active-tools"
	| "no-dynamic-system-prompt"
	| "context-hook-audit"
	| "delta-channel-discipline"
	| "exempt-e2e-coverage";

export type Skip = { readonly gate: GateName; readonly reason: string };

export type Summary = {
	readonly root: string;
	readonly shape: Shape;
	readonly hostPackages: readonly HostPackage[];
	readonly sources: {
		readonly production: number;
		readonly ompLoaded: number;
		readonly nonProduction: number;
		readonly tests: number;
	};
	readonly skipped: readonly Skip[];
	readonly failures: readonly Failure[];
	readonly nonProduction: readonly UpstreamFailure[];
	readonly exemptions: readonly CachePrefixExemption[];
};

export function stageOf(failure: Failure): Stage {
	switch (failure.kind) {
		case "unbundled-subpath":
		case "undeclared-package":
		case "unresolved-target":
		case "module-table-unavailable":
		case "missing-export":
		case "type-only-export":
		case "missing-type-export":
			return "upstream-exports";
		case "entry-missing":
		case "entry-not-factory":
		case "cross-extension-import":
		case "no-tests":
		case "unmarked-chained-cast":
		case "widget-string-array":
		case "renderer-rows":
		case "direct-set-active-tools":
		case "unordered-active-tools":
		case "dynamic-system-prompt":
		case "direct-set-system-prompt":
		case "unexempted-context-hook":
		case "raw-sourced-system-reminder":
		case "dynamic-delta-source":
		case "duplicate-delta-source":
		case "missing-delta-turn-started":
		case "unverified-exempt":
		case "orphan-exempt-coverage":
		case "invalid-exempt-coverage":
			return "ast-gates";
	}
}

function at(site: ImportSite): string {
	return `${site.file}:${site.line} '${site.specifier}'`;
}

export function describeFailure(failure: Failure): string {
	switch (failure.kind) {
		case "unbundled-subpath":
			return `${at(failure.site)}: ${failure.package} is bundled into the omp binary, and this subpath is not in its module table (collectBundledPiEntries)`;
		case "undeclared-package":
			return `${at(failure.site)}: ${failure.package} is not bundled into the omp binary and package.json does not declare it`;
		case "unresolved-target":
			return `${at(failure.site)}: no runtime module: ${failure.reason}`;
		case "module-table-unavailable":
			return `the omp module table cannot be read: ${failure.reason}`;
		case "missing-export":
			return `${at(failure.site)}: '${failure.symbol}' is not exported by ${failure.target}`;
		case "type-only-export":
			return `${at(failure.site)}: '${failure.symbol}' is only a type in ${failure.target}; import it with 'import type'`;
		case "missing-type-export":
			return `${at(failure.site)}: type '${failure.symbol}' is not exported by ${failure.target}`;
		case "entry-missing":
			return `omp.extensions entry ${failure.entry} does not exist`;
		case "entry-not-factory":
			return `omp.extensions entry ${failure.entry} does not default-export a factory function: ${failure.reason}`;
		case "cross-extension-import":
			return `${at(failure.site)}: extension ${failure.from} imports extension ${failure.to}; share code through the shared directory`;
		case "no-tests":
			return "no discoverable test file (*.test.ts, *.spec.ts, *_test.ts, *_spec.ts and their .tsx/.js forms)";
		case "unmarked-chained-cast":
			return `${failure.file}:${failure.line}: chained cast '${failure.text}' has no '// SAFETY: <reason>' comment on the line above or at the end of its line`;
		case "widget-string-array":
			return `${failure.file}:${failure.line}: widget-string-array: '${failure.text}' hands setWidget string lines; pass a node factory, or report through ctx.ui.notify or ctx.ui.setStatus`;
		case "renderer-rows":
			return `${failure.file}:${failure.line}: renderer-rows: the ${failure.renderer} renderer '${failure.text}' can return an object with a render method; return nodes (JSXNode | undefined)`;
		case "direct-set-active-tools":
			return `${failure.file}:${failure.line}: direct-set-active-tools: '${failure.text}' writes the active tool set directly; call applyActiveTools so the set lands in canonical order`;
		case "unordered-active-tools":
			return `${failure.file}:${failure.line}: unordered-active-tools: '${failure.text}' passes names that do not come from canonicalToolOrder(...)`;
		case "dynamic-system-prompt":
			return `${failure.file}:${failure.line}: dynamic-system-prompt: the before_agent_start handler '${failure.text}' can return systemPrompt, which rewrites the cached prefix; deliver the change through a delta stream, or mark the call or return with '// CACHE-PREFIX-EXEMPT(system-prompt): <reason>'`;
		case "direct-set-system-prompt":
			return `${failure.file}:${failure.line}: direct-set-system-prompt: '${failure.text}' replaces the system prompt; mark it with '// CACHE-PREFIX-EXEMPT(system-prompt): <reason>' if the prefix change is intended`;
		case "unexempted-context-hook":
			return `${failure.file}:${failure.line}: unexempted-context-hook: the context handler '${failure.text}' can rewrite message history ahead of the cached tail; mark it with '// CACHE-PREFIX-EXEMPT(context-mutation): <reason>'`;
		case "raw-sourced-system-reminder":
			return `${failure.file}:${failure.line}: raw-sourced-system-reminder: '${failure.text}' writes a sourced system-reminder envelope by hand; build it with createDeltaStream(source)`;
		case "dynamic-delta-source":
			return `${failure.file}:${failure.line}: dynamic-delta-source: '${failure.text}' passes a source that is not a single string literal type`;
		case "duplicate-delta-source":
			return `${failure.file}:${failure.line}: duplicate-delta-source: source '${failure.source}' is already used by createDeltaStream at ${failure.first.file}:${failure.first.line}`;
		case "missing-delta-turn-started":
			return `${failure.file}:${failure.line}: missing-delta-turn-started: '${failure.text}' delivers through afterTools, and this file has no turn_start handler that calls turnStarted()`;
		case "unverified-exempt":
			return `${failure.exemption.file}:${failure.exemption.line}: unverified-exempt: CACHE-PREFIX-EXEMPT(${failure.exemption.rule}) ${gapText(failure.gap)}`;
		case "orphan-exempt-coverage":
			return `${failure.cover.file}: orphan-exempt-coverage: the ${failure.cover.rule} coverage entry for '${failure.cover.reason}' matches no CACHE-PREFIX-EXEMPT marker`;
		case "invalid-exempt-coverage":
			return `invalid-exempt-coverage: the exemption coverage list cannot be read: ${failure.reason}`;
	}
}

function gapText(gap: CoverageGap): string {
	switch (gap.kind) {
		case "no-coverage":
			return "declares no fast E2E case in cache-prefix-exempt-e2e.json";
		case "suite-missing":
			return `names the shared suite ${gap.suite}, which does not exist`;
		case "suite-not-fast-e2e":
			return `names the shared suite ${gap.suite}, which never calls runOmpScenario`;
		case "case-missing":
			return `names the case '${gap.case}', which ${gap.suite} does not declare`;
	}
}
