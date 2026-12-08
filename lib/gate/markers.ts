import { type Node, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import { isClassDeclaration, isClassExpression, isStatement } from "typescript/unstable/ast/is";
import { type CommentKind, forEachLeadingCommentRange, forEachTrailingCommentRange } from "typescript/unstable/ast/scanner";
import { lineOf } from "./ts-project.ts";

type Comment = { readonly start: number; readonly end: number; readonly line: number };

type Line = { readonly start: number; readonly text: string };

export type LineComments = {
	readonly file: SourceFile;
	readonly lines: readonly Line[];
	readonly comments: readonly Comment[];
};

function lineTable(file: SourceFile): readonly Line[] {
	const starts = file.getLineStarts();
	return starts.map((start, index) => {
		const next = index + 1 < starts.length ? starts[index + 1] : undefined;
		return { start, text: file.text.slice(start, next ?? file.text.length) };
	});
}

export function lineComments(file: SourceFile): LineComments {
	const comments = new Map<number, Comment>();
	const record = (start: number, end: number, kind: CommentKind): undefined => {
		if (kind === SyntaxKind.SingleLineCommentTrivia && !comments.has(start)) {
			comments.set(start, { start, end, line: file.getLineAndCharacterOfPosition(start).line + 1 });
		}
		return undefined;
	};
	const visit = (node: Node): void => {
		forEachLeadingCommentRange(file.text, node.pos, record);
		forEachTrailingCommentRange(file.text, node.end, record);
		node.forEachChild(visit);
	};
	file.forEachChild(visit);
	return { file, lines: lineTable(file), comments: [...comments.values()] };
}

function containingStatement(node: Node): Node | undefined {
	let current: Node | undefined = node.parent;
	while (current !== undefined) {
		if (isStatement(current) || isClassDeclaration(current.parent) || isClassExpression(current.parent)) return current;
		current = current.parent;
	}
	return undefined;
}

function trailingMarker(index: LineComments, line: number, from: number, pattern: RegExp): RegExpExecArray | undefined {
	for (const comment of index.comments) {
		if (comment.line !== line || comment.start < from) continue;
		const match = pattern.exec(index.file.text.slice(comment.start + 2, comment.end).trim());
		if (match !== null) return match;
	}
	return undefined;
}

function wholeLineMarker(index: LineComments, at: number, pattern: RegExp): RegExpExecArray | undefined {
	const line = index.lines[at];
	if (line === undefined) return undefined;
	const trimmed = line.text.trim();
	if (!trimmed.startsWith("//")) return undefined;
	const start = line.start + (line.text.length - line.text.trimStart().length);
	if (!index.comments.some((candidate) => candidate.start === start)) return undefined;
	return pattern.exec(trimmed.slice(2).trim()) ?? undefined;
}

export function markerAt(index: LineComments, node: Node, pattern: RegExp): RegExpExecArray | undefined {
	const line = lineOf(node);
	const trailing = trailingMarker(index, line, node.getStart(index.file), pattern);
	if (trailing !== undefined) return trailing;
	const above = wholeLineMarker(index, line - 2, pattern);
	if (above !== undefined) return above;
	const statement = containingStatement(node);
	return statement === undefined ? undefined : wholeLineMarker(index, lineOf(statement) - 2, pattern);
}
