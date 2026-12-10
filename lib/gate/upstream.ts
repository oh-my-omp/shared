import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { type Node, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import {
	isArrowFunction,
	isAwaitExpression,
	isCallExpression,
	isComputedPropertyName,
	isElementAccessExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isFunctionExpression,
	isIdentifier,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportTypeNode,
	isLiteralTypeNode,
	isNamedExports,
	isNamedImports,
	isNamespaceExport,
	isNamespaceImport,
	isObjectBindingPattern,
	isParenthesizedExpression,
	isParenthesizedTypeNode,
	isPropertyAccessExpression,
	isStringLiteral,
	isTypeQueryNode,
	isTypeReferenceNode,
	isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { DEPENDENCY_SECTIONS, type Manifest } from "../deps.ts";
import { ompLoadedSources } from "./closure.ts";
import { checkHostRuntime, type RuntimeExport, type RuntimeMember, runtimeModuleOf } from "./host-runtime.ts";
import type { HostRuntimeCount, ImportSite, OmpEntries, OmpLoaded, SourceSet, UpstreamFailure } from "./model.ts";
import { lineOf, type TsHost, type TsProject } from "./ts-project.ts";

const HOST_SCOPE = "@oh-my-pi/";
const PLUGIN_SPECIFIER = /^omp-[a-z0-9][a-z0-9._-]*(?:\/|$)/;
const CODING_AGENT = "@oh-my-pi/pi-coding-agent";
const DECLARATION_SUFFIXES: Record<string, string> = { ".js": ".d.ts", ".mjs": ".d.mts", ".cjs": ".d.cts" };
const LEGACY_MODULE_SCRIPT = path.join("scripts", "legacy-pi-virtual-module.ts");
const TEXT_LIMIT = 120;
const NAMED_MANIFEST = z.object({ name: z.string() });
const EXPORTING_MANIFEST = z.object({ name: z.string(), exports: z.record(z.string(), z.unknown()).optional() });

type Family = "host" | "plugin";

type Access = { readonly name: string; readonly line: number };

type Site = {
	readonly file: string;
	readonly line: number;
	readonly specifier: string;
	readonly family: Family;
	readonly index: number;
	readonly valueNames: readonly string[];
	readonly typeNames: readonly string[];
	readonly value: boolean;
	readonly moduleSpecifier: Node;
	readonly members: readonly Access[];
};

type PickUse = {
	readonly file: string;
	readonly specifier: string;
	readonly origin: Node;
	readonly family: Family;
	readonly members: readonly Access[];
};

type FileFindings = {
	readonly sites: Site[];
	readonly picks: PickUse[];
	readonly partials: Extract<UpstreamFailure, { readonly kind: "partial-host-module" }>[];
};

type SiteParts = Omit<Site, "file" | "line" | "index" | "members"> & { readonly binding: Node | undefined };

type Table = ReadonlyMap<string, string>;

type TableLoad =
	| { readonly ok: true; readonly table: Table; readonly piManifest: string }
	| { readonly ok: false; readonly reason: string };

type Resolution = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string };

type Bundling =
	| { readonly kind: "module-table"; readonly table: Table; readonly packages: ReadonlySet<string>; readonly piManifest: string }
	| { readonly kind: "ordinary" };

type Target = { readonly declaration: string; readonly runtime: string };

type Located =
	| { readonly kind: "found"; readonly target: Target }
	| { readonly kind: "unbundled-subpath"; readonly package: string }
	| { readonly kind: "undeclared-package"; readonly package: string }
	| { readonly kind: "unresolved"; readonly reason: string };

type Context = { readonly root: string; readonly manifest: Manifest | undefined; readonly ownName: string | undefined };

export type UpstreamOutcome = {
	readonly failures: UpstreamFailure[];
	readonly nonProduction: UpstreamFailure[];
	readonly ompLoaded: number;
	readonly hostRuntime: HostRuntimeCount;
};

export async function checkUpstreamExports(input: {
	readonly root: string;
	readonly entries: OmpEntries;
	readonly manifest: Manifest | undefined;
	readonly sources: SourceSet;
	readonly host: TsHost;
}): Promise<UpstreamOutcome> {
	const { root, manifest, host } = input;
	const context: Context = { root, manifest, ownName: ownPackageName(root) };
	const sources: SourceSet = {
		production: input.sources.production.map((file) => path.join(root, file)),
		nonProduction: input.sources.nonProduction.map((file) => path.join(root, file)),
		tests: input.sources.tests,
	};
	const project = await host.open([...sources.production, ...sources.nonProduction]);
	const loaded = await ompLoadedSources({ root, entries: input.entries, sources: input.sources, project });
	const ompLoaded = input.sources.production.filter((file) => loadedByOmp(loaded, file)).length;
	const production = await collect(context, project, sources.production, true);
	const other = await collect(context, project, sources.nonProduction, false);
	const productionSites = production.sites;
	const ompSites = productionSites.filter((site) => loadedByOmp(loaded, site.file));
	const standaloneSites = productionSites.filter((site) => !loadedByOmp(loaded, site.file));
	const failures: UpstreamFailure[] = [...production.partials];
	const nonProduction: UpstreamFailure[] = [];
	const targets = new Map<string, Target>();
	let moduleTable: Bundling | undefined;
	if (ompSites.some((site) => site.value && site.family === "host") || other.sites.some((site) => site.value && site.family === "host")) {
		const table = await loadModuleTable(root);
		if (!table.ok) {
			return {
				failures: [{ kind: "module-table-unavailable", reason: table.reason }],
				nonProduction: [],
				ompLoaded,
				hostRuntime: { exports: 0, members: 0, unlocated: 0 },
			};
		}
		moduleTable = { kind: "module-table", table: table.table, packages: bundledPackages(table.table), piManifest: table.piManifest };
		classifyValueSites(ompSites, moduleTable, context, failures, targets);
		classifyValueSites(other.sites, moduleTable, context, nonProduction);
	} else {
		classifyValueSites(ompSites, { kind: "ordinary" }, context, failures, targets);
	}
	classifyValueSites(standaloneSites, { kind: "ordinary" }, context, failures, targets);
	const pickTargets = new Map<PickUse, Target>();
	for (const pick of production.picks) {
		const bundling = loadedByOmp(loaded, pick.file) && moduleTable !== undefined ? moduleTable : { kind: "ordinary" as const };
		const located = locate(pick.specifier, pick.family, bundling, context);
		if (located.kind === "found") pickTargets.set(pick, located.target);
	}
	const runtimeExports: RuntimeExport[] = [];
	await checkSymbols({ root, project, host, productionSites, targets, picks: pickTargets, failures, runtimeExports });
	const runtimeMembers: RuntimeMember[] = [];
	let unlocated = 0;
	for (const file of sources.production) {
		const source = await project.sourceFile(file);
		if (source === undefined) continue;
		for (const member of await project.hostClassMembers(source)) {
			const module = runtimeModuleOf(member.declarationFile, root);
			if (module === undefined) unlocated++;
			else runtimeMembers.push({ ...member, file: relativePosix(root, file), module });
		}
	}
	const runtime = await checkHostRuntime({ root, exports: runtimeExports, members: runtimeMembers });
	failures.push(...runtime.failures);
	return {
		failures: failures.sort(compareFailures),
		nonProduction: nonProduction.sort(compareFailures),
		ompLoaded,
		hostRuntime: { ...runtime.count, unlocated },
	};
}

function ownPackageName(root: string): string | undefined {
	try {
		const parsed = NAMED_MANIFEST.safeParse(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")));
		return parsed.success ? parsed.data.name : undefined;
	} catch {
		return undefined;
	}
}

function loadedByOmp(loaded: OmpLoaded, file: string): boolean {
	switch (loaded.kind) {
		case "every-source":
			return true;
		case "entry-closure":
			return loaded.files.has(file);
	}
}

function packageNameOf(specifier: string): string {
	const [first, second] = specifier.split("/");
	return first?.startsWith("@") === true && second !== undefined ? `${first}/${second}` : (first ?? specifier);
}

function bundledPackages(table: Table): ReadonlySet<string> {
	const packages = new Set<string>();
	for (const key of table.keys()) {
		const name = packageNameOf(key);
		if (name.startsWith(HOST_SCOPE)) packages.add(name);
	}
	return packages;
}

function locate(specifier: string, family: Family, bundling: Bundling, context: Context): Located {
	const packageName = packageNameOf(specifier);
	if (family === "host" && bundling.kind === "module-table" && bundling.packages.has(packageName)) {
		const importSpecifier = bundling.table.get(specifier) ?? unreadWildcardTarget(specifier, packageName, bundling.piManifest);
		if (importSpecifier === undefined) return { kind: "unbundled-subpath", package: packageName };
		const resolved = resolveTarget(importSpecifier, bundling.piManifest, context.root);
		if (!resolved.ok) return { kind: "unresolved", reason: resolved.reason };
		if (!existsSync(resolved.path)) return { kind: "unresolved", reason: `${resolved.path} does not exist on disk` };
		return { kind: "found", target: { declaration: declarationOf(resolved.path), runtime: resolved.path } };
	}
	if (!declared(context.manifest, packageName)) return { kind: "undeclared-package", package: packageName };
	const resolved = resolveSpecifier(specifier, path.join(context.root, "package.json"), context.root);
	if (!resolved.ok) return { kind: "unresolved", reason: resolved.reason };
	if (!existsSync(resolved.path)) return { kind: "unresolved", reason: `${resolved.path} does not exist on disk` };
	return { kind: "found", target: { declaration: declarationOf(resolved.path), runtime: resolved.path } };
}

function installedManifest(packageName: string, from: string): z.infer<typeof EXPORTING_MANIFEST> | undefined {
	let directory: string;
	try {
		directory = path.dirname(Bun.resolveSync(packageName, from));
	} catch {
		return undefined;
	}
	for (;;) {
		try {
			const parsed = EXPORTING_MANIFEST.safeParse(JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")));
			if (parsed.success && parsed.data.name === packageName) return parsed.data;
		} catch {}
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

function unreadWildcardTarget(specifier: string, packageName: string, piManifest: string): string | undefined {
	const subpath = specifier.slice(packageName.length + 1);
	if (subpath === "") return undefined;
	const exports = installedManifest(packageName, piManifest)?.exports ?? {};
	for (const [key, value] of Object.entries(exports)) {
		const star = key.indexOf("*");
		if (!key.startsWith("./") || star === -1 || key.indexOf("*", star + 1) !== -1) continue;
		const prefix = key.slice(2, star);
		const suffix = key.slice(star + 1);
		if (subpath.length < prefix.length + suffix.length || !subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
		if (typeof value === "string" || (isRecord(value) && typeof value.import === "string")) return undefined;
		try {
			return Bun.resolveSync(specifier, piManifest);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function classifyValueSites(
	sites: readonly Site[],
	bundling: Bundling,
	context: Context,
	bucket: UpstreamFailure[],
	targets?: Map<string, Target>,
): void {
	for (const site of sites) {
		if (!site.value) continue;
		const located = locate(site.specifier, site.family, bundling, context);
		switch (located.kind) {
			case "found":
				targets?.set(siteKey(site), located.target);
				break;
			case "unbundled-subpath":
				bucket.push({ kind: "unbundled-subpath", site: importSite(site), package: located.package });
				break;
			case "undeclared-package":
				bucket.push({ kind: "undeclared-package", site: importSite(site), package: located.package });
				break;
			case "unresolved":
				bucket.push({ kind: "unresolved-target", site: importSite(site), reason: located.reason });
				break;
		}
	}
}

function firstAccesses(accesses: readonly Access[]): Access[] {
	const first = new Map<string, Access>();
	for (const access of accesses) {
		const seen = first.get(access.name);
		if (seen === undefined || access.line < seen.line) first.set(access.name, access);
	}
	return [...first.values()];
}

async function checkSymbols(input: {
	readonly root: string;
	readonly project: TsProject;
	readonly host: TsHost;
	readonly productionSites: readonly Site[];
	readonly targets: ReadonlyMap<string, Target>;
	readonly picks: ReadonlyMap<PickUse, Target>;
	readonly failures: UpstreamFailure[];
	readonly runtimeExports: RuntimeExport[];
}): Promise<void> {
	const files = new Set([...input.targets.values(), ...input.picks.values()].map((target) => target.declaration));
	const hostProject = files.size === 0 ? undefined : await input.host.open([...files], "host");
	const checkValues = async (site: ImportSite, family: Family, module: Node, target: Target, names: readonly Access[]): Promise<void> => {
		if (names.length === 0 || hostProject === undefined) return;
		const exports = await hostProject.exportsOfFile(target.declaration);
		if (exports === undefined) {
			input.failures.push({ kind: "unresolved-target", site, reason: `TypeScript resolved no module for ${target.declaration}` });
			return;
		}
		const targetText = displayPath(input.root, target.declaration);
		for (const access of names) {
			const at = { ...site, line: access.line };
			const kind = exports.get(access.name);
			if (kind === undefined) input.failures.push({ kind: "missing-export", site: at, symbol: access.name, target: targetText });
			else if (kind === "type") input.failures.push({ kind: "type-only-export", site: at, symbol: access.name, target: targetText });
			else if (family === "host") {
				const declaredKind = (await input.project.valueKindAt(module, access.name)) ?? "value";
				input.runtimeExports.push({ site: at, module: target.runtime, symbol: access.name, kind: declaredKind });
			}
		}
	};
	for (const site of input.productionSites) {
		const target = input.targets.get(siteKey(site));
		if (target !== undefined) {
			const named = site.valueNames.map((name) => ({ name, line: site.line }));
			await checkValues(importSite(site), site.family, site.moduleSpecifier, target, firstAccesses([...named, ...site.members]));
		}
		if (site.typeNames.length === 0) continue;
		const exports = await input.project.exportsAt(site.moduleSpecifier);
		if (exports === undefined) {
			input.failures.push({
				kind: "unresolved-target",
				site: importSite(site),
				reason: `TypeScript resolved no module for '${site.specifier}'`,
			});
			continue;
		}
		for (const symbol of site.typeNames) {
			if (!exports.has(symbol))
				input.failures.push({ kind: "missing-type-export", site: importSite(site), symbol, target: site.specifier });
		}
	}
	for (const [pick, target] of input.picks) {
		const [first] = pick.members;
		if (first === undefined) continue;
		const site = { file: pick.file, line: first.line, specifier: pick.specifier };
		await checkValues(site, pick.family, pick.origin, target, firstAccesses(pick.members));
	}
}

function displayPath(root: string, file: string): string {
	const relative = relativePosix(root, file);
	return relative.startsWith("../") ? file : relative;
}

async function loadModuleTable(root: string): Promise<TableLoad> {
	const piManifest = path.join(root, "node_modules", CODING_AGENT, "package.json");
	if (!existsSync(piManifest)) return { ok: false, reason: `${root} has no installed ${CODING_AGENT} (${piManifest} does not exist)` };
	const script = path.join(path.dirname(piManifest), LEGACY_MODULE_SCRIPT);
	let loaded: unknown;
	try {
		loaded = await import(script);
	} catch (error) {
		return { ok: false, reason: `${script} cannot be imported: ${messageOf(error)}` };
	}
	if (!isRecord(loaded) || typeof loaded.collectBundledPiEntries !== "function") {
		return { ok: false, reason: `${script} exports no collectBundledPiEntries function` };
	}
	let raw: unknown;
	try {
		raw = await loaded.collectBundledPiEntries();
	} catch (error) {
		return { ok: false, reason: `${script} collectBundledPiEntries() failed: ${messageOf(error)}` };
	}
	if (!Array.isArray(raw)) return { ok: false, reason: "collectBundledPiEntries() did not return an array" };
	const entries = new Map<string, string>();
	for (const item of raw) {
		if (!isRecord(item) || typeof item.key !== "string" || typeof item.importSpecifier !== "string") {
			return { ok: false, reason: "collectBundledPiEntries() returned a malformed entry" };
		}
		entries.set(item.key, item.importSpecifier);
	}
	return { ok: true, table: entries, piManifest };
}

async function collect(context: Context, project: TsProject, files: readonly string[], production: boolean): Promise<FileFindings> {
	const findings: FileFindings = { sites: [], picks: [], partials: [] };
	for (const file of files) {
		const source = await project.sourceFile(file);
		if (source === undefined) continue;
		await collectFile(context, project, source, relativePosix(context.root, file), production, findings);
	}
	return findings;
}

async function collectFile(
	context: Context,
	project: TsProject,
	source: SourceFile,
	file: string,
	production: boolean,
	findings: FileFindings,
): Promise<void> {
	const parts: { readonly parts: SiteParts; readonly node: Node }[] = [];
	const typeReferences: Node[] = [];
	const visit = (node: Node): void => {
		const found = siteParts(node, context);
		if (found !== undefined) parts.push({ parts: found, node });
		if (production && isTypeReferenceNode(node)) typeReferences.push(node);
		node.forEachChild(visit);
	};
	visit(source);
	for (const [index, { parts: found, node }] of parts.entries()) {
		const { binding, ...rest } = found;
		const members = !production ? [] : binding !== undefined ? await bindingMembers(project, binding) : await dynamicMembers(project, node);
		findings.sites.push({ ...rest, file, line: lineOf(node), index, members });
	}
	for (const reference of typeReferences) {
		if (!isTypeReferenceNode(reference)) continue;
		const resolved = await project.resolvedSymbolName(reference.typeName);
		const [first, second] = reference.typeArguments ?? [];
		if (first === undefined) continue;
		if (resolved?.name === "Partial" && (await project.hostModuleType(first))) {
			findings.partials.push({ kind: "partial-host-module", file, line: lineOf(reference), text: snippet(reference, source) });
			continue;
		}
		if (resolved?.name !== "Pick" || second === undefined) continue;
		const origin = await typeofOrigin(project, first);
		if (origin === undefined) continue;
		const family = familyOf(origin.specifier, context);
		const names = family === undefined ? undefined : await project.stringLiteralsOfType(second);
		if (family === undefined || names === undefined) continue;
		const line = lineOf(reference);
		findings.picks.push({ file, specifier: origin.specifier, origin: origin.node, family, members: names.map((name) => ({ name, line })) });
	}
}

async function typeofOrigin(project: TsProject, typeNode: Node): Promise<{ readonly specifier: string; readonly node: Node } | undefined> {
	let current = typeNode;
	while (isParenthesizedTypeNode(current)) current = current.type;
	if (isImportTypeNode(current) && current.isTypeOf && current.qualifier === undefined) {
		const argument = current.argument;
		return isLiteralTypeNode(argument) && isStringLiteral(argument.literal)
			? { specifier: argument.literal.text, node: argument.literal }
			: undefined;
	}
	if (isTypeQueryNode(current) && isIdentifier(current.exprName)) {
		const specifier = (await project.namespaceOrigin(current.exprName))?.specifier;
		return specifier === undefined ? undefined : { specifier, node: current.exprName };
	}
	return undefined;
}

function snippet(node: Node, file: SourceFile): string {
	return node.getText(file).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

function outermost(node: Node): Node {
	let current = node;
	while (current.parent !== undefined && isParenthesizedExpression(current.parent)) current = current.parent;
	return current;
}

function literalName(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isIdentifier(node) || isStringLiteral(node)) return node.text;
	if (isComputedPropertyName(node) && isStringLiteral(node.expression)) return node.expression.text;
	return undefined;
}

function patternMembers(pattern: Node): Access[] {
	if (!isObjectBindingPattern(pattern)) return [];
	const accesses: Access[] = [];
	for (const element of pattern.elements) {
		if (element.dotDotDotToken !== undefined) continue;
		const name = literalName(element.propertyName ?? element.name);
		if (name !== undefined) accesses.push({ name, line: lineOf(element) });
	}
	return accesses;
}

async function valueUse(project: TsProject, value: Node): Promise<Access[]> {
	const top = outermost(value);
	const parent = top.parent;
	if (parent === undefined) return [];
	if (isPropertyAccessExpression(parent) && parent.expression === top) return [{ name: parent.name.text, line: lineOf(parent) }];
	if (isElementAccessExpression(parent) && parent.expression === top) {
		const name = literalName(parent.argumentExpression);
		return name === undefined ? [] : [{ name, line: lineOf(parent) }];
	}
	if (isVariableDeclaration(parent) && parent.initializer === top) return bindingMembers(project, parent.name);
	return [];
}

async function bindingMembers(project: TsProject, name: Node): Promise<Access[]> {
	if (isObjectBindingPattern(name)) return patternMembers(name);
	if (!isIdentifier(name)) return [];
	const accesses: Access[] = [];
	for (const reference of await project.referencesInFile(name)) {
		if (isIdentifier(reference)) accesses.push(...(await valueUse(project, reference)));
	}
	return accesses;
}

async function dynamicMembers(project: TsProject, call: Node): Promise<Access[]> {
	if (!isCallExpression(call)) return [];
	const parent = outermost(call).parent;
	if (parent !== undefined && isAwaitExpression(parent)) return valueUse(project, parent);
	if (parent === undefined || !isPropertyAccessExpression(parent) || parent.name.text !== "then") return [];
	const invocation = parent.parent;
	if (invocation === undefined || !isCallExpression(invocation) || invocation.expression !== parent) return [];
	const [callback] = invocation.arguments;
	if (callback === undefined || !(isArrowFunction(callback) || isFunctionExpression(callback))) return [];
	const [parameter] = callback.parameters;
	return parameter === undefined ? [] : bindingMembers(project, parameter.name);
}

function familyOf(specifier: string, context: Context): Family | undefined {
	if (specifier.startsWith(HOST_SCOPE)) return "host";
	if (!PLUGIN_SPECIFIER.test(specifier)) return undefined;
	return packageNameOf(specifier) === context.ownName ? undefined : "plugin";
}

function moduleSpecifierOf(
	node: Node | undefined,
	context: Context,
): { readonly specifier: string; readonly family: Family; readonly node: Node } | undefined {
	if (node === undefined || !isStringLiteral(node)) return undefined;
	const family = familyOf(node.text, context);
	return family === undefined ? undefined : { specifier: node.text, family, node };
}

function siteParts(node: Node, context: Context): SiteParts | undefined {
	if (isImportDeclaration(node)) {
		const module = moduleSpecifierOf(node.moduleSpecifier, context);
		if (module === undefined) return undefined;
		const clause = node.importClause;
		const valueNames: string[] = [];
		const typeNames: string[] = [];
		let value = false;
		let binding: Node | undefined;
		if (clause === undefined) {
			value = true;
		} else {
			const clauseTypeOnly = clause.phaseModifier === SyntaxKind.TypeKeyword;
			if (clause.name !== undefined) {
				if (clauseTypeOnly) typeNames.push("default");
				else {
					valueNames.push("default");
					value = true;
				}
			}
			const bindings = clause.namedBindings;
			if (bindings !== undefined) {
				if (isNamedImports(bindings)) {
					for (const element of bindings.elements) {
						const name = (element.propertyName ?? element.name).text;
						if (clauseTypeOnly || element.isTypeOnly) typeNames.push(name);
						else {
							valueNames.push(name);
							value = true;
						}
					}
				} else if (isNamespaceImport(bindings) && !clauseTypeOnly) {
					value = true;
					binding = bindings.name;
				}
			}
		}
		return { specifier: module.specifier, family: module.family, valueNames, typeNames, value, moduleSpecifier: module.node, binding };
	}
	if (isImportEqualsDeclaration(node)) {
		if (node.isTypeOnly || !isExternalModuleReference(node.moduleReference)) return undefined;
		const module = moduleSpecifierOf(node.moduleReference.expression, context);
		if (module === undefined) return undefined;
		return {
			specifier: module.specifier,
			family: module.family,
			valueNames: [],
			typeNames: [],
			value: true,
			moduleSpecifier: module.node,
			binding: node.name,
		};
	}
	if (isExportDeclaration(node)) {
		const module = moduleSpecifierOf(node.moduleSpecifier, context);
		if (module === undefined) return undefined;
		const clause = node.exportClause;
		if (clause === undefined || isNamespaceExport(clause)) {
			return {
				specifier: module.specifier,
				family: module.family,
				valueNames: [],
				typeNames: [],
				value: !node.isTypeOnly,
				moduleSpecifier: module.node,
				binding: undefined,
			};
		}
		if (!isNamedExports(clause)) return undefined;
		const valueNames: string[] = [];
		const typeNames: string[] = [];
		for (const element of clause.elements) {
			const name = (element.propertyName ?? element.name).text;
			if (node.isTypeOnly || element.isTypeOnly) typeNames.push(name);
			else valueNames.push(name);
		}
		return {
			specifier: module.specifier,
			family: module.family,
			valueNames,
			typeNames,
			value: valueNames.length > 0,
			moduleSpecifier: module.node,
			binding: undefined,
		};
	}
	if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
		const module = moduleSpecifierOf(node.arguments[0], context);
		if (module === undefined) return undefined;
		return {
			specifier: module.specifier,
			family: module.family,
			valueNames: [],
			typeNames: [],
			value: true,
			moduleSpecifier: module.node,
			binding: undefined,
		};
	}
	return undefined;
}

function declared(manifest: Manifest | undefined, name: string): boolean {
	if (manifest === undefined) return false;
	return DEPENDENCY_SECTIONS.some((section) => manifest.sections.get(section)?.has(name) === true);
}

function declarationOf(file: string): string {
	const extension = path.extname(file);
	const suffix = DECLARATION_SUFFIXES[extension];
	if (suffix === undefined) return file;
	const declaration = `${file.slice(0, -extension.length)}${suffix}`;
	return existsSync(declaration) ? declaration : file;
}

function resolveTarget(specifier: string, from: string, root: string): Resolution {
	if (path.isAbsolute(specifier)) return { ok: true, path: specifier };
	return resolveSpecifier(specifier, from, root);
}

function resolveSpecifier(specifier: string, from: string, root: string): Resolution {
	let resolved: string;
	try {
		resolved = Bun.resolveSync(specifier, from);
	} catch (error) {
		return { ok: false, reason: messageOf(error) };
	}
	const modules = path.join(root, "node_modules");
	const installed = existsSync(modules) ? realpathSync(modules) : modules;
	const real = existsSync(resolved) ? realpathSync(resolved) : resolved;
	if (real.startsWith(`${installed}${path.sep}`)) return { ok: true, path: resolved };
	return { ok: false, reason: `it resolves to ${resolved}, outside ${modules}` };
}

function importSite(site: Site): ImportSite {
	return { file: site.file, line: site.line, specifier: site.specifier };
}

function siteKey(site: Site): string {
	return `${site.file}#${site.index}`;
}

function relativePosix(root: string, file: string): string {
	return path.relative(root, file).split(path.sep).join("/");
}

function compareText(left: string, right: string): number {
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

function locationOf(failure: UpstreamFailure): { readonly file: string; readonly line: number; readonly specifier: string } {
	switch (failure.kind) {
		case "module-table-unavailable":
			return { file: "", line: 0, specifier: "" };
		case "partial-host-module":
			return { file: failure.file, line: failure.line, specifier: "" };
		default:
			return failure.site;
	}
}

function compareFailures(left: UpstreamFailure, right: UpstreamFailure): number {
	const leftSite = locationOf(left);
	const rightSite = locationOf(right);
	const byFile = compareText(leftSite.file, rightSite.file);
	if (byFile !== 0) return byFile;
	const byLine = leftSite.line - rightSite.line;
	if (byLine !== 0) return byLine;
	const bySpecifier = compareText(leftSite.specifier, rightSite.specifier);
	if (bySpecifier !== 0) return bySpecifier;
	const bySymbol = compareText("symbol" in left ? left.symbol : "", "symbol" in right ? right.symbol : "");
	if (bySymbol !== 0) return bySymbol;
	return compareText(left.kind, right.kind);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
