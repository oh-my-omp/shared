import path from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
	isArrayLiteralExpression,
	isBinaryExpression,
	isBindingElement,
	isCallExpression,
	isComputedPropertyName,
	isElementAccessExpression,
	isIdentifier,
	isObjectBindingPattern,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPrefixUnaryExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isShorthandPropertyAssignment,
	isStringLiteral,
	isTypeOfExpression,
	isVariableDeclaration,
} from "typescript/unstable/ast/is";
import type { GateFailure, ToolEntryConstruction, ToolEntryReason } from "./model.ts";
import { lineOf, type TsProject } from "./ts-project.ts";

type ToolEntryFailure = Extract<GateFailure, { readonly kind: "tool-entry-bypass" }>;

type Site = { readonly source: SourceFile; readonly file: string; readonly failures: ToolEntryFailure[] };

const REGISTER_TOOL = "registerTool";
const CUSTOM_TOOLS = "customTools";
const ENTRY_HOME = /(?:^|\/)tool-entry\.ts$/;
const ALIAS_DEPTH = 8;
const TEXT_LIMIT = 120;
const ASSIGNMENTS: ReadonlySet<SyntaxKind> = new Set([
	SyntaxKind.EqualsToken,
	SyntaxKind.QuestionQuestionEqualsToken,
	SyntaxKind.BarBarEqualsToken,
	SyntaxKind.AmpersandAmpersandEqualsToken,
]);
const COMPARISONS: ReadonlySet<SyntaxKind> = new Set([
	SyntaxKind.EqualsEqualsEqualsToken,
	SyntaxKind.ExclamationEqualsEqualsToken,
	SyntaxKind.EqualsEqualsToken,
	SyntaxKind.ExclamationEqualsToken,
]);
const GROWERS: Readonly<Record<string, number>> = { push: 0, unshift: 0, splice: 2 };

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function outermost(node: Node): Node {
	let current = node;
	while (current.parent !== undefined && isParenthesizedExpression(current.parent)) current = current.parent;
	return current;
}

function keyText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isIdentifier(node) || isStringLiteral(node)) return node.text;
	if (isComputedPropertyName(node) && isStringLiteral(node.expression)) return node.expression.text;
	return undefined;
}

function memberName(node: Node): string | undefined {
	if (isPropertyAccessExpression(node)) return node.name.text;
	if (isElementAccessExpression(node)) return keyText(node.argumentExpression);
	return undefined;
}

function fail(site: Site, construction: ToolEntryConstruction, reason: ToolEntryReason, at: Node): void {
	const text = at.getText(site.source).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
	site.failures.push({ kind: "tool-entry-bypass", file: site.file, line: lineOf(at), construction, reason, text });
}

async function entryName(project: TsProject, node: Node | undefined): Promise<string | undefined> {
	if (node === undefined) return undefined;
	const call = skipParentheses(node);
	if (!isCallExpression(call)) return undefined;
	const resolved = await project.resolvedSymbolName(call.expression);
	return resolved?.file !== undefined && ENTRY_HOME.test(resolved.file.split(path.sep).join("/")) ? resolved.name : undefined;
}

export async function isEntryCall(project: TsProject, node: Node | undefined): Promise<boolean> {
	return (await entryName(project, node)) === "omompTool";
}

async function isRegisterEntryCall(project: TsProject, node: Node | undefined): Promise<boolean> {
	const name = await entryName(project, node);
	return name === "omompTool" || name === "nativeToolIncrement";
}

async function isHostRegisterTool(project: TsProject, reference: Node): Promise<boolean> {
	const named = isElementAccessExpression(reference) ? undefined : await project.resolvedSymbolName(reference);
	if (named?.owner === "ExtensionAPI") return true;
	const receiver = isPropertyAccessExpression(reference) || isElementAccessExpression(reference) ? reference.expression : undefined;
	if (receiver === undefined) return false;
	return (await project.hasPropertyOnType(receiver, REGISTER_TOOL)) && (await project.hasPropertyOnType(receiver, "on"));
}

function inspectionOnly(parent: Node, top: Node): boolean {
	if (isTypeOfExpression(parent)) return true;
	if (isPrefixUnaryExpression(parent) && parent.operator === SyntaxKind.ExclamationToken) return true;
	return isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind) && (parent.left === top || parent.right === top);
}

async function checkRegisterUse(project: TsProject, site: Site, reference: Node, depth: number): Promise<void> {
	const top = outermost(reference);
	const parent = top.parent;
	if (parent === undefined) return;
	if (isCallExpression(parent) && parent.expression === top) {
		if (!(await isRegisterEntryCall(project, parent.arguments[0]))) fail(site, REGISTER_TOOL, "argument-not-wrapped", parent);
		return;
	}
	if (inspectionOnly(parent, top)) return;
	if (isVariableDeclaration(parent) && parent.initializer === top && depth < ALIAS_DEPTH) {
		if (isIdentifier(parent.name)) {
			await checkAlias(project, site, parent.name, depth + 1);
			return;
		}
	}
	fail(site, REGISTER_TOOL, "method-taken", parent);
}

async function checkAlias(project: TsProject, site: Site, name: Node, depth: number): Promise<void> {
	for (const reference of await project.referencesInFile(name)) {
		if (isIdentifier(reference)) await checkRegisterUse(project, site, reference, depth);
	}
}

async function checkRegisterTool(project: TsProject, site: Site, node: Node): Promise<void> {
	if ((isPropertyAccessExpression(node) || isElementAccessExpression(node)) && memberName(node) === REGISTER_TOOL) {
		if (await isHostRegisterTool(project, node)) await checkRegisterUse(project, site, node, 0);
		return;
	}
	if (!isBindingElement(node) || !isObjectBindingPattern(node.parent)) return;
	const alias = node.name;
	if (keyText(node.propertyName ?? alias) !== REGISTER_TOOL || alias === undefined || !isIdentifier(alias)) return;
	if ((await project.resolvedSymbolName(alias))?.owner !== "ExtensionAPI") return;
	await checkAlias(project, site, alias, 1);
}

async function checkToolsValue(project: TsProject, site: Site, value: Node, at: Node): Promise<void> {
	const array = skipParentheses(value);
	if (!isArrayLiteralExpression(array)) {
		fail(site, CUSTOM_TOOLS, "not-array-literal", at);
		return;
	}
	for (const element of array.elements) {
		if (!(await isEntryCall(project, element))) {
			fail(site, CUSTOM_TOOLS, "element-not-wrapped", at);
			return;
		}
	}
}

function assignmentTarget(literal: Node): boolean {
	const top = outermost(literal);
	const parent = top.parent;
	return parent !== undefined && isBinaryExpression(parent) && parent.left === top && parent.operatorToken.kind === SyntaxKind.EqualsToken;
}

async function checkCustomTools(project: TsProject, site: Site, node: Node): Promise<void> {
	if (isPropertyAssignment(node) && keyText(node.name) === CUSTOM_TOOLS) {
		if (isObjectLiteralExpression(node.parent) && !assignmentTarget(node.parent))
			await checkToolsValue(project, site, node.initializer, node);
		return;
	}
	if (isShorthandPropertyAssignment(node) && keyText(node.name) === CUSTOM_TOOLS) {
		if (isObjectLiteralExpression(node.parent) && !assignmentTarget(node.parent)) fail(site, CUSTOM_TOOLS, "shorthand", node);
		return;
	}
	if (isBinaryExpression(node) && ASSIGNMENTS.has(node.operatorToken.kind) && memberName(skipParentheses(node.left)) === CUSTOM_TOOLS) {
		await checkToolsValue(project, site, node.right, node);
		return;
	}
	if (!isCallExpression(node)) return;
	const callee = skipParentheses(node.expression);
	if (!isPropertyAccessExpression(callee)) return;
	const from = GROWERS[callee.name.text];
	if (from === undefined || memberName(skipParentheses(callee.expression)) !== CUSTOM_TOOLS) return;
	for (const argument of node.arguments.slice(from)) {
		if (!(await isEntryCall(project, argument))) {
			fail(site, CUSTOM_TOOLS, "mutated", node);
			return;
		}
	}
}

export async function checkToolEntry(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly project: TsProject;
}): Promise<GateFailure[]> {
	const failures: ToolEntryFailure[] = [];
	for (const absolute of input.production) {
		const source = await input.project.sourceFile(absolute);
		if (source === undefined) continue;
		const site: Site = { source, file: path.relative(input.root, absolute).split(path.sep).join("/"), failures };
		const nodes: Node[] = [];
		const visit = (node: Node): void => {
			nodes.push(node);
			node.forEachChild(visit);
		};
		visit(source);
		for (const node of nodes) {
			await checkRegisterTool(input.project, site, node);
			await checkCustomTools(input.project, site, node);
		}
	}
	return failures.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1));
}
