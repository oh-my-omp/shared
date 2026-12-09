import path from "node:path";
import type { Node } from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportTypeNode,
	isLiteralTypeNode,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import type { HostImport } from "./deps.ts";
import { collectSources, deriveShape } from "./gate/scope.ts";
import { lineOf, openTsHost } from "./gate/ts-project.ts";

const HOST_SCOPE = "@oh-my-pi/";

function specifierNode(node: Node): Node | undefined {
	if (isImportDeclaration(node)) return node.moduleSpecifier;
	if (isExportDeclaration(node)) return node.moduleSpecifier;
	if (isImportEqualsDeclaration(node)) return isExternalModuleReference(node.moduleReference) ? node.moduleReference.expression : undefined;
	if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) return node.arguments[0];
	if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) return node.argument.literal;
	return undefined;
}

function packageOf(specifier: string): string | undefined {
	if (!specifier.startsWith(HOST_SCOPE)) return undefined;
	const [, name] = specifier.slice(HOST_SCOPE.length - 1).split("/");
	return name === undefined || name === "" ? undefined : `${HOST_SCOPE}${name}`;
}

export async function productionHostImports(root: string): Promise<HostImport[]> {
	const shape = await deriveShape(root);
	if (shape.kind === "exempt") return [];
	const { production } = await collectSources(root, shape);
	if (production.length === 0) return [];
	const host = openTsHost(root);
	try {
		const project = await host.open(production.map((file) => path.join(root, file)));
		const imports: HostImport[] = [];
		for (const file of production) {
			const source = await project.sourceFile(path.join(root, file));
			if (source === undefined) continue;
			const visit = (node: Node): void => {
				const literal = specifierNode(node);
				const name = literal !== undefined && isStringLiteral(literal) ? packageOf(literal.text) : undefined;
				if (name !== undefined) imports.push({ package: name, file, line: lineOf(node) });
				node.forEachChild(visit);
			};
			visit(source);
		}
		return imports;
	} finally {
		await host.close();
	}
}
