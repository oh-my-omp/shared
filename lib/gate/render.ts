import path from "node:path";
import { type Node, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import {
	isBinaryExpression,
	isCallExpression,
	isComputedPropertyName,
	isElementAccessExpression,
	isGetAccessorDeclaration,
	isIdentifier,
	isMethodDeclaration,
	isNoSubstitutionTemplateLiteral,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertyDeclaration,
	isShorthandPropertyAssignment,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import type { GateFailure } from "./model.ts";
import { lineOf, type TsProject } from "./ts-project.ts";

type RenderFailure = Extract<GateFailure, { readonly kind: "widget-string-array" | "renderer-rows" }>;

type Site =
	| { readonly kind: "widget-content"; readonly call: Node; readonly content: Node }
	| { readonly kind: "renderer"; readonly renderer: string; readonly at: Node; readonly value: Node };

const TEXT_LIMIT = 120;

const RENDERER_PROPERTIES: Readonly<Record<string, true>> = { renderCall: true, renderResult: true };

const RENDERER_ARGUMENTS: Readonly<Record<string, number>> = {
	registerMessageRenderer: 1,
	registerAssistantThinkingRenderer: 0,
	custom: 0,
	setWidget: 1,
};

function literalText(node: Node): string | undefined {
	return isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
}

function nameText(name: Node): string | undefined {
	if (isIdentifier(name)) return name.text;
	if (isComputedPropertyName(name)) return literalText(name.expression);
	return literalText(name);
}

function calledName(callee: Node): string | undefined {
	if (isPropertyAccessExpression(callee)) return nameText(callee.name);
	return isIdentifier(callee) ? callee.text : undefined;
}

function propertySite(name: Node, at: Node, value: Node): Site | undefined {
	const renderer = nameText(name);
	if (renderer === undefined || RENDERER_PROPERTIES[renderer] !== true) return undefined;
	return { kind: "renderer", renderer, at, value };
}

function callSites(node: Node): Site[] {
	if (!isCallExpression(node)) return [];
	const name = calledName(node.expression);
	if (name === undefined) return [];
	const sites: Site[] = [];
	const content = node.arguments[1];
	if (name === "setWidget" && content !== undefined) sites.push({ kind: "widget-content", call: node, content });
	const index = Object.hasOwn(RENDERER_ARGUMENTS, name) ? RENDERER_ARGUMENTS[name] : undefined;
	const value = index === undefined ? undefined : node.arguments[index];
	if (value !== undefined) sites.push({ kind: "renderer", renderer: name, at: node, value });
	return sites;
}

function sitesAt(node: Node): Site[] {
	if (isPropertyAssignment(node) || isPropertyDeclaration(node)) {
		const initializer = node.initializer;
		const site = initializer === undefined ? undefined : propertySite(node.name, node, initializer);
		return site === undefined ? [] : [site];
	}
	if (isMethodDeclaration(node) || isShorthandPropertyAssignment(node) || isGetAccessorDeclaration(node)) {
		const site = propertySite(node.name, node, isShorthandPropertyAssignment(node) ? node.name : node);
		return site === undefined ? [] : [site];
	}
	if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken) {
		const target = node.left;
		const name = isPropertyAccessExpression(target)
			? target.name
			: isElementAccessExpression(target)
				? target.argumentExpression
				: undefined;
		const site = name === undefined ? undefined : propertySite(name, node, node.right);
		return site === undefined ? [] : [site];
	}
	return callSites(node);
}

function snippet(node: Node, file: SourceFile): string {
	return node.getText(file).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

async function siteFailure(site: Site, file: SourceFile, relative: string, project: TsProject): Promise<RenderFailure | undefined> {
	switch (site.kind) {
		case "widget-content":
			if (!(await project.holdsArray(site.content))) return undefined;
			return { kind: "widget-string-array", file: relative, line: lineOf(site.call), text: snippet(site.call, file) };
		case "renderer":
			if (!(await project.returnsRenderMethod(site.value))) return undefined;
			return { kind: "renderer-rows", file: relative, line: lineOf(site.at), renderer: site.renderer, text: snippet(site.at, file) };
	}
}

async function fileFailures(file: SourceFile, relative: string, project: TsProject): Promise<RenderFailure[]> {
	const sites: Site[] = [];
	const visit = (node: Node): void => {
		sites.push(...sitesAt(node));
		node.forEachChild(visit);
	};
	file.forEachChild(visit);
	const failures: RenderFailure[] = [];
	for (const site of sites) {
		const failure = await siteFailure(site, file, relative, project);
		if (failure !== undefined) failures.push(failure);
	}
	return failures;
}

function compare(a: RenderFailure, b: RenderFailure): number {
	if (a.file !== b.file) return a.file < b.file ? -1 : 1;
	return a.line - b.line;
}

export async function checkNativeRender(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly project: TsProject;
}): Promise<GateFailure[]> {
	const failures: RenderFailure[] = [];
	for (const entry of input.production) {
		const absolute = path.resolve(input.root, entry);
		const file = await input.project.sourceFile(absolute);
		if (file === undefined) continue;
		const relative = path.relative(input.root, absolute).split(path.sep).join("/");
		failures.push(...(await fileFailures(file, relative, input.project)));
	}
	failures.sort(compare);
	return failures;
}
