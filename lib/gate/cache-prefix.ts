import path from "node:path";
import type { CallExpression, Node, SourceFile } from "typescript/unstable/ast";
import {
	isArrowFunction,
	isBlock,
	isCallExpression,
	isFunctionExpression,
	isFunctionLikeDeclaration,
	isIdentifier,
	isNoSubstitutionTemplateLiteral,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isReturnStatement,
	isStringLiteral,
	isTemplateHead,
	isTemplateMiddle,
	isTemplateTail,
} from "typescript/unstable/ast/is";
import { type LineComments, lineComments, markerAt } from "./markers.ts";
import type { CachePrefixExemption, CachePrefixRule, GateFailure } from "./model.ts";
import { lineOf, type ResolvedSymbol, type TsProject } from "./ts-project.ts";

type CachePrefixFailure = Extract<
	GateFailure,
	{
		readonly kind:
			| "direct-set-active-tools"
			| "unordered-active-tools"
			| "dynamic-system-prompt"
			| "direct-set-system-prompt"
			| "unexempted-context-hook"
			| "raw-sourced-system-reminder"
			| "dynamic-delta-source"
			| "duplicate-delta-source"
			| "missing-delta-turn-started";
	}
>;

type DeltaSource = { readonly source: string; readonly file: string; readonly line: number };

type FileFindings = {
	readonly failures: CachePrefixFailure[];
	readonly exemptions: CachePrefixExemption[];
	readonly sources: DeltaSource[];
};

type Site = { readonly file: SourceFile; readonly relative: string; readonly comments: LineComments; readonly findings: FileFindings };

type Marked = { readonly node: Node; readonly reason: string };

const TEXT_LIMIT = 120;

const SOURCED_REMINDER = /<system-reminder\b[^>]*\bsource\s*=/;

const MARKERS: Readonly<Record<CachePrefixRule, RegExp>> = {
	"system-prompt": /^CACHE-PREFIX-EXEMPT\(system-prompt\):\s*(\S.*)$/,
	"context-mutation": /^CACHE-PREFIX-EXEMPT\(context-mutation\):\s*(\S.*)$/,
};

const WATCHED_METHODS: Readonly<Record<string, true>> = {
	setActiveTools: true,
	setActiveToolsByName: true,
	setSystemPrompt: true,
	on: true,
	createDeltaStream: true,
	afterTools: true,
};

const ACTIVE_TOOLS_HOME = /^(?:src|(?:.*\/)?omomp-shared)\/active-tools\.ts$/;
const DELTA_HOME = /^(?:src|(?:.*\/)?omomp-shared)\/context-delta\.ts$/;
const COMPACT_HANDOFF_HOME = /^(?:src|(?:.*\/)?omomp-shared)\/compact-handoff\.ts$/;
const PROTOCOL_REPLAY_HOME = /^lib\/harness\/trace-compiler\.ts$/;

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function receiverOf(callee: Node): Node | undefined {
	return isPropertyAccessExpression(callee) ? callee.expression : undefined;
}

async function hasEvery(project: TsProject, expression: Node, properties: readonly string[]): Promise<boolean> {
	for (const property of properties) {
		if (!(await project.hasPropertyOnType(expression, property))) return false;
	}
	return true;
}

async function hostMethod(project: TsProject, callee: Node, resolved: ResolvedSymbol, features: readonly string[]): Promise<boolean> {
	if (resolved.owner === "ExtensionAPI") return true;
	const receiver = receiverOf(callee);
	return receiver !== undefined && (await hasEvery(project, receiver, features));
}

function isDeltaStream(project: TsProject, expression: Node): Promise<boolean> {
	return hasEvery(project, expression, ["atPrompt", "afterTools", "turnStarted"]);
}

function marker(site: Site, node: Node, rule: CachePrefixRule): Marked | undefined {
	const match = markerAt(site.comments, node, MARKERS[rule]);
	const reason = match?.[1]?.trim();
	return reason === undefined || reason === "" ? undefined : { node, reason };
}

function exempt(site: Site, rule: CachePrefixRule, marked: Marked): void {
	site.findings.exemptions.push({ rule, file: site.relative, line: lineOf(marked.node), reason: marked.reason });
}

function fail(site: Site, kind: Exclude<CachePrefixFailure["kind"], "duplicate-delta-source">, at: Node): void {
	const text = at.getText(site.file).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
	site.findings.failures.push({ kind, file: site.relative, line: lineOf(at), text });
}

function returnedExpressions(handler: Node): Node[] {
	if (!isArrowFunction(handler) && !isFunctionExpression(handler)) return [];
	const body = handler.body;
	if (!isBlock(body)) return [body];
	const found: Node[] = [];
	const visit = (node: Node): void => {
		if (isFunctionLikeDeclaration(node)) return;
		if (isReturnStatement(node)) found.push(node);
		node.forEachChild(visit);
	};
	body.forEachChild(visit);
	return found;
}

function promptMarker(site: Site, call: CallExpression, handler: Node): Marked | undefined {
	const onCall = marker(site, call, "system-prompt");
	if (onCall !== undefined) return onCall;
	for (const returned of returnedExpressions(handler)) {
		const onReturn = marker(site, returned, "system-prompt");
		if (onReturn !== undefined) return onReturn;
	}
	return undefined;
}

async function callsTurnStarted(project: TsProject, handler: Node): Promise<boolean> {
	if (!isArrowFunction(handler) && !isFunctionExpression(handler)) return false;
	const calls: CallExpression[] = [];
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		node.forEachChild(visit);
	};
	visit(handler.body);
	for (const call of calls) {
		const callee = skipParentheses(call.expression);
		if (!isPropertyAccessExpression(callee) || callee.name.text !== "turnStarted") continue;
		if (await isDeltaStream(project, callee.expression)) return true;
	}
	return false;
}

function watched(callee: Node): boolean {
	if (isIdentifier(callee)) return true;
	return isPropertyAccessExpression(callee) && WATCHED_METHODS[callee.name.text] === true;
}

type FileState = { firstAfterTools: Node | undefined; turnStartedHook: boolean };

async function onCall(site: Site, project: TsProject, call: CallExpression, state: FileState): Promise<void> {
	const [event, handler] = call.arguments;
	if (event === undefined || handler === undefined) return;
	switch (await project.stringLiteralType(event)) {
		case "before_agent_start": {
			if (!(await project.returnsProperty(handler, "systemPrompt"))) return;
			const marked = promptMarker(site, call, handler);
			if (marked === undefined) fail(site, "dynamic-system-prompt", call);
			else exempt(site, "system-prompt", marked);
			return;
		}
		case "context": {
			const marked = marker(site, call, "context-mutation");
			if (marked === undefined) fail(site, "unexempted-context-hook", call);
			else exempt(site, "context-mutation", marked);
			return;
		}
		case "turn_start":
			if (await callsTurnStarted(project, handler)) state.turnStartedHook = true;
			return;
	}
}

async function inspectCall(site: Site, project: TsProject, call: CallExpression, state: FileState): Promise<void> {
	const callee = skipParentheses(call.expression);
	if (!watched(callee)) return;
	const resolved = await project.resolvedSymbolName(callee);
	if (resolved === undefined) return;
	switch (resolved.name) {
		case "setActiveTools":
			if (ACTIVE_TOOLS_HOME.test(site.relative)) return;
			if (await hostMethod(project, callee, resolved, ["getAllTools", "setActiveTools"])) fail(site, "direct-set-active-tools", call);
			return;
		case "setActiveToolsByName": {
			const [names] = call.arguments;
			const argument = names === undefined ? undefined : skipParentheses(names);
			const ordered =
				argument !== undefined &&
				isCallExpression(argument) &&
				(await project.resolvedSymbolName(argument.expression))?.name === "canonicalToolOrder";
			if (!ordered) fail(site, "unordered-active-tools", call);
			return;
		}
		case "setSystemPrompt": {
			const marked = marker(site, call, "system-prompt");
			if (marked === undefined) fail(site, "direct-set-system-prompt", call);
			else exempt(site, "system-prompt", marked);
			return;
		}
		case "on":
			if (await hostMethod(project, callee, resolved, ["on", "registerTool"])) await onCall(site, project, call, state);
			return;
		case "createDeltaStream": {
			const [source] = call.arguments;
			const literal = source === undefined ? undefined : await project.stringLiteralType(source);
			if (literal !== undefined) site.findings.sources.push({ source: literal, file: site.relative, line: lineOf(call) });
			else if (!COMPACT_HANDOFF_HOME.test(site.relative) && !PROTOCOL_REPLAY_HOME.test(site.relative))
				fail(site, "dynamic-delta-source", call);
			return;
		}
		case "afterTools": {
			const receiver = receiverOf(callee);
			if (state.firstAfterTools === undefined && receiver !== undefined && (await isDeltaStream(project, receiver))) {
				state.firstAfterTools = call;
			}
			return;
		}
	}
}

async function fileFindings(file: SourceFile, relative: string, project: TsProject): Promise<FileFindings> {
	const site: Site = { file, relative, comments: lineComments(file), findings: { failures: [], exemptions: [], sources: [] } };
	const calls: CallExpression[] = [];
	const scanReminders = !DELTA_HOME.test(relative);
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		if (
			scanReminders &&
			(isStringLiteral(node) ||
				isNoSubstitutionTemplateLiteral(node) ||
				isTemplateHead(node) ||
				isTemplateMiddle(node) ||
				isTemplateTail(node)) &&
			SOURCED_REMINDER.test(node.text)
		) {
			fail(site, "raw-sourced-system-reminder", node);
		}
		node.forEachChild(visit);
	};
	file.forEachChild(visit);
	const state: FileState = { firstAfterTools: undefined, turnStartedHook: false };
	for (const call of calls) await inspectCall(site, project, call, state);
	if (state.firstAfterTools !== undefined && !state.turnStartedHook && !PROTOCOL_REPLAY_HOME.test(relative)) {
		fail(site, "missing-delta-turn-started", state.firstAfterTools);
	}
	return site.findings;
}

function duplicateSources(sources: readonly DeltaSource[]): CachePrefixFailure[] {
	const first = new Map<string, DeltaSource>();
	const failures: CachePrefixFailure[] = [];
	for (const entry of sources) {
		const earlier = first.get(entry.source);
		if (earlier === undefined) first.set(entry.source, entry);
		else
			failures.push({
				kind: "duplicate-delta-source",
				file: entry.file,
				line: entry.line,
				source: entry.source,
				first: { file: earlier.file, line: earlier.line },
			});
	}
	return failures;
}

function compareSites(a: { readonly file: string; readonly line: number }, b: { readonly file: string; readonly line: number }): number {
	if (a.file !== b.file) return a.file < b.file ? -1 : 1;
	return a.line - b.line;
}

function compareFailures(a: CachePrefixFailure, b: CachePrefixFailure): number {
	return compareSites(a, b) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
}

export async function checkCachePrefix(input: {
	readonly root: string;
	readonly production: readonly string[];
	readonly project: TsProject;
}): Promise<{ readonly failures: GateFailure[]; readonly exemptions: CachePrefixExemption[] }> {
	const failures: CachePrefixFailure[] = [];
	const exemptions: CachePrefixExemption[] = [];
	const sources: DeltaSource[] = [];
	for (const entry of input.production) {
		const absolute = path.resolve(input.root, entry);
		const file = await input.project.sourceFile(absolute);
		if (file === undefined) continue;
		const relative = path.relative(input.root, absolute).split(path.sep).join("/");
		const found = await fileFindings(file, relative, input.project);
		failures.push(...found.failures);
		exemptions.push(...found.exemptions);
		sources.push(...found.sources);
	}
	sources.sort(compareSites);
	failures.push(...duplicateSources(sources));
	failures.sort(compareFailures);
	exemptions.sort(compareSites);
	return { failures, exemptions };
}
