import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { type as arktype } from "@oh-my-pi/omptype";
import * as typebox from "@oh-my-pi/omptype/typebox";
import * as zod from "@oh-my-pi/omptype/zod";
import { isArkSchema, type Tool, toolWireSchema, validateToolArguments } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { WireToolSnapshot } from "./wire-schema.ts";

export type ArgsCheck = { readonly ok: true; readonly args: Record<string, unknown> } | { readonly ok: false; readonly message: string };

export type ToolManifestTool = {
	readonly name: string;
	readonly description: string;
	readonly parameters: Readonly<Record<string, unknown>>;
	validate(args: Record<string, unknown>): ArgsCheck;
};

export type ToolManifest = {
	readonly entries: readonly string[];
	readonly tools: readonly ToolManifestTool[];
	readonly commands: readonly string[];
};

export type ManifestDrift =
	| { readonly kind: "missing-on-wire"; readonly tool: string }
	| { readonly kind: "unreadable-wire-schema"; readonly tool: string }
	| {
			readonly kind: "parameter-keys";
			readonly tool: string;
			readonly manifest: readonly string[];
			readonly wire: readonly string[];
	  };

const HOST_SPECIFIER = /(["'])(@oh-my-pi\/[^"']+)\1/g;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts)$/;
const hostedRoots = new Set<string>();

function packageRoot(entry: string): string {
	let dir = path.dirname(entry);
	while (!existsSync(path.join(dir, "package.json"))) {
		const parent = path.dirname(dir);
		if (parent === dir) return path.dirname(entry);
		dir = parent;
	}
	return dir;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serveHostPackages(root: string): void {
	if (hostedRoots.has(root)) return;
	hostedRoots.add(root);
	Bun.plugin({
		name: `omomp-harness-host:${root}`,
		target: "bun",
		setup(build) {
			build.onLoad({ filter: new RegExp(`^${escapeRegExp(root)}/.*\\.(?:ts|tsx|mts|cts)$`) }, async (args) => {
				const source = await Bun.file(args.path).text();
				const contents = args.path.includes("/node_modules/")
					? source
					: source.replace(HOST_SPECIFIER, (_match, quote: string, specifier: string) => {
							return `${quote}${Bun.resolveSync(specifier, import.meta.dir)}${quote}`;
						});
				return { contents, loader: args.path.endsWith(".tsx") ? "tsx" : "ts" };
			});
		},
	});
}

type HostModules = Pick<ExtensionAPI, "logger" | "typebox" | "arktype" | "zod" | "pi">;

async function hostModules(): Promise<HostModules> {
	return { logger, typebox, arktype, zod, pi: await import("@oh-my-pi/pi-coding-agent") };
}

function collectorApi(modules: HostModules, tools: Record<string, unknown>[], commands: string[]): unknown {
	const stub: unknown = new Proxy(() => {}, {
		has: (_target, key) => key !== "then",
		get(_target, key) {
			if (key === "then") return undefined;
			if (typeof key === "string" && Object.hasOwn(modules, key)) return Reflect.get(modules, key);
			if (key === Symbol.iterator) return function* empty() {};
			if (key === Symbol.toPrimitive) return () => "";
			if (key === "registerTool") {
				return (definition: unknown) => {
					if (isRecord(definition)) tools.push(definition);
				};
			}
			if (key === "registerCommand") {
				return (name: unknown) => {
					if (typeof name === "string") commands.push(name);
				};
			}
			return stub;
		},
		apply: () => stub,
	});
	return stub;
}

function manifestTool(definition: Record<string, unknown>): ToolManifestTool {
	const name = String(definition.name);
	const parameters = definition.parameters;
	const tool: Tool = {
		name,
		description: typeof definition.description === "string" ? definition.description : "",
		parameters: isArkSchema(parameters) ? parameters : isRecord(parameters) ? parameters : { type: "object", properties: {} },
	};
	return {
		name,
		description: tool.description,
		parameters: toolWireSchema(tool),
		validate(args) {
			try {
				return { ok: true, args: validateToolArguments(tool, { type: "toolCall", id: "harness-trigger", name, arguments: args }) };
			} catch (error) {
				return { ok: false, message: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

export async function extractToolManifest(entries: readonly string[]): Promise<ToolManifest> {
	const tools: Record<string, unknown>[] = [];
	const commands: string[] = [];
	const resolved = entries.map((entry) => realpathSync(path.resolve(entry)));
	const modules = await hostModules();
	for (const entry of resolved) {
		if (!SOURCE_FILE.test(entry)) throw new Error(`extractToolManifest: ${entry} is not a TypeScript entry`);
		serveHostPackages(packageRoot(entry));
		const loaded: unknown = await import(entry);
		const factory = isRecord(loaded) ? loaded.default : undefined;
		if (typeof factory !== "function") throw new Error(`extractToolManifest: ${entry} has no default-exported factory`);
		await Reflect.apply(factory, undefined, [collectorApi(modules, tools, commands)]);
	}
	return { entries: resolved, tools: tools.map(manifestTool), commands };
}

function propertyKeys(schema: unknown): readonly string[] {
	return isRecord(schema) && isRecord(schema.properties) ? Object.keys(schema.properties).sort() : [];
}

function wireParameters(tool: WireToolSnapshot): Record<string, unknown> | undefined {
	const parsed: unknown = JSON.parse(tool.rawSchemaJson);
	if (!isRecord(parsed)) return undefined;
	if (isRecord(parsed.input_schema)) return parsed.input_schema;
	if (isRecord(parsed.function) && isRecord(parsed.function.parameters)) return parsed.function.parameters;
	return isRecord(parsed.parameters) ? parsed.parameters : undefined;
}

export function reconcileManifestWithWire(manifest: ToolManifest, wireTools: readonly WireToolSnapshot[]): readonly ManifestDrift[] {
	const drifts: ManifestDrift[] = [];
	for (const tool of manifest.tools) {
		const wire = wireTools.find((candidate) => candidate.name === tool.name);
		if (wire === undefined) {
			drifts.push({ kind: "missing-on-wire", tool: tool.name });
			continue;
		}
		const parameters = wireParameters(wire);
		if (parameters === undefined) {
			drifts.push({ kind: "unreadable-wire-schema", tool: tool.name });
			continue;
		}
		const declared = propertyKeys(tool.parameters);
		const sent = propertyKeys(parameters);
		if (declared.join("\0") !== sent.join("\0")) drifts.push({ kind: "parameter-keys", tool: tool.name, manifest: declared, wire: sent });
	}
	return drifts;
}
