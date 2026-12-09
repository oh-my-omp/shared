import path from "node:path";
import type { CallExpression, Node, SourceFile } from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isIdentifier,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isMetaProperty,
	isNoSubstitutionTemplateLiteral,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import type { GateFailure, HostReach } from "./model.ts";
import { type HostOwner, lineOf, type TsProject } from "./ts-project.ts";

export type HostInternalsFailure = Extract<GateFailure, { readonly kind: "host-internals-outside-boundary" | "host-internals-unprobed" }>;

type Subjects = readonly [string, ...string[]];

type Reach = { readonly reach: HostReach; readonly subjects: Subjects };

type SourceReach = Reach & { readonly call: CallExpression };

const PROBE_TEST = /^host-[^/]*\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/;
const BOUNDARY_SOURCE = /^host-[^/]*\.(?:ts|tsx|mts|cts)$/;
const HOST_SCOPE = "@oh-my-pi/";
const HOST_PATH = /\/node_modules\/@oh-my-pi\/([^/]+)\/(?:dist\/types\/|dist\/|src\/)?(.*)$/;
const SOURCE_EXTENSION = /(?:\.d)?\.[cm]?[jt]sx?$/;
const TEXT_LIMIT = 120;
const ALIAS_DEPTH = 8;

export function probeTests(tests: readonly string[]): string[] {
	return tests.filter((file) => PROBE_TEST.test(path.posix.basename(file)));
}

function relativePosix(root: string, file: string): string {
	return path.relative(root, file).split(path.sep).join("/");
}

function moduleSpecifiers(source: SourceFile): Node[] {
	const found: Node[] = [];
	const visit = (node: Node): void => {
		if (isImportDeclaration(node)) found.push(node.moduleSpecifier);
		else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined) found.push(node.moduleSpecifier);
		else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference))
			found.push(node.moduleReference.expression);
		else if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword && node.arguments[0] !== undefined) {
			found.push(node.arguments[0]);
		}
		node.forEachChild(visit);
	};
	visit(source);
	return found.filter((node) => isStringLiteral(node));
}

async function probedModules(root: string, probes: readonly string[], project: TsProject): Promise<ReadonlySet<string>> {
	const probed = new Set<string>();
	for (const probe of probes) {
		const source = await project.sourceFile(path.join(root, probe));
		if (source === undefined) continue;
		for (const specifier of moduleSpecifiers(source)) {
			const target = await project.moduleFileAt(specifier);
			if (target !== undefined) probed.add(relativePosix(root, target));
		}
	}
	return probed;
}

function memberCall(call: CallExpression, owner: string, member: string): boolean {
	const callee = call.expression;
	return (
		isPropertyAccessExpression(callee) && callee.name.text === member && isIdentifier(callee.expression) && callee.expression.text === owner
	);
}

function resolvedHostSpecifier(call: CallExpression): string | undefined {
	const callee = call.expression;
	if (!isPropertyAccessExpression(callee) || callee.name.text !== "resolve" || !isMetaProperty(callee.expression)) return undefined;
	const [specifier] = call.arguments;
	return specifier !== undefined && isStringLiteral(specifier) && specifier.text.startsWith(HOST_SCOPE) ? specifier.text : undefined;
}

function kebab(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
		.toLowerCase();
}

function packageStem(pkg: string, subpath: string): string {
	const segments = subpath
		.replace(SOURCE_EXTENSION, "")
		.split("/")
		.filter((segment) => segment !== "" && segment !== "index");
	return segments.at(-1) ?? pkg;
}

function specifierStem(specifier: string): string {
	const [pkg = "", ...subpath] = specifier.slice(HOST_SCOPE.length).split("/");
	return packageStem(pkg, subpath.join("/"));
}

function ownerStem(owner: HostOwner): string {
	if (owner.kind === "declaration") return kebab(owner.name);
	const [, pkg = "", subpath = ""] = HOST_PATH.exec(owner.file.replaceAll("\\", "/")) ?? [];
	return packageStem(pkg, subpath);
}

function subjectsOf(owners: readonly HostOwner[]): Subjects | undefined {
	const [first, ...rest] = [...new Set(owners.map(ownerStem))];
	return first === undefined ? undefined : [first, ...rest];
}

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

async function literalKey(project: TsProject, key: Node | undefined): Promise<string | undefined> {
	if (key === undefined) return undefined;
	const node = skipParentheses(key);
	if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	return project.stringLiteralType(node);
}

async function prototypeOwners(project: TsProject, expression: Node, depth: number): Promise<readonly HostOwner[]> {
	const target = skipParentheses(expression);
	if (isPropertyAccessExpression(target) && target.name.text === "prototype") return project.hostOwners(target.expression);
	if (isCallExpression(target) && (memberCall(target, "Object", "getPrototypeOf") || memberCall(target, "Reflect", "getPrototypeOf"))) {
		const [owner] = target.arguments;
		return owner === undefined ? [] : project.hostOwners(owner);
	}
	if (!isIdentifier(target) || depth >= ALIAS_DEPTH) return [];
	const initializer = await project.constInitializer(target);
	return initializer === undefined ? [] : prototypeOwners(project, initializer, depth + 1);
}

async function reachOf(project: TsProject, call: CallExpression): Promise<Reach | undefined> {
	const resolved = resolvedHostSpecifier(call);
	if (resolved !== undefined) return { reach: "import-meta-resolve", subjects: [specifierStem(resolved)] };
	const [target, key] = call.arguments;
	if (target === undefined) return undefined;
	if (memberCall(call, "Reflect", "get")) {
		const name = await literalKey(project, key);
		const subjects = name === undefined ? undefined : subjectsOf(await project.hostOwnersHiding(target, name));
		return subjects === undefined ? undefined : { reach: "reflect-get", subjects };
	}
	if (memberCall(call, "Object", "defineProperty")) {
		const subjects = subjectsOf(await prototypeOwners(project, target, 0));
		return subjects === undefined ? undefined : { reach: "define-property", subjects };
	}
	return undefined;
}

async function reachesOf(project: TsProject, source: SourceFile): Promise<SourceReach[]> {
	const calls: CallExpression[] = [];
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		node.forEachChild(visit);
	};
	visit(source);
	const reaches: SourceReach[] = [];
	for (const call of calls) {
		const reach = await reachOf(project, call);
		if (reach !== undefined) reaches.push({ ...reach, call });
	}
	return reaches;
}

export async function checkHostInternals(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly tests: readonly string[];
	readonly project: TsProject;
}): Promise<HostInternalsFailure[]> {
	const probes = probeTests(input.tests);
	const probed = await probedModules(input.root, probes, input.project);
	const failures: HostInternalsFailure[] = [];
	for (const absolute of input.production) {
		const source = await input.project.sourceFile(absolute);
		if (source === undefined) continue;
		const file = relativePosix(input.root, absolute);
		const base = path.posix.basename(file);
		const named = BOUNDARY_SOURCE.test(base) || probed.has(file);
		const stem = base.replace(SOURCE_EXTENSION, "");
		for (const { reach, subjects, call } of await reachesOf(input.project, source)) {
			const inBoundary = named || subjects.includes(stem);
			if (inBoundary && probes.length > 0) continue;
			const line = lineOf(call);
			const text = call.getText(source).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
			failures.push(
				inBoundary
					? { kind: "host-internals-unprobed", file, line, reach, text }
					: { kind: "host-internals-outside-boundary", file, line, reach, subject: subjects[0], text },
			);
		}
	}
	return failures.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1));
}
