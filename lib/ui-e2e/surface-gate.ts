import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type CallExpression, type Node, type ObjectLiteralExpression, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import {
	isCallExpression,
	isComputedPropertyName,
	isGetAccessorDeclaration,
	isIdentifier,
	isMethodDeclaration,
	isNoSubstitutionTemplateLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isShorthandPropertyAssignment,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import type { UiBackend, UiE2eSuite, UiSurfaceExemption, UiSurfaceKind, UiSurfaceTarget } from "../../src/ui-e2e.ts";
import type { Shape } from "../gate/model.ts";
import { collectSources, deriveShape } from "../gate/scope.ts";
import { lineOf, openTsHost, type TsHost, type TsProject } from "../gate/ts-project.ts";

export type DiscoveredSurface = {
	readonly kind: UiSurfaceKind;
	readonly file: string;
	readonly line: number;
	readonly name?: string;
	readonly requiredBackends: readonly UiBackend[];
};

export type UiE2eGateFailure =
	| { readonly kind: "suite-missing"; readonly surfaces: readonly DiscoveredSurface[] }
	| { readonly kind: "suite-not-sdk"; readonly suiteFile: string }
	| { readonly kind: "suite-invalid"; readonly suiteFile: string; readonly reason: string }
	| { readonly kind: "duplicate-scenario-id"; readonly suiteFile: string; readonly id: string }
	| { readonly kind: "empty-activation-markers"; readonly suiteFile: string; readonly id: string }
	| {
			readonly kind: "uncovered-surface";
			readonly surface: DiscoveredSurface;
			readonly missingBackends: readonly UiBackend[];
	  }
	| { readonly kind: "orphan-cover"; readonly suiteFile: string; readonly scenarioId: string; readonly target: UiSurfaceTarget }
	| { readonly kind: "orphan-exemption"; readonly suiteFile: string; readonly exemption: UiSurfaceExemption };

export type UiE2eGateReport = {
	readonly root: string;
	readonly shape: Shape;
	readonly suiteFile: string | undefined;
	readonly surfaces: readonly DiscoveredSurface[];
	readonly scenarios: readonly string[];
	readonly failures: readonly UiE2eGateFailure[];
};

export const SUITE_CANDIDATES = ["tests/ui-e2e.suite.ts", "test/ui-e2e.suite.ts"] as const;

const HOST_CODING_AGENT = "/@oh-my-pi/pi-coding-agent/";
const BOTH_BACKENDS: readonly UiBackend[] = ["tui", "tern"];
const TERN_ONLY: readonly UiBackend[] = ["tern"];

const UI_SURFACE_KIND_SCHEMA: ZodLikeSchema<UiSurfaceKind> = z.enum([
	"thinking-renderer",
	"message-renderer",
	"tool-render",
	"widget",
	"status",
	"custom-ui",
	"command",
	"tern-stylesheet",
]);

const UI_BACKEND_SCHEMA: ZodLikeSchema<UiBackend> = z.enum(["tui", "tern"]);

const SURFACE_TARGET_SCHEMA: ZodLikeSchema<UiSurfaceTarget> = z.object({
	kind: UI_SURFACE_KIND_SCHEMA,
	file: z.string().min(1),
	name: z.string().min(1).optional(),
});

const SURFACE_EXEMPTION_SCHEMA: ZodLikeSchema<UiSurfaceExemption> = z.object({
	kind: UI_SURFACE_KIND_SCHEMA,
	file: z.string().min(1),
	name: z.string().min(1).optional(),
	reason: z.string().trim().min(1),
	backends: z.array(UI_BACKEND_SCHEMA).min(1).optional(),
});

const SUITE_META_SCHEMA = z.object({
	scenarios: z.array(
		z.object({
			id: z.string().min(1),
			covers: z.array(SURFACE_TARGET_SCHEMA),
			backends: z.array(UI_BACKEND_SCHEMA).min(1).optional(),
			activationMarkers: z.array(z.string().min(1)),
		}),
	),
	exemptions: z.array(SURFACE_EXEMPTION_SCHEMA).optional(),
});

function skipParens(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function literalString(node: Node): string | undefined {
	const value = skipParens(node);
	return isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value) ? value.text : undefined;
}

function propName(node: Node): string | undefined {
	if (isIdentifier(node)) return node.text;
	if (isComputedPropertyName(node)) return literalString(node.expression);
	return literalString(node);
}

function isUndefinedLiteral(node: Node): boolean {
	const value = skipParens(node);
	if (isIdentifier(value) && value.text === "undefined") return true;
	return value.kind === SyntaxKind.NullKeyword;
}

function isHostCodingAgentFile(file: string | undefined): boolean {
	if (file === undefined) return false;
	return file.replaceAll("\\", "/").includes(HOST_CODING_AGENT);
}

async function isHostCall(project: TsProject, call: CallExpression, methodName: string): Promise<boolean> {
	const resolved = await project.resolvedSymbolName(call.expression);
	if (resolved !== undefined && resolved.name === methodName) {
		if (isHostCodingAgentFile(resolved.file)) return true;
		if (resolved.owner === "ExtensionAPI" || resolved.owner === "ExtensionUIContext") return true;
	}
	if (isPropertyAccessExpression(call.expression) && call.expression.name.text === methodName) {
		const owners = await project.hostOwners(call.expression.expression);
		if (owners.some((owner) => owner.kind === "declaration" && (owner.name === "ExtensionAPI" || owner.name === "ExtensionUIContext"))) {
			return true;
		}
	}
	return false;
}

async function resolvedStringArg(project: TsProject, arg: Node | undefined): Promise<string | undefined> {
	if (arg === undefined) return undefined;
	const direct = literalString(arg);
	if (direct !== undefined) return direct;
	return project.stringLiteralType(arg);
}

function objectPropertyValue(object: ObjectLiteralExpression, key: string): Node | undefined {
	for (const property of object.properties) {
		if (isPropertyAssignment(property) && propName(property.name) === key) return property.initializer;
		if (isShorthandPropertyAssignment(property) && propName(property.name) === key) return property.name;
		if ((isMethodDeclaration(property) || isGetAccessorDeclaration(property)) && propName(property.name) === key) return property;
	}
	return undefined;
}

async function unwrapToolObject(project: TsProject, expr: Node): Promise<ObjectLiteralExpression | undefined> {
	let current = skipParens(expr);
	for (let depth = 0; depth < 8; depth++) {
		if (isObjectLiteralExpression(current)) return current;
		if (isCallExpression(current)) {
			const resolved = await project.resolvedSymbolName(current.expression);
			const definition =
				resolved?.name === "omompTool" ? current.arguments[0] : resolved?.name === "nativeToolIncrement" ? current.arguments[3] : undefined;
			if (definition !== undefined) {
				current = skipParens(definition);
				continue;
			}
			return undefined;
		}
		if (isIdentifier(current)) {
			const init = await project.constInitializer(current);
			if (init === undefined) return undefined;
			current = skipParens(init);
			continue;
		}
		return undefined;
	}
	return undefined;
}

async function discoverInFile(file: SourceFile, relative: string, project: TsProject): Promise<DiscoveredSurface[]> {
	const calls: CallExpression[] = [];
	const toolObjects = new Set<ObjectLiteralExpression>();
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		else if (isObjectLiteralExpression(node)) {
			if (objectPropertyValue(node, "renderCall") !== undefined || objectPropertyValue(node, "renderResult") !== undefined) {
				toolObjects.add(node);
			}
		}
		node.forEachChild(visit);
	};
	file.forEachChild(visit);

	const found: DiscoveredSurface[] = [];
	const seen = new Set<string>();
	const coveredToolObjects = new Set<ObjectLiteralExpression>();

	const record = (surface: DiscoveredSurface): void => {
		const key = `${surface.kind}\u0000${surface.file}\u0000${surface.name ?? ""}`;
		if (seen.has(key)) return;
		seen.add(key);
		found.push(surface);
	};

	for (const call of calls) {
		if (await isHostCall(project, call, "registerAssistantThinkingRenderer")) {
			record({ kind: "thinking-renderer", file: relative, line: lineOf(call), requiredBackends: BOTH_BACKENDS });
			continue;
		}
		if (await isHostCall(project, call, "registerMessageRenderer")) {
			const name = await resolvedStringArg(project, call.arguments[0]);
			record({
				kind: "message-renderer",
				file: relative,
				line: lineOf(call),
				...(name === undefined ? {} : { name }),
				requiredBackends: BOTH_BACKENDS,
			});
			continue;
		}
		if (await isHostCall(project, call, "registerCommand")) {
			const name = await resolvedStringArg(project, call.arguments[0]);
			record({
				kind: "command",
				file: relative,
				line: lineOf(call),
				...(name === undefined ? {} : { name }),
				requiredBackends: BOTH_BACKENDS,
			});
			continue;
		}
		if (await isHostCall(project, call, "registerTool")) {
			const first = call.arguments[0];
			const object = first === undefined ? undefined : await unwrapToolObject(project, first);
			if (object !== undefined) {
				const hasRender =
					objectPropertyValue(object, "renderCall") !== undefined || objectPropertyValue(object, "renderResult") !== undefined;
				if (hasRender) {
					coveredToolObjects.add(object);
					const name = await resolvedStringArg(project, objectPropertyValue(object, "name"));
					record({
						kind: "tool-render",
						file: relative,
						line: lineOf(call),
						...(name === undefined ? {} : { name }),
						requiredBackends: BOTH_BACKENDS,
					});
				}
			}
			continue;
		}
		if (await isHostCall(project, call, "setWidget")) {
			const content = call.arguments[1];
			if (content === undefined || isUndefinedLiteral(content)) continue;
			const name = await resolvedStringArg(project, call.arguments[0]);
			record({
				kind: "widget",
				file: relative,
				line: lineOf(call),
				...(name === undefined ? {} : { name }),
				requiredBackends: BOTH_BACKENDS,
			});
			continue;
		}
		if (await isHostCall(project, call, "setStatus")) {
			const value = call.arguments[1];
			if (value === undefined || isUndefinedLiteral(value)) continue;
			const name = await resolvedStringArg(project, call.arguments[0]);
			record({
				kind: "status",
				file: relative,
				line: lineOf(call),
				...(name === undefined ? {} : { name }),
				requiredBackends: BOTH_BACKENDS,
			});
			continue;
		}
		if (await isHostCall(project, call, "custom")) {
			record({ kind: "custom-ui", file: relative, line: lineOf(call), requiredBackends: BOTH_BACKENDS });
		}
	}

	for (const object of toolObjects) {
		if (coveredToolObjects.has(object)) continue;
		const name = await resolvedStringArg(project, objectPropertyValue(object, "name"));
		record({
			kind: "tool-render",
			file: relative,
			line: lineOf(object),
			...(name === undefined ? {} : { name }),
			requiredBackends: BOTH_BACKENDS,
		});
	}

	return found;
}

async function discoverTernStylesheets(root: string): Promise<DiscoveredSurface[]> {
	const found: DiscoveredSurface[] = [];
	const dirs = ["tern", "tern-plugin"];
	for (const dir of dirs) {
		const absoluteDir = path.join(root, dir);
		if (!existsSync(absoluteDir)) continue;
		const entries = await readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".css")) continue;
			const relative = path.posix.join(dir, entry.name);
			found.push({
				kind: "tern-stylesheet",
				file: relative,
				line: 1,
				name: entry.name,
				requiredBackends: TERN_ONLY,
			});
		}
		const manifest = path.join(absoluteDir, "plugin.toml");
		if (existsSync(manifest)) {
			const text = await readFile(manifest, "utf8").catch(() => "");
			const stylesMatch = /^\s*styles\s*=\s*\[([^\]]*)\]/m.exec(text);
			if (stylesMatch?.[1] !== undefined) {
				for (const item of stylesMatch[1].matchAll(/"([^"]+\.css)"/g)) {
					const relCss = item[1];
					if (relCss === undefined) continue;
					const normalized = path.posix.normalize(path.posix.join(dir, relCss));
					if (!found.some((surface) => surface.file === normalized)) {
						found.push({
							kind: "tern-stylesheet",
							file: normalized,
							line: 1,
							name: path.posix.basename(normalized),
							requiredBackends: TERN_ONLY,
						});
					}
				}
			}
		}
	}
	return found;
}

function compareSurface(left: DiscoveredSurface, right: DiscoveredSurface): number {
	if (left.file !== right.file) return left.file < right.file ? -1 : 1;
	if (left.line !== right.line) return left.line - right.line;
	if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
	return (left.name ?? "").localeCompare(right.name ?? "");
}

export async function discoverUiSurfaces(
	root: string,
	host?: TsHost,
): Promise<{
	readonly shape: Shape;
	readonly surfaces: readonly DiscoveredSurface[];
}> {
	const resolvedRoot = path.resolve(root);
	const shape = await deriveShape(resolvedRoot);
	if (shape.kind === "exempt" || shape.kind === "shared-source") return { shape, surfaces: [] };
	const sources = await collectSources(resolvedRoot, shape);
	const absoluteFiles = sources.production.map((file) => path.join(resolvedRoot, file));
	const ownedHost = host === undefined ? openTsHost(resolvedRoot) : undefined;
	const activeHost = host ?? ownedHost;
	if (activeHost === undefined) throw new Error("discoverUiSurfaces: missing TypeScript host");
	try {
		const project = await activeHost.open(absoluteFiles);
		const surfaces: DiscoveredSurface[] = [];
		for (const file of sources.production) {
			const absolute = path.join(resolvedRoot, file);
			const source = await project.sourceFile(absolute);
			if (source === undefined) continue;
			surfaces.push(...(await discoverInFile(source, file, project)));
		}
		surfaces.push(...(await discoverTernStylesheets(resolvedRoot)));
		surfaces.sort(compareSurface);
		return { shape, surfaces };
	} finally {
		if (ownedHost !== undefined) await ownedHost.close();
	}
}

export function locateSuiteFile(root: string): string | undefined {
	for (const candidate of SUITE_CANDIDATES) {
		if (existsSync(path.join(root, candidate))) return candidate;
	}
	return undefined;
}

async function suiteUsesSdk(host: TsHost, absoluteSuite: string): Promise<boolean> {
	const project = await host.open([absoluteSuite]);
	const source = await project.sourceFile(absoluteSuite);
	if (source === undefined) return false;
	const calls: CallExpression[] = [];
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		node.forEachChild(visit);
	};
	source.forEachChild(visit);
	for (const call of calls) {
		const resolved = await project.resolvedSymbolName(call.expression);
		if (resolved?.name === "defineUiE2eSuite") return true;
	}
	return false;
}

export async function loadSuiteModule(
	absoluteSuite: string,
): Promise<{ readonly ok: true; readonly suite: UiE2eSuite } | { readonly ok: false; readonly reason: string }> {
	let loaded: unknown;
	try {
		loaded = await import(`${absoluteSuite}?ui-e2e=${Date.now()}-${Math.random()}`);
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	if (!isRecord(loaded) || !("default" in loaded)) {
		return { ok: false, reason: "suite module must default-export defineUiE2eSuite(...)" };
	}
	const candidate = Reflect.get(loaded, "default");
	const parsed = SUITE_META_SCHEMA.safeParse(candidate);
	if (!parsed.success) {
		return { ok: false, reason: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
	}
	// SAFETY: SUITE_META_SCHEMA verified scenarios/exemptions structure; function hooks (provider/assert*) remain intact on the runtime object.
	return { ok: true, suite: candidate as UiE2eSuite };
}

function targetMatchesSurface(target: UiSurfaceTarget, surface: DiscoveredSurface): boolean {
	if (target.kind !== surface.kind) return false;
	if (path.posix.normalize(target.file) !== surface.file) return false;
	if (target.name !== undefined && target.name !== surface.name) return false;
	if (target.name === undefined && surface.name !== undefined) return false;
	return true;
}

export async function checkUiE2eGate(root: string): Promise<UiE2eGateReport> {
	const resolvedRoot = path.resolve(root);
	const host = openTsHost(resolvedRoot);
	try {
		const { shape, surfaces } = await discoverUiSurfaces(resolvedRoot, host);
		const suiteFile = locateSuiteFile(resolvedRoot);
		if (surfaces.length === 0 && suiteFile === undefined) {
			return { root: resolvedRoot, shape, suiteFile: undefined, surfaces, scenarios: [], failures: [] };
		}
		if (suiteFile === undefined) {
			return {
				root: resolvedRoot,
				shape,
				suiteFile: undefined,
				surfaces,
				scenarios: [],
				failures: [{ kind: "suite-missing", surfaces }],
			};
		}
		const absoluteSuite = path.join(resolvedRoot, suiteFile);
		const failures: UiE2eGateFailure[] = [];
		if (!(await suiteUsesSdk(host, absoluteSuite))) {
			failures.push({ kind: "suite-not-sdk", suiteFile });
		}
		const loaded = await loadSuiteModule(absoluteSuite);
		if (!loaded.ok) {
			failures.push({ kind: "suite-invalid", suiteFile, reason: loaded.reason });
			return { root: resolvedRoot, shape, suiteFile, surfaces, scenarios: [], failures };
		}
		const suite = loaded.suite;
		const seenIds = new Set<string>();
		for (const scenario of suite.scenarios) {
			if (seenIds.has(scenario.id)) failures.push({ kind: "duplicate-scenario-id", suiteFile, id: scenario.id });
			else seenIds.add(scenario.id);
			if (scenario.activationMarkers.length === 0) failures.push({ kind: "empty-activation-markers", suiteFile, id: scenario.id });
		}

		const exemptions = suite.exemptions ?? [];
		for (const surface of surfaces) {
			const coveredBackends = new Set<UiBackend>();
			for (const scenario of suite.scenarios) {
				if (!scenario.covers.some((target) => targetMatchesSurface(target, surface))) continue;
				for (const backend of scenario.backends ?? BOTH_BACKENDS) coveredBackends.add(backend);
			}
			for (const exemption of exemptions) {
				if (!targetMatchesSurface(exemption, surface)) continue;
				for (const backend of exemption.backends ?? surface.requiredBackends) coveredBackends.add(backend);
			}
			const missingBackends = surface.requiredBackends.filter((backend) => !coveredBackends.has(backend));
			if (missingBackends.length > 0) failures.push({ kind: "uncovered-surface", surface, missingBackends });
		}

		for (const scenario of suite.scenarios) {
			for (const target of scenario.covers) {
				if (!surfaces.some((surface) => targetMatchesSurface(target, surface))) {
					failures.push({ kind: "orphan-cover", suiteFile, scenarioId: scenario.id, target });
				}
			}
		}

		for (const exemption of exemptions) {
			if (!surfaces.some((surface) => targetMatchesSurface(exemption, surface))) {
				failures.push({ kind: "orphan-exemption", suiteFile, exemption });
			}
		}

		return {
			root: resolvedRoot,
			shape,
			suiteFile,
			surfaces,
			scenarios: suite.scenarios.map((scenario) => scenario.id),
			failures,
		};
	} finally {
		await host.close();
	}
}

function formatTarget(target: Pick<UiSurfaceTarget, "kind" | "file" | "name">): string {
	return `${target.kind} ${target.file}${target.name === undefined ? "" : ` (${target.name})`}`;
}

export function describeUiE2eFailure(failure: UiE2eGateFailure): string {
	switch (failure.kind) {
		case "suite-missing":
			return `no ${SUITE_CANDIDATES.join(" or ")} found for ${failure.surfaces.length} discovered UI/E2E surface(s): ${failure.surfaces.map((s) => `${formatTarget(s)}:${s.line}`).join(", ")}`;
		case "suite-not-sdk":
			return `${failure.suiteFile}: default export must be constructed with defineUiE2eSuite(...) from omomp-shared/ui-e2e.ts`;
		case "suite-invalid":
			return `${failure.suiteFile}: invalid suite declaration: ${failure.reason}`;
		case "duplicate-scenario-id":
			return `${failure.suiteFile}: duplicate scenario id '${failure.id}'`;
		case "empty-activation-markers":
			return `${failure.suiteFile}: scenario '${failure.id}' declares no activationMarkers to prove runtime activation`;
		case "uncovered-surface":
			return `${failure.surface.file}:${failure.surface.line}: uncovered ${formatTarget(failure.surface)}; missing backend(s): ${failure.missingBackends.join(", ")}`;
		case "orphan-cover":
			return `${failure.suiteFile}: scenario '${failure.scenarioId}' covers ${formatTarget(failure.target)}, which matches no discovered surface`;
		case "orphan-exemption":
			return `${failure.suiteFile}: exemption for ${formatTarget(failure.exemption)} matches no discovered surface`;
	}
}
