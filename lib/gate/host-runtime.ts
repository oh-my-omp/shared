import { existsSync } from "node:fs";
import path from "node:path";
import type { HostRuntimeCount, ImportSite, MemberAccess, MemberPlacement, UpstreamFailure, ValueKind } from "./model.ts";

export type RuntimeExport = { readonly site: ImportSite; readonly module: string; readonly symbol: string; readonly kind: ValueKind };

export type RuntimeMember = {
	readonly file: string;
	readonly line: number;
	readonly module: string;
	readonly exportName: string;
	readonly owner: string;
	readonly member: string;
	readonly placement: MemberPlacement;
	readonly access: MemberAccess;
};

type Loaded = { readonly ok: true; readonly namespace: object } | { readonly ok: false; readonly reason: string };

type Read =
	| { readonly kind: "absent" }
	| { readonly kind: "present"; readonly value: unknown }
	| { readonly kind: "unreadable"; readonly reason: string };

const DECLARATION_FILE = /\.d\.([cm]?)ts$/;
const HOST_DECLARATION = /\/node_modules\/(@oh-my-pi\/[^/]+)\/(?:dist\/types\/|dist\/|src\/)?(.+?)\.d\.[cm]?ts$/;
const CLASS_SOURCE = /^class\b/;

export function runtimeModuleOf(declarationFile: string, root: string): string | undefined {
	const declaration = DECLARATION_FILE.exec(declarationFile);
	if (declaration === null) return declarationFile;
	const sibling = `${declarationFile.slice(0, declaration.index)}.${declaration[1] ?? ""}js`;
	if (existsSync(sibling)) return sibling;
	const [, pkg, subpath] = HOST_DECLARATION.exec(declarationFile.replaceAll("\\", "/")) ?? [];
	if (pkg === undefined || subpath === undefined) return undefined;
	const specifiers = subpath === "index" ? [pkg] : [`${pkg}/${subpath}`, `${pkg}/${subpath.replace(/\/index$/, "")}`];
	for (const specifier of specifiers) {
		try {
			const resolved = Bun.resolveSync(specifier, path.join(root, "package.json"));
			if (!DECLARATION_FILE.test(resolved) && existsSync(resolved)) return resolved;
		} catch {}
	}
	return undefined;
}

function read(namespace: object, name: string): Read {
	try {
		if (!Object.hasOwn(namespace, name)) return { kind: "absent" };
		return { kind: "present", value: Reflect.get(namespace, name) };
	} catch (error) {
		return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
	}
}

function isClassSource(value: unknown): boolean {
	return typeof value === "function" && CLASS_SOURCE.test(Function.prototype.toString.call(value));
}

function describeValue(value: unknown): string {
	if (typeof value !== "function") return value === null ? "null" : typeof value === "object" ? "an object" : `a ${typeof value}`;
	if (isClassSource(value)) return "a class";
	return typeof value.prototype === "object" ? "a constructor function" : "a function that is not a constructor";
}

function holds(kind: ValueKind, value: unknown): boolean {
	switch (kind) {
		case "class":
			return typeof value === "function" && typeof value.prototype === "object";
		case "function":
			return typeof value === "function" && !isClassSource(value);
		case "value":
			return true;
	}
}

function hasMember(start: unknown, member: RuntimeMember): boolean {
	for (let current = start; typeof current === "object" || typeof current === "function"; current = Object.getPrototypeOf(current)) {
		if (current === null) return false;
		const descriptor = Object.getOwnPropertyDescriptor(current, member.member);
		if (descriptor === undefined) continue;
		switch (member.access) {
			case "method":
				return typeof descriptor.value === "function";
			case "accessor":
				return descriptor.get !== undefined || descriptor.set !== undefined;
		}
	}
	return false;
}

export async function checkHostRuntime(input: {
	readonly root: string;
	readonly exports: readonly RuntimeExport[];
	readonly members: readonly RuntimeMember[];
}): Promise<{ readonly failures: UpstreamFailure[]; readonly count: Omit<HostRuntimeCount, "unlocated"> }> {
	const loads = new Map<string, Promise<Loaded>>();
	const load = (module: string): Promise<Loaded> => {
		const cached = loads.get(module);
		if (cached !== undefined) return cached;
		const pending = import(module).then(
			(namespace: object): Loaded => ({ ok: true, namespace }),
			(error: unknown): Loaded => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }),
		);
		loads.set(module, pending);
		return pending;
	};
	const display = (module: string): string => {
		const relative = path.relative(input.root, module).split(path.sep).join("/");
		return relative.startsWith("../") ? module : relative;
	};
	const failures: UpstreamFailure[] = [];
	const exported = new Set<string>();
	for (const entry of input.exports) {
		exported.add(`${entry.module}\u0000${entry.symbol}`);
		const module = display(entry.module);
		const loaded = await load(entry.module);
		if (!loaded.ok) {
			failures.push({ kind: "runtime-unloadable", site: entry.site, module, reason: loaded.reason });
			continue;
		}
		const found = read(loaded.namespace, entry.symbol);
		switch (found.kind) {
			case "absent":
				failures.push({ kind: "runtime-export-missing", site: entry.site, module, symbol: entry.symbol });
				break;
			case "unreadable":
				failures.push({ kind: "runtime-unloadable", site: entry.site, module, reason: found.reason });
				break;
			case "present":
				if (!holds(entry.kind, found.value)) {
					failures.push({
						kind: "runtime-export-kind",
						site: entry.site,
						module,
						symbol: entry.symbol,
						declared: entry.kind,
						found: describeValue(found.value),
					});
				}
		}
	}
	for (const member of input.members) {
		const module = display(member.module);
		const site = { file: member.file, line: member.line, specifier: module };
		const loaded = await load(member.module);
		if (!loaded.ok) {
			failures.push({ kind: "runtime-unloadable", site, module, reason: loaded.reason });
			continue;
		}
		const owner = read(loaded.namespace, member.exportName);
		if (owner.kind === "unreadable") {
			failures.push({ kind: "runtime-unloadable", site, module, reason: owner.reason });
			continue;
		}
		if (owner.kind === "absent" || typeof owner.value !== "function") {
			failures.push({ kind: "runtime-export-missing", site, module, symbol: member.exportName });
			continue;
		}
		if (!hasMember(member.placement === "static" ? owner.value : owner.value.prototype, member)) {
			const { owner: name, member: missing, placement, access } = member;
			failures.push({ kind: "runtime-member-missing", site, module, owner: name, member: missing, placement, access });
		}
	}
	return { failures, count: { exports: exported.size, members: input.members.length } };
}
