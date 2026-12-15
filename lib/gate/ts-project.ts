import { existsSync } from "node:fs";
import path from "node:path";
import { type Node, NodeFlags, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import {
	isBindingElement,
	isClassDeclaration,
	isElementAccessExpression,
	isExportDeclaration,
	isExportSpecifier,
	isExternalModuleReference,
	isFunctionLikeDeclaration,
	isGetAccessorDeclaration,
	isIdentifier,
	isImportClause,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportSpecifier,
	isInterfaceDeclaration,
	isMethodDeclaration,
	isNamespaceExport,
	isNamespaceImport,
	isObjectBindingPattern,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isSetAccessorDeclaration,
	isShorthandPropertyAssignment,
	isStringLiteral,
	isTypeAliasDeclaration,
	isTypeLiteralNode,
	isTypeNode,
	isVariableDeclaration,
	isVariableDeclarationList,
} from "typescript/unstable/ast/is";
import {
	API,
	type Checker,
	type NodeHandle,
	type Project,
	type Signature,
	SignatureKind,
	SymbolFlags,
	type Symbol as TsSymbol,
	type Type,
} from "typescript/unstable/async";
import type { MemberAccess, MemberPlacement, ValueKind } from "./model.ts";

export type ExportKind = "value" | "type";

export type ModuleExports = ReadonlyMap<string, ExportKind>;

export type DefaultExport =
	| { readonly kind: "callable" }
	| { readonly kind: "not-callable"; readonly reason: string }
	| { readonly kind: "absent" };

export type ResolvedSymbol = { readonly name: string; readonly file?: string; readonly owner?: string };

export type NamespaceOrigin = { readonly specifier: string; readonly file: string };

export type HostOwner = { readonly kind: "module"; readonly file: string } | { readonly kind: "declaration"; readonly name: string };

export type HostClassMember = {
	readonly line: number;
	readonly declarationFile: string;
	readonly exportName: string;
	readonly owner: string;
	readonly member: string;
	readonly placement: MemberPlacement;
	readonly access: MemberAccess;
};

export type TsProject = {
	sourceFile(file: string): Promise<SourceFile | undefined>;
	exportsOfFile(file: string): Promise<ModuleExports | undefined>;
	exportsAt(moduleSpecifier: Node): Promise<ModuleExports | undefined>;
	moduleFileAt(moduleSpecifier: Node): Promise<string | undefined>;
	defaultExport(file: string): Promise<DefaultExport>;
	holdsArray(expression: Node): Promise<boolean>;
	returnsRenderMethod(renderer: Node): Promise<boolean>;
	stringLiteralType(expression: Node): Promise<string | undefined>;
	returnsProperty(callable: Node, propertyName: string): Promise<boolean>;
	resolvedSymbolName(expression: Node): Promise<ResolvedSymbol | undefined>;
	hasPropertyOnType(expression: Node, propertyName: string): Promise<boolean>;
	referencesInFile(declarationName: Node): Promise<readonly Node[]>;
	hostOwners(expression: Node): Promise<readonly HostOwner[]>;
	hostOwnersHiding(target: Node, name: string): Promise<readonly HostOwner[]>;
	constInitializer(identifier: Node): Promise<Node | undefined>;
	valueDeclaration(reference: Node): Promise<Node | undefined>;
	hostModuleType(typeNode: Node): Promise<boolean>;
	namespaceOrigin(identifier: Node): Promise<NamespaceOrigin | undefined>;
	stringLiteralsOfType(typeNode: Node): Promise<readonly string[] | undefined>;
	valueKindAt(module: Node, name: string): Promise<ValueKind | undefined>;
	hostClassMembers(source: SourceFile): Promise<readonly HostClassMember[]>;
};

export type Resolution = "repository" | "host";

export type TsHost = {
	open(files: readonly string[], resolution?: Resolution): Promise<TsProject>;
	close(): Promise<void>;
};

const ALIAS_DEPTH = 32;
const HOST_PACKAGES = "/node_modules/@oh-my-pi/";

function inHostPackage(handle: NodeHandle): boolean {
	return handle.path.replaceAll("\\", "/").includes(HOST_PACKAGES);
}

export function lineOf(node: Node): number {
	const file = node.getSourceFile();
	return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function clauseTypeOnly(clause: Node): boolean {
	return isImportClause(clause) && clause.phaseModifier === SyntaxKind.TypeKeyword;
}

function declaredTypeOnly(node: Node): boolean {
	if (isExportSpecifier(node)) return node.isTypeOnly || (isExportDeclaration(node.parent.parent) && node.parent.parent.isTypeOnly);
	if (isImportSpecifier(node)) return node.isTypeOnly || clauseTypeOnly(node.parent.parent);
	if (isImportClause(node)) return clauseTypeOnly(node);
	if (isNamespaceImport(node)) return clauseTypeOnly(node.parent);
	if (isNamespaceExport(node)) return isExportDeclaration(node.parent) && node.parent.isTypeOnly;
	if (isExportDeclaration(node)) return node.isTypeOnly;
	if (isImportEqualsDeclaration(node)) return node.isTypeOnly;
	return false;
}

async function aliasTypeOnly(project: Project, symbol: TsSymbol): Promise<boolean> {
	for (const handle of symbol.declarations) {
		const node = await handle.resolve(project);
		if (node !== undefined && declaredTypeOnly(node)) return true;
	}
	return false;
}

async function exportKind(project: Project, checker: Checker, symbol: TsSymbol): Promise<ExportKind | undefined> {
	let current = symbol;
	for (let depth = 0; depth < ALIAS_DEPTH; depth++) {
		if (!(current.flags & SymbolFlags.Alias)) return current.flags & SymbolFlags.Value ? "value" : "type";
		if (await aliasTypeOnly(project, current)) return "type";
		const next = await checker.getImmediateAliasedSymbol(current);
		if (next === undefined) return undefined;
		current = next;
	}
	return undefined;
}

async function constituents(type: Type): Promise<readonly Type[]> {
	return type.isUnionType() ? ((await type.getTypes()) ?? []) : [type];
}

async function awaited(checker: Checker, type: Type): Promise<Type> {
	if (!type.isTypeReference() || (await type.getSymbol())?.name !== "Promise") return type;
	const [settled] = await checker.getTypeArguments(type);
	return settled ?? type;
}

async function callSignatures(checker: Checker, type: Type): Promise<readonly Signature[]> {
	const signatures: Signature[] = [];
	for (const part of await constituents(type)) signatures.push(...(await checker.getSignaturesOfType(part, SignatureKind.Call)));
	return signatures;
}

async function signaturesOf(checker: Checker, renderer: Node): Promise<readonly Signature[]> {
	if (isGetAccessorDeclaration(renderer)) {
		const getter = await checker.getSignatureFromDeclaration(renderer);
		const property = getter === undefined ? undefined : await checker.getReturnTypeOfSignature(getter);
		return property === undefined ? [] : callSignatures(checker, property);
	}
	if (isFunctionLikeDeclaration(renderer)) {
		const signature = await checker.getSignatureFromDeclaration(renderer);
		return signature === undefined ? [] : [signature];
	}
	const type = await checker.getTypeAtLocation(renderer);
	return type === undefined ? [] : callSignatures(checker, type);
}

async function returnsProperty(checker: Checker, callable: Node, propertyName: string): Promise<boolean> {
	for (const signature of await signaturesOf(checker, callable)) {
		const returned = await checker.getReturnTypeOfSignature(signature);
		if (returned === undefined) continue;
		for (const member of await constituents(returned)) {
			for (const part of await constituents(await awaited(checker, member))) {
				if ((await checker.getPropertyOfType(part, propertyName)) !== undefined) return true;
			}
		}
	}
	return false;
}

async function stringLiteralType(checker: Checker, expression: Node): Promise<string | undefined> {
	const type = await checker.getTypeAtLocation(expression);
	return type?.isStringLiteralType() ? type.value : undefined;
}

async function hasPropertyOnType(checker: Checker, expression: Node, propertyName: string): Promise<boolean> {
	const type = await checker.getTypeAtLocation(expression);
	if (type === undefined) return false;
	for (const part of await constituents(type)) {
		if ((await checker.getPropertyOfType(part, propertyName)) !== undefined) return true;
	}
	return false;
}

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function nameNode(expression: Node): Node | undefined {
	const target = skipParentheses(expression);
	if (isPropertyAccessExpression(target)) return target.name;
	return isIdentifier(target) ? target : undefined;
}

function ownerOf(declaration: Node): string | undefined {
	const parent = declaration.parent;
	if (parent === undefined) return undefined;
	if (isInterfaceDeclaration(parent) || isClassDeclaration(parent)) return parent.name?.text;
	if (isTypeLiteralNode(parent) && isTypeAliasDeclaration(parent.parent)) return parent.parent.name.text;
	return undefined;
}

function constAlias(declaration: Node): Node | undefined {
	if (!isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
	const list = declaration.parent;
	if (!isVariableDeclarationList(list) || !(list.flags & NodeFlags.Const)) return undefined;
	return nameNode(declaration.initializer) === undefined ? undefined : declaration.initializer;
}

async function destructuredProperty(checker: Checker, declaration: Node): Promise<TsSymbol | undefined> {
	if (!isBindingElement(declaration) || !isObjectBindingPattern(declaration.parent)) return undefined;
	const key = declaration.propertyName ?? declaration.name;
	if (key === undefined || !isIdentifier(key)) return undefined;
	const source = await checker.getTypeAtLocation(declaration.parent);
	if (source === undefined) return undefined;
	for (const part of await constituents(source)) {
		const property = await checker.getPropertyOfType(part, key.text);
		if (property !== undefined) return property;
	}
	return undefined;
}

async function resolvedSymbolName(project: Project, expression: Node): Promise<ResolvedSymbol | undefined> {
	const checker = project.checker;
	let node = nameNode(expression);
	let symbol = node === undefined ? undefined : await checker.getSymbolAtLocation(node);
	for (let depth = 0; depth < ALIAS_DEPTH && symbol !== undefined; depth++) {
		if (symbol.flags & SymbolFlags.Alias) symbol = await checker.getAliasedSymbol(symbol);
		const handle = symbol.valueDeclaration ?? symbol.declarations[0];
		const declaration = handle === undefined ? undefined : await handle.resolve(project);
		if (declaration === undefined) return { name: symbol.name };
		const property = await destructuredProperty(checker, declaration);
		if (property !== undefined) {
			symbol = property;
			continue;
		}
		const alias = constAlias(declaration);
		node = alias === undefined ? undefined : nameNode(alias);
		if (node === undefined) return { name: symbol.name, file: declaration.getSourceFile().fileName, owner: ownerOf(declaration) };
		symbol = await checker.getSymbolAtLocation(node);
	}
	return undefined;
}

async function referencesInFile(project: Project, declarationName: Node): Promise<readonly Node[]> {
	const symbol = await project.checker.getSymbolAtLocation(declarationName);
	if (symbol === undefined) return [];
	const file = declarationName.getSourceFile();
	const references: Node[] = [];
	for (const handle of await project.checker.getReferencesToSymbolInFile(file.fileName, symbol)) {
		const node = await handle.resolve(project);
		if (node === undefined || (node.pos === declarationName.pos && node.end === declarationName.end)) continue;
		references.push(node);
	}
	return references;
}

async function hostOwner(type: Type): Promise<HostOwner | undefined> {
	for (const symbol of [await type.getSymbol(), await type.getAliasSymbol()]) {
		const declaration = symbol?.declarations.find(inHostPackage);
		if (symbol === undefined || declaration === undefined) continue;
		return symbol.flags & SymbolFlags.ValueModule && declaration.kind === SyntaxKind.SourceFile
			? { kind: "module", file: declaration.path }
			: { kind: "declaration", name: symbol.name };
	}
	return undefined;
}

async function hostOwners(checker: Checker, expression: Node): Promise<readonly HostOwner[]> {
	const type = await checker.getTypeAtLocation(expression);
	if (type === undefined) return [];
	const owners: HostOwner[] = [];
	for (const part of await constituents(type)) {
		const owner = await hostOwner(part);
		if (owner !== undefined) owners.push(owner);
	}
	return owners;
}

async function hostOwnersHiding(checker: Checker, target: Node, name: string): Promise<readonly HostOwner[]> {
	const type = await checker.getTypeAtLocation(target);
	if (type === undefined) return [];
	const owners: HostOwner[] = [];
	for (const part of await constituents(type)) {
		const owner = await hostOwner(part);
		if (owner !== undefined && (await checker.getPropertyOfType(part, name)) === undefined) owners.push(owner);
	}
	return owners;
}

async function constInitializer(project: Project, identifier: Node): Promise<Node | undefined> {
	const symbol = await project.checker.getSymbolAtLocation(identifier);
	const handle = symbol?.valueDeclaration;
	const declaration = handle === undefined ? undefined : await handle.resolve(project);
	if (declaration === undefined || !isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
	const list = declaration.parent;
	return isVariableDeclarationList(list) && list.flags & NodeFlags.Const ? declaration.initializer : undefined;
}

async function valueDeclaration(project: Project, reference: Node): Promise<Node | undefined> {
	const checker = project.checker;
	const target = isPropertyAccessExpression(reference) ? reference.name : reference;
	const found = isShorthandPropertyAssignment(target)
		? await checker.getShorthandAssignmentValueSymbol(target)
		: await checker.getSymbolAtLocation(target);
	if (found === undefined) return undefined;
	const symbol = found.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(found) : found;
	const handle = symbol.valueDeclaration ?? symbol.declarations[0];
	return handle === undefined ? undefined : handle.resolve(project);
}

async function hostModuleType(checker: Checker, typeNode: Node): Promise<boolean> {
	if (!isTypeNode(typeNode)) return false;
	const type = await checker.getTypeFromTypeNode(typeNode);
	const symbol = await type?.getSymbol();
	if (symbol === undefined || !(symbol.flags & SymbolFlags.ValueModule)) return false;
	return symbol.declarations.some((handle) => handle.kind === SyntaxKind.SourceFile && inHostPackage(handle));
}

function moduleSpecifierOfNamespace(declaration: Node): Node | undefined {
	if (isNamespaceImport(declaration) && isImportClause(declaration.parent) && isImportDeclaration(declaration.parent.parent)) {
		return declaration.parent.parent.moduleSpecifier;
	}
	if (isNamespaceExport(declaration) && isExportDeclaration(declaration.parent)) return declaration.parent.moduleSpecifier;
	if (isImportEqualsDeclaration(declaration) && isExternalModuleReference(declaration.moduleReference)) {
		return declaration.moduleReference.expression;
	}
	return undefined;
}

async function namespaceOrigin(project: Project, identifier: Node): Promise<NamespaceOrigin | undefined> {
	let symbol = await project.checker.getSymbolAtLocation(identifier);
	for (let depth = 0; depth < ALIAS_DEPTH && symbol !== undefined; depth++) {
		for (const handle of symbol.declarations) {
			const declaration = await handle.resolve(project);
			const specifier = declaration === undefined ? undefined : moduleSpecifierOfNamespace(declaration);
			if (specifier !== undefined && isStringLiteral(specifier)) {
				return { specifier: specifier.text, file: specifier.getSourceFile().fileName };
			}
		}
		if (!(symbol.flags & SymbolFlags.Alias)) return undefined;
		symbol = await project.checker.getImmediateAliasedSymbol(symbol);
	}
	return undefined;
}

async function stringLiteralsOfType(checker: Checker, typeNode: Node): Promise<readonly string[] | undefined> {
	if (!isTypeNode(typeNode)) return undefined;
	const type = await checker.getTypeFromTypeNode(typeNode);
	if (type === undefined) return undefined;
	const values: string[] = [];
	for (const part of await constituents(type)) {
		if (!part.isStringLiteralType()) return undefined;
		values.push(part.value);
	}
	return values;
}

async function holdsArray(checker: Checker, expression: Node): Promise<boolean> {
	const type = await checker.getTypeAtLocation(expression);
	if (type === undefined) return false;
	for (const part of await constituents(type)) {
		if ((await checker.isArrayType(part)) || (await checker.isTupleType(part))) return true;
	}
	return false;
}

async function valueKindOf(checker: Checker, symbol: TsSymbol): Promise<ValueKind> {
	const target = symbol.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(symbol) : symbol;
	if (target.flags & SymbolFlags.Class) return "class";
	if (target.flags & SymbolFlags.Function) return "function";
	const type = await checker.getTypeOfSymbol(target);
	if (type === undefined) return "value";
	if ((await checker.getSignaturesOfType(type, SignatureKind.Construct)).length > 0) return "class";
	if ((await checker.getSignaturesOfType(type, SignatureKind.Call)).length > 0) return "function";
	return "value";
}

function hasModifier(modifiers: readonly Node[] | undefined, kind: SyntaxKind): boolean {
	return modifiers?.some((modifier) => modifier.kind === kind) === true;
}

async function reachableClassMember(
	declaration: Node,
	exportsOfFile: (file: string) => Promise<ModuleExports | undefined>,
): Promise<Omit<HostClassMember, "line"> | undefined> {
	if (!isMethodDeclaration(declaration) && !isGetAccessorDeclaration(declaration) && !isSetAccessorDeclaration(declaration)) {
		return undefined;
	}
	const owner = declaration.parent;
	if (owner === undefined || !isClassDeclaration(owner) || owner.name === undefined) return undefined;
	if (hasModifier(declaration.modifiers, SyntaxKind.AbstractKeyword)) return undefined;
	const named = declaration.name;
	const member = isIdentifier(named) || isStringLiteral(named) ? named.text : undefined;
	if (member === undefined) return undefined;
	const declarationFile = declaration.getSourceFile().fileName;
	const exportName = hasModifier(owner.modifiers, SyntaxKind.DefaultKeyword) ? "default" : owner.name.text;
	if ((await exportsOfFile(declarationFile))?.get(exportName) !== "value") return undefined;
	return {
		declarationFile,
		exportName,
		owner: owner.name.text,
		member,
		placement: hasModifier(declaration.modifiers, SyntaxKind.StaticKeyword) ? "static" : "prototype",
		access: isMethodDeclaration(declaration) ? "method" : "accessor",
	};
}

async function hostClassMembers(
	project: Project,
	exportsOfFile: (file: string) => Promise<ModuleExports | undefined>,
	source: SourceFile,
): Promise<readonly HostClassMember[]> {
	const checker = project.checker;
	const names: Node[] = [];
	const elements: Node[] = [];
	const visit = (node: Node): void => {
		if (isPropertyAccessExpression(node)) names.push(node.name);
		else if (isElementAccessExpression(node) && isStringLiteral(node.argumentExpression)) names.push(node.argumentExpression);
		else if (isBindingElement(node)) elements.push(node);
		node.forEachChild(visit);
	};
	visit(source);
	const touched: { readonly node: Node; readonly symbol: TsSymbol }[] = [];
	const symbols = names.length === 0 ? [] : await checker.getSymbolAtLocation(names);
	for (const [index, symbol] of symbols.entries()) {
		const node = names[index];
		if (symbol !== undefined && node !== undefined) touched.push({ node, symbol });
	}
	for (const element of elements) {
		const symbol = await destructuredProperty(checker, element);
		if (symbol !== undefined) touched.push({ node: element, symbol });
	}
	const members = new Map<string, HostClassMember>();
	const resolved = new Map<string, Promise<Omit<HostClassMember, "line"> | undefined>>();
	for (const { node, symbol } of touched) {
		for (const handle of symbol.declarations) {
			if (!inHostPackage(handle)) continue;
			const handleKey = `${handle.path}\u0000${handle.index}`;
			let pending = resolved.get(handleKey);
			if (pending === undefined) {
				pending = handle
					.resolve(project)
					.then((declaration) => (declaration === undefined ? undefined : reachableClassMember(declaration, exportsOfFile)));
				resolved.set(handleKey, pending);
			}
			const member = await pending;
			if (member === undefined) continue;
			const key = [member.declarationFile, member.exportName, member.placement, member.member].join("\u0000");
			if (!members.has(key)) members.set(key, { ...member, line: lineOf(node) });
		}
	}
	return [...members.values()];
}

async function exportsOfModule(project: Project, module: TsSymbol): Promise<ModuleExports> {
	const result = new Map<string, ExportKind>();
	for (const symbol of await project.checker.getExportsOfModule(module)) {
		const kind = await exportKind(project, project.checker, symbol);
		if (kind !== undefined) result.set(symbol.name, kind);
	}
	return result;
}

function projectApi(project: Project): TsProject {
	const moduleOf = async (file: string): Promise<TsSymbol | undefined> => {
		const source = await project.program.getSourceFile(file);
		return source === undefined ? undefined : project.checker.getSymbolAtLocation(source);
	};
	const tables = new Map<number, Promise<ModuleExports>>();
	const exportsOf = (module: TsSymbol): Promise<ModuleExports> => {
		const cached = tables.get(module.id);
		if (cached !== undefined) return cached;
		const table = exportsOfModule(project, module);
		tables.set(module.id, table);
		return table;
	};
	const exportsOfFile = async (file: string): Promise<ModuleExports | undefined> => {
		const module = await moduleOf(file);
		return module === undefined ? undefined : exportsOf(module);
	};
	return {
		sourceFile: (file) => project.program.getSourceFile(file),
		exportsOfFile,
		async exportsAt(moduleSpecifier) {
			const module = await project.checker.getSymbolAtLocation(moduleSpecifier);
			return module === undefined ? undefined : exportsOf(module);
		},
		async moduleFileAt(moduleSpecifier) {
			const module = await project.checker.getSymbolAtLocation(moduleSpecifier);
			for (const handle of module?.declarations ?? []) {
				const declaration = await handle.resolve(project);
				if (declaration?.kind === SyntaxKind.SourceFile) return declaration.getSourceFile().fileName;
			}
			return undefined;
		},
		async defaultExport(file) {
			const module = await moduleOf(file);
			if (module === undefined) return { kind: "absent" };
			const symbol = (await project.checker.getExportsOfModule(module)).find((s) => s.name === "default");
			if (symbol === undefined) return { kind: "absent" };
			const target = symbol.flags & SymbolFlags.Alias ? await project.checker.getAliasedSymbol(symbol) : symbol;
			const type = await project.checker.getTypeOfSymbol(target);
			if (type === undefined) return { kind: "not-callable", reason: "the default export has no type" };
			const calls = await project.checker.getSignaturesOfType(type, SignatureKind.Call);
			if (calls.length > 0) return { kind: "callable" };
			return { kind: "not-callable", reason: `its type is ${await project.checker.typeToString(type)}` };
		},
		holdsArray: (expression) => holdsArray(project.checker, expression),
		returnsRenderMethod: (renderer) => returnsProperty(project.checker, renderer, "render"),
		stringLiteralType: (expression) => stringLiteralType(project.checker, expression),
		returnsProperty: (callable, propertyName) => returnsProperty(project.checker, callable, propertyName),
		resolvedSymbolName: (expression) => resolvedSymbolName(project, expression),
		hasPropertyOnType: (expression, propertyName) => hasPropertyOnType(project.checker, expression, propertyName),
		referencesInFile: (declarationName) => referencesInFile(project, declarationName),
		hostOwners: (expression) => hostOwners(project.checker, expression),
		hostOwnersHiding: (target, name) => hostOwnersHiding(project.checker, target, name),
		constInitializer: (identifier) => constInitializer(project, identifier),
		valueDeclaration: (reference) => valueDeclaration(project, reference),
		hostModuleType: (typeNode) => hostModuleType(project.checker, typeNode),
		namespaceOrigin: (identifier) => namespaceOrigin(project, identifier),
		stringLiteralsOfType: (typeNode) => stringLiteralsOfType(project.checker, typeNode),
		async valueKindAt(node, name) {
			const found = await project.checker.getSymbolAtLocation(node);
			const module = found !== undefined && found.flags & SymbolFlags.Alias ? await project.checker.getAliasedSymbol(found) : found;
			const symbol = module === undefined ? undefined : await project.checker.getMemberInModuleExports(module, name);
			return symbol === undefined ? undefined : valueKindOf(project.checker, symbol);
		},
		hostClassMembers: (source) => hostClassMembers(project, exportsOfFile, source),
	};
}

function configText(root: string, files: readonly string[], resolution: Resolution): string {
	const extended = resolution === "repository" && existsSync(path.join(root, "tsconfig.json"));
	return JSON.stringify({
		...(extended ? { extends: "./tsconfig.json" } : {}),
		compilerOptions: {
			...(extended
				? {}
				: { target: "esnext", module: "preserve", moduleResolution: "bundler", allowImportingTsExtensions: true, strict: true }),
			noEmit: true,
			skipLibCheck: true,
		},
		include: [],
		files,
	});
}

export function openTsHost(root: string): TsHost {
	const configs = new Map<string, string>();
	const api = new API({
		cwd: root,
		fs: {
			readFile: (file) => configs.get(file),
			fileExists: (file) => (configs.has(file) ? true : undefined),
		},
	});
	return {
		async open(files, resolution = "repository") {
			const config = path.join(root, `.omomp-gate-${configs.size}.tsconfig.json`);
			configs.set(config, configText(root, files, resolution));
			const snapshot = await api.updateSnapshot({ openProjects: [config] });
			const project = snapshot.getProject(config);
			if (project === undefined) throw new Error(`TypeScript opened no project for ${config}`);
			return projectApi(project);
		},
		close: () => api.close(),
	};
}
