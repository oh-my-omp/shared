import { isRecord } from "@oh-my-pi/pi-utils";
import type { ToolManifest } from "./manifest.ts";
import type { DriverStep } from "./scenario.ts";
import type { ModelAction } from "./wire-schema.ts";

export type TriggerSchemaReason =
	| { readonly kind: "unknown-tool"; readonly known: readonly string[] }
	| { readonly kind: "invalid-arguments"; readonly message: string };

export class TriggerSchemaError extends Error {
	readonly tool: string;
	readonly reason: TriggerSchemaReason;

	constructor(tool: string, reason: TriggerSchemaReason) {
		super(
			reason.kind === "unknown-tool"
				? `trigger: tool ${tool} is not in the manifest (${reason.known.join(", ")})`
				: `trigger: arguments for ${tool} do not match its parameter schema: ${reason.message}`,
		);
		this.name = "TriggerSchemaError";
		this.tool = tool;
		this.reason = reason;
	}
}

export type TriggerKit = {
	tool(name: string, args: Record<string, unknown>, id?: string): ModelAction;
	toolRaw(name: string, rawArguments: string, id?: string): ModelAction;
	prompt(text: string): DriverStep;
	command(command: string): DriverStep;
	abort(): DriverStep;
};

export function createTriggerKit(manifest: ToolManifest): TriggerKit {
	return {
		tool(name, args, id) {
			const tool = manifest.tools.find((candidate) => candidate.name === name);
			if (tool === undefined) {
				throw new TriggerSchemaError(name, { kind: "unknown-tool", known: manifest.tools.map((known) => known.name) });
			}
			const checked = tool.validate(args);
			if (!checked.ok) throw new TriggerSchemaError(name, { kind: "invalid-arguments", message: checked.message });
			return { kind: "emit_tool_calls", calls: [{ ...(id === undefined ? {} : { id }), name, args }] };
		},
		toolRaw: (name, rawArguments, id) => ({
			kind: "emit_tool_calls_raw",
			calls: [{ ...(id === undefined ? {} : { id }), name, rawArguments }],
		}),
		prompt: (text) => ({ kind: "prompt", text }),
		command: (command) => ({ kind: "command", command }),
		abort: () => ({ kind: "abort" }),
	};
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED: Readonly<Record<string, true>> = {
	break: true,
	case: true,
	catch: true,
	class: true,
	const: true,
	continue: true,
	default: true,
	delete: true,
	do: true,
	else: true,
	enum: true,
	export: true,
	extends: true,
	false: true,
	finally: true,
	for: true,
	function: true,
	if: true,
	import: true,
	in: true,
	instanceof: true,
	new: true,
	null: true,
	return: true,
	super: true,
	switch: true,
	this: true,
	throw: true,
	true: true,
	try: true,
	typeof: true,
	var: true,
	void: true,
	while: true,
	with: true,
};

function safeName(name: string): string {
	const replaced = name.replace(/[^A-Za-z0-9_$]/g, "_");
	const leading = /^[0-9]/.test(replaced) ? `_${replaced}` : replaced;
	return RESERVED[leading] === true ? `${leading}_` : leading;
}

function typeName(name: string): string {
	const words = name.split(/[^A-Za-z0-9]+/).filter((word) => word !== "");
	const pascal = words.map((word) => word[0]?.toUpperCase() + word.slice(1)).join("");
	return `${/^[0-9]/.test(pascal) ? `T${pascal}` : pascal}Args`;
}

function propertyKey(key: string): string {
	return IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

function union(parts: readonly string[]): string {
	const unique = [...new Set(parts)];
	if (unique.length === 0) return "never";
	return unique.length === 1 ? (unique[0] ?? "never") : unique.map((part) => `(${part})`).join(" | ");
}

function primitive(kind: string, schema: Record<string, unknown>, indent: string): string {
	switch (kind) {
		case "string":
			return "string";
		case "number":
		case "integer":
			return "number";
		case "boolean":
			return "boolean";
		case "null":
			return "null";
		case "array":
			return `readonly ${wrap(tsType(schema.items, indent))}[]`;
		case "object":
			return objectType(schema, indent);
		default:
			return "unknown";
	}
}

function wrap(type: string): string {
	return /^[A-Za-z0-9_.$]+$/.test(type) ? type : `(${type})`;
}

function objectType(schema: Record<string, unknown>, indent: string): string {
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const required = new Set(Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : []);
	const inner = `${indent}\t`;
	const lines = Object.entries(properties).map(
		([key, value]) => `${inner}readonly ${propertyKey(key)}${required.has(key) ? "" : "?"}: ${tsType(value, inner)};`,
	);
	const extra = schema.additionalProperties;
	if (isRecord(extra)) lines.push(`${inner}readonly [key: string]: ${tsType(extra, inner)};`);
	else if (extra !== false && lines.length === 0) return "Readonly<Record<string, unknown>>";
	return lines.length === 0 ? "Readonly<Record<string, never>>" : `{\n${lines.join("\n")}\n${indent}}`;
}

function tsType(schema: unknown, indent: string): string {
	if (!isRecord(schema)) return "unknown";
	if ("const" in schema) return JSON.stringify(schema.const);
	if (Array.isArray(schema.enum)) return union(schema.enum.map((value) => JSON.stringify(value)));
	const alternatives = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
	if (alternatives !== undefined) return union(alternatives.map((member) => tsType(member, indent)));
	if (Array.isArray(schema.type)) return union(schema.type.map((kind) => primitive(String(kind), schema, indent)));
	if (typeof schema.type === "string") return primitive(schema.type, schema, indent);
	if (isRecord(schema.properties)) return objectType(schema, indent);
	return "unknown";
}

export function generateTriggersModule(manifest: ToolManifest): string {
	const tools = [...manifest.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const declarations = tools.map((tool) => `export type ${typeName(tool.name)} = ${tsType(tool.parameters, "")};`);
	const entries = tools.map(
		(tool) =>
			`\t\t${propertyKey(safeName(tool.name))}: (args: ${typeName(tool.name)}, id?: string): ToolCallTrigger => call(${JSON.stringify(tool.name)}, args, id),`,
	);
	return [
		"export type ToolCallTrigger = {",
		'\treadonly kind: "emit_tool_calls";',
		"\treadonly calls: readonly { readonly id?: string; readonly name: string; readonly args: Record<string, unknown> }[];",
		"};",
		"",
		...declarations.flatMap((declaration) => [declaration, ""]),
		"function call(name: string, args: Record<string, unknown>, id: string | undefined): ToolCallTrigger {",
		'\treturn { kind: "emit_tool_calls", calls: [id === undefined ? { name, args } : { id, name, args }] };',
		"}",
		"",
		"export const triggers = {",
		"\ttool: {",
		...entries,
		"\t},",
		`\tcommands: ${JSON.stringify([...manifest.commands].sort())},`,
		"} as const;",
		"",
	].join("\n");
}
