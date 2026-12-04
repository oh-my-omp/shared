import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { type Node, SyntaxKind } from "typescript/unstable/ast";
import {
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isIdentifier,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isNoSubstitutionTemplateLiteral,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import type { GatedShape, OmpLoaded, SourceSet } from "./model.ts";
import type { TsProject } from "./ts-project.ts";

type Reference = { readonly kind: "literal"; readonly node: Node; readonly text: string } | { readonly kind: "computed" };

const NODE_MODULES = `${path.sep}node_modules${path.sep}`;

export async function ompLoadedSources(input: {
	readonly root: string;
	readonly shape: GatedShape;
	readonly sources: SourceSet;
	readonly project: TsProject;
}): Promise<OmpLoaded> {
	switch (input.shape.kind) {
		case "config-bundle":
		case "shared-source":
			return { kind: "every-source" };
		case "plugin-single":
		case "plugin-multi":
			return entryClosure(input.root, input.shape.entries, input.sources, input.project);
	}
}

async function entryClosure(root: string, entries: readonly string[], sources: SourceSet, project: TsProject): Promise<OmpLoaded> {
	const known = new Map<string, string>();
	for (const file of [...sources.production, ...sources.nonProduction]) known.set(realpathSync(path.join(root, file)), file);
	const realRoot = realpathSync(root);
	const files = new Set<string>();
	const pending: string[] = [];
	for (const entry of entries) {
		const source = known.get(realPath(path.join(root, entry)));
		if (source === undefined) return { kind: "every-source" };
		pending.push(source);
	}
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (files.has(file)) continue;
		files.add(file);
		const source = await project.sourceFile(path.join(root, file));
		if (source === undefined) return { kind: "every-source" };
		for (const reference of valueReferences(source)) {
			if (reference.kind === "computed") return { kind: "every-source" };
			const target = await project.moduleFileAt(reference.node);
			if (target === undefined) {
				if (reference.text.startsWith(".")) return { kind: "every-source" };
				continue;
			}
			const real = realPath(target);
			const imported = known.get(real);
			if (imported !== undefined) {
				pending.push(imported);
				continue;
			}
			if (real.startsWith(`${realRoot}${path.sep}`) && !real.includes(NODE_MODULES) && !real.endsWith(".json")) {
				return { kind: "every-source" };
			}
		}
	}
	return { kind: "entry-closure", files };
}

function realPath(file: string): string {
	return existsSync(file) ? realpathSync(file) : file;
}

function valueReferences(source: Node): Reference[] {
	const references: Reference[] = [];
	const add = (node: Node | undefined): void => {
		if (node !== undefined && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))) {
			references.push({ kind: "literal", node, text: node.text });
		} else references.push({ kind: "computed" });
	};
	const visit = (node: Node): void => {
		if (isImportDeclaration(node)) {
			if (node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword) add(node.moduleSpecifier);
		} else if (isImportEqualsDeclaration(node)) {
			if (!node.isTypeOnly && isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
		} else if (isExportDeclaration(node)) {
			if (!node.isTypeOnly && node.moduleSpecifier !== undefined) add(node.moduleSpecifier);
		} else if (isCallExpression(node)) {
			const callee = node.expression;
			if (callee.kind === SyntaxKind.ImportKeyword || (isIdentifier(callee) && callee.text === "require")) add(node.arguments[0]);
		}
		node.forEachChild(visit);
	};
	visit(source);
	return references;
}
