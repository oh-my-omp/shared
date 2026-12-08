import path from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import { isAsExpression, isParenthesizedExpression, isTypeAssertion } from "typescript/unstable/ast/is";
import { lineComments, markerAt } from "./markers.ts";
import type { GateFailure } from "./model.ts";
import { lineOf, type TsProject } from "./ts-project.ts";

type ChainedCastFailure = Extract<GateFailure, { readonly kind: "unmarked-chained-cast" }>;

const SAFETY = /^SAFETY:\s*\S/;
const TEXT_LIMIT = 120;

function isCast(node: Node): boolean {
	return isAsExpression(node) || isTypeAssertion(node);
}

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function castOperand(node: Node): Node | undefined {
	if (isAsExpression(node) || isTypeAssertion(node)) return skipParentheses(node.expression);
	return undefined;
}

function isChained(node: Node): boolean {
	const operand = castOperand(node);
	return operand !== undefined && isCast(operand);
}

function parentOutsideParentheses(node: Node): Node | undefined {
	let current: Node | undefined = node.parent;
	while (current !== undefined && isParenthesizedExpression(current)) current = current.parent;
	return current;
}

function consumedByCast(node: Node): boolean {
	const parent = parentOutsideParentheses(node);
	return parent !== undefined && castOperand(parent) === node;
}

function castText(node: Node, file: SourceFile): string {
	return node.getText(file).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

function fileFailures(file: SourceFile, relative: string): ChainedCastFailure[] {
	const casts: Node[] = [];
	const visit = (node: Node): void => {
		if (isCast(node)) casts.push(node);
		node.forEachChild(visit);
	};
	file.forEachChild(visit);
	const comments = lineComments(file);
	const failures: ChainedCastFailure[] = [];
	for (const node of casts) {
		if (!isChained(node) || consumedByCast(node) || markerAt(comments, node, SAFETY) !== undefined) continue;
		failures.push({ kind: "unmarked-chained-cast", file: relative, line: lineOf(node), text: castText(node, file) });
	}
	return failures;
}

function compare(a: ChainedCastFailure, b: ChainedCastFailure): number {
	if (a.file !== b.file) return a.file < b.file ? -1 : 1;
	return a.line - b.line;
}

export async function checkChainedCasts(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly project: TsProject;
}): Promise<GateFailure[]> {
	const failures: ChainedCastFailure[] = [];
	for (const entry of input.production) {
		const absolute = path.resolve(input.root, entry);
		const file = await input.project.sourceFile(absolute);
		if (file === undefined) continue;
		const relative = path.relative(input.root, absolute).split(path.sep).join("/");
		failures.push(...fileFailures(file, relative));
	}
	failures.sort(compare);
	return failures;
}
