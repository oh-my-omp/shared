import path from "node:path";
import type { Node, ObjectLiteralExpression } from "typescript/unstable/ast";
import { NodeFlags, SyntaxKind } from "typescript/unstable/ast";
import {
	isArrayLiteralExpression,
	isArrowFunction,
	isAsExpression,
	isBinaryExpression,
	isBlock,
	isCallExpression,
	isClassDeclaration,
	isClassExpression,
	isComputedPropertyName,
	isElementAccessExpression,
	isFunctionDeclaration,
	isFunctionExpression,
	isGetAccessorDeclaration,
	isIdentifier,
	isMethodDeclaration,
	isNonNullExpression,
	isNoSubstitutionTemplateLiteral,
	isNumericLiteral,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isReturnStatement,
	isSatisfiesExpression,
	isSetAccessorDeclaration,
	isShorthandPropertyAssignment,
	isSpreadAssignment,
	isSpreadElement,
	isStringLiteral,
	isTemplateExpression,
	isTypeAssertion,
	isVariableDeclaration,
	isVariableDeclarationList,
} from "typescript/unstable/ast/is";
import { descriptionProblems } from "../../src/tool-entry.ts";
import type { GateFailure } from "./model.ts";
import { isEntryCall } from "./tool-entry.ts";
import { lineOf, type TsProject } from "./ts-project.ts";

type Member = { readonly kind: "value"; readonly node: Node } | { readonly kind: "absent" } | { readonly kind: "unknown" };

const DEPTH = 32;
const TRIMS: Readonly<Record<string, (text: string) => string>> = {
	trim: (text) => text.trim(),
	trimStart: (text) => text.trimStart(),
	trimEnd: (text) => text.trimEnd(),
};

function unwrap(node: Node): Node {
	let current = node;
	while (
		isParenthesizedExpression(current) ||
		isAsExpression(current) ||
		isSatisfiesExpression(current) ||
		isNonNullExpression(current) ||
		isTypeAssertion(current)
	) {
		current = current.expression;
	}
	return current;
}

function keyText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isIdentifier(node) || isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (isComputedPropertyName(node) && isStringLiteral(node.expression)) return node.expression.text;
	return undefined;
}

function nestedFunction(node: Node): boolean {
	return (
		isFunctionDeclaration(node) ||
		isFunctionExpression(node) ||
		isArrowFunction(node) ||
		isMethodDeclaration(node) ||
		isGetAccessorDeclaration(node) ||
		isSetAccessorDeclaration(node) ||
		isClassDeclaration(node) ||
		isClassExpression(node)
	);
}

function soleReturn(body: Node | undefined): Node | undefined {
	if (body === undefined) return undefined;
	if (!isBlock(body)) return body;
	const returned: Node[] = [];
	const visit = (node: Node): void => {
		if (isReturnStatement(node)) {
			if (node.expression !== undefined) returned.push(node.expression);
			return;
		}
		if (nestedFunction(node)) return;
		node.forEachChild(visit);
	};
	body.forEachChild(visit);
	return returned.length === 1 ? returned[0] : undefined;
}

function functionBody(declaration: Node | undefined): Node | undefined {
	if (declaration === undefined) return undefined;
	if (isFunctionDeclaration(declaration)) return declaration.body;
	if (!isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
	const initializer = unwrap(declaration.initializer);
	return isArrowFunction(initializer) || isFunctionExpression(initializer) ? initializer.body : undefined;
}

async function initializerOf(project: TsProject, declaration: Node | undefined): Promise<Node | undefined> {
	if (declaration === undefined) return undefined;
	if (isVariableDeclaration(declaration)) {
		const list = declaration.parent;
		return isVariableDeclarationList(list) && list.flags & NodeFlags.Const ? declaration.initializer : undefined;
	}
	if (isPropertyAssignment(declaration)) return declaration.initializer;
	if (isShorthandPropertyAssignment(declaration)) return initializerOf(project, await project.valueDeclaration(declaration));
	return undefined;
}

async function referenced(project: TsProject, node: Node): Promise<Node | undefined> {
	return initializerOf(project, await project.valueDeclaration(node));
}

async function objectOf(project: TsProject, node: Node, depth: number): Promise<ObjectLiteralExpression | undefined> {
	if (depth > DEPTH) return undefined;
	const current = unwrap(node);
	if (isObjectLiteralExpression(current)) return current;
	if (isIdentifier(current) || isPropertyAccessExpression(current)) {
		const value = await referenced(project, current);
		return value === undefined ? undefined : objectOf(project, value, depth + 1);
	}
	if (isCallExpression(current)) {
		const returned = soleReturn(functionBody(await project.valueDeclaration(current.expression)));
		return returned === undefined ? undefined : objectOf(project, returned, depth + 1);
	}
	return undefined;
}

async function memberOf(project: TsProject, object: ObjectLiteralExpression, name: string, depth: number): Promise<Member> {
	for (const property of [...object.properties].reverse()) {
		if (isSpreadAssignment(property)) {
			const inner = await objectOf(project, property.expression, depth + 1);
			if (inner === undefined) return { kind: "unknown" };
			const found = await memberOf(project, inner, name, depth + 1);
			if (found.kind !== "absent") return found;
			continue;
		}
		if (keyText(property.name) !== name) continue;
		if (isPropertyAssignment(property)) return { kind: "value", node: property.initializer };
		const value = isShorthandPropertyAssignment(property)
			? await referenced(project, property)
			: isGetAccessorDeclaration(property)
				? soleReturn(property.body)
				: undefined;
		return value === undefined ? { kind: "unknown" } : { kind: "value", node: value };
	}
	return { kind: "absent" };
}

async function arrayElements(project: TsProject, node: Node, depth: number): Promise<readonly Node[] | undefined> {
	if (depth > DEPTH) return undefined;
	const current = unwrap(node);
	if (isArrayLiteralExpression(current)) {
		const elements: Node[] = [];
		for (const element of current.elements) {
			if (!isSpreadElement(element)) {
				elements.push(element);
				continue;
			}
			const spread = await arrayElements(project, element.expression, depth + 1);
			if (spread === undefined) return undefined;
			elements.push(...spread);
		}
		return elements;
	}
	if (isIdentifier(current) || isPropertyAccessExpression(current)) {
		const value = await referenced(project, current);
		return value === undefined ? undefined : arrayElements(project, value, depth + 1);
	}
	return undefined;
}

async function evaluateCall(project: TsProject, call: Node, depth: number): Promise<string | undefined> {
	if (!isCallExpression(call) || !isPropertyAccessExpression(call.expression)) return undefined;
	const method = call.expression.name.text;
	const trim = TRIMS[method];
	if (trim !== undefined && call.arguments.length === 0) {
		const receiver = await evaluate(project, call.expression.expression, depth + 1);
		return receiver === undefined ? undefined : trim(receiver);
	}
	if (method !== "join" || call.arguments.length > 1) return undefined;
	const elements = await arrayElements(project, call.expression.expression, depth + 1);
	if (elements === undefined) return undefined;
	const separatorNode = call.arguments[0];
	const separator = separatorNode === undefined ? "," : await evaluate(project, separatorNode, depth + 1);
	if (separator === undefined) return undefined;
	const parts: string[] = [];
	for (const element of elements) {
		const part = await evaluate(project, element, depth + 1);
		if (part === undefined) return undefined;
		parts.push(part);
	}
	return parts.join(separator);
}

async function evaluate(project: TsProject, node: Node, depth: number): Promise<string | undefined> {
	if (depth > DEPTH) return undefined;
	const current = unwrap(node);
	if (isStringLiteral(current) || isNoSubstitutionTemplateLiteral(current)) return current.text;
	if (isNumericLiteral(current)) return String(Number(current.text));
	if (isTemplateExpression(current)) {
		let joined = current.head.text;
		for (const span of current.templateSpans) {
			const part = await evaluate(project, span.expression, depth + 1);
			if (part === undefined) return undefined;
			joined += part + span.literal.text;
		}
		return joined;
	}
	if (isBinaryExpression(current) && current.operatorToken.kind === SyntaxKind.PlusToken) {
		const left = await evaluate(project, current.left, depth + 1);
		const right = left === undefined ? undefined : await evaluate(project, current.right, depth + 1);
		return left === undefined || right === undefined ? undefined : left + right;
	}
	if (isIdentifier(current) || isPropertyAccessExpression(current)) {
		const value = await referenced(project, current);
		return value === undefined ? undefined : evaluate(project, value, depth + 1);
	}
	if (isCallExpression(current)) return evaluateCall(project, current, depth);
	if (isElementAccessExpression(current) && isNumericLiteral(current.argumentExpression)) {
		const element = (await arrayElements(project, current.expression, depth + 1))?.[Number(current.argumentExpression.text)];
		return element === undefined ? undefined : evaluate(project, element, depth + 1);
	}
	return undefined;
}

async function memberText(project: TsProject, object: ObjectLiteralExpression, name: string): Promise<string | undefined> {
	const member = await memberOf(project, object, name, 0);
	return member.kind === "value" ? evaluate(project, member.node, 0) : undefined;
}

export async function checkToolDescriptions(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly project: TsProject;
}): Promise<GateFailure[]> {
	const failures: GateFailure[] = [];
	for (const absolute of input.production) {
		const source = await input.project.sourceFile(absolute);
		if (source === undefined) continue;
		const file = path.relative(input.root, absolute).split(path.sep).join("/");
		const calls: Node[] = [];
		const visit = (node: Node): void => {
			if (isCallExpression(node)) calls.push(node);
			node.forEachChild(visit);
		};
		visit(source);
		for (const call of calls) {
			if (!isCallExpression(call) || !(await isEntryCall(input.project, call))) continue;
			const argument = call.arguments[0];
			const object = argument === undefined ? undefined : await objectOf(input.project, argument, 0);
			if (object === undefined) continue;
			const tool = await memberText(input.project, object, "name");
			const description = await memberText(input.project, object, "description");
			if (tool === undefined || description === undefined) continue;
			for (const problem of descriptionProblems(tool, description)) {
				failures.push({ kind: "tool-description", file, line: lineOf(call), tool, problem });
			}
		}
	}
	return failures;
}
