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
import { lineOf, type TsProject } from "./ts-project.ts";

type HostInternalsFailure = Extract<GateFailure, { readonly kind: "host-internals-outside-boundary" | "host-internals-unprobed" }>;

type Reach = { readonly reach: HostReach; readonly call: CallExpression };

const PROBE_TEST = /^host-[^/]*\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/;
const BOUNDARY_SOURCE = /^host-[^/]*\.(?:ts|tsx|mts|cts)$/;
const HOST_SCOPE = "@oh-my-pi/";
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

function resolvesHostSpecifier(call: CallExpression): boolean {
	const callee = call.expression;
	if (!isPropertyAccessExpression(callee) || callee.name.text !== "resolve" || !isMetaProperty(callee.expression)) return false;
	const [specifier] = call.arguments;
	return specifier !== undefined && isStringLiteral(specifier) && specifier.text.startsWith(HOST_SCOPE);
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

async function hostPrototype(project: TsProject, expression: Node, depth: number): Promise<boolean> {
	const target = skipParentheses(expression);
	if (isPropertyAccessExpression(target) && target.name.text === "prototype") return project.hostDeclaredType(target.expression);
	if (isCallExpression(target) && (memberCall(target, "Object", "getPrototypeOf") || memberCall(target, "Reflect", "getPrototypeOf"))) {
		const [owner] = target.arguments;
		return owner !== undefined && project.hostDeclaredType(owner);
	}
	if (!isIdentifier(target) || depth >= ALIAS_DEPTH) return false;
	const initializer = await project.constInitializer(target);
	return initializer !== undefined && hostPrototype(project, initializer, depth + 1);
}

async function reachOf(project: TsProject, call: CallExpression): Promise<HostReach | undefined> {
	if (resolvesHostSpecifier(call)) return "import-meta-resolve";
	const [target, key] = call.arguments;
	if (target === undefined) return undefined;
	if (memberCall(call, "Reflect", "get")) {
		const name = await literalKey(project, key);
		return name !== undefined && (await project.hostMemberHidden(target, name)) ? "reflect-get" : undefined;
	}
	if (memberCall(call, "Object", "defineProperty")) return (await hostPrototype(project, target, 0)) ? "define-property" : undefined;
	return undefined;
}

async function reachesOf(project: TsProject, source: SourceFile): Promise<Reach[]> {
	const calls: CallExpression[] = [];
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		node.forEachChild(visit);
	};
	visit(source);
	const reaches: Reach[] = [];
	for (const call of calls) {
		const reach = await reachOf(project, call);
		if (reach !== undefined) reaches.push({ reach, call });
	}
	return reaches;
}

export async function checkHostInternals(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly tests: readonly string[];
	readonly project: TsProject;
}): Promise<GateFailure[]> {
	const probed = await probedModules(input.root, probeTests(input.tests), input.project);
	const failures: HostInternalsFailure[] = [];
	for (const absolute of input.production) {
		const source = await input.project.sourceFile(absolute);
		if (source === undefined) continue;
		const file = relativePosix(input.root, absolute);
		const reaches = await reachesOf(input.project, source);
		if (reaches.length === 0 || probed.has(file)) continue;
		const kind = BOUNDARY_SOURCE.test(path.posix.basename(file)) ? "host-internals-unprobed" : "host-internals-outside-boundary";
		for (const { reach, call } of reaches) {
			const text = call.getText(source).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
			failures.push({ kind, file, line: lineOf(call), reach, text });
		}
	}
	return failures.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1));
}
