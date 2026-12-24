import { isRecord } from "@oh-my-pi/pi-utils";
import type { PrefixPolicy } from "./prefix-oracle.ts";
import { trailingToolResults } from "./wire-codecs.ts";
import type { ModelAction, WireApi, WireRequestSnapshot } from "./wire-schema.ts";

export type DriverStep =
	| { readonly kind: "prompt"; readonly text: string }
	| { readonly kind: "command"; readonly command: string }
	| { readonly kind: "abort" }
	| { readonly kind: "wait"; readonly ms: number }
	| { readonly kind: "prompt_abort"; readonly text: string; readonly afterToolResults: number }
	| { readonly kind: "await_rule"; readonly rule: number }
	| { readonly kind: "branch_to_start" };

export type TextScope = "system" | "messages" | "last-message" | "any";

export type Predicate =
	| { readonly kind: "turnIndex"; readonly equals: number }
	| {
			readonly kind: "lastToolResult";
			readonly tool?: string;
			readonly isError?: boolean;
			readonly contains?: string;
	  }
	| { readonly kind: "hasSystemReminder"; readonly source?: string }
	| { readonly kind: "isCompaction" }
	| { readonly kind: "containsText"; readonly text: string; readonly scope?: TextScope }
	| { readonly kind: "all"; readonly of: readonly Predicate[] }
	| { readonly kind: "any"; readonly of: readonly Predicate[] }
	| { readonly kind: "not"; readonly predicate: Predicate }
	| { readonly kind: "fallback" };

export type ScenarioRule = {
	readonly when: Predicate;
	readonly action: ModelAction | ((snapshot: WireRequestSnapshot) => ModelAction);
	readonly prefixPolicy?: PrefixPolicy;
	readonly times?: number;
	readonly lane?: string;
};

export type TernStep =
	| { readonly kind: "type"; readonly text: string }
	| { readonly kind: "key"; readonly combo: string }
	| { readonly kind: "click"; readonly selector: string }
	| { readonly kind: "surface"; readonly text: string }
	| { readonly kind: "tree"; readonly selector: string }
	| { readonly kind: "wait"; readonly ms: number }
	| { readonly kind: "shot"; readonly name: string };

export type PluginSettings = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

type ScenarioBase = {
	readonly id: string;
	readonly api: WireApi;
	readonly extensions: readonly string[];
	readonly rules: readonly ScenarioRule[];
	readonly settings?: Readonly<Record<string, unknown>>;
	readonly compaction?: "local" | "provider-native";
	readonly modelId?: string;
	readonly pluginSettings?: PluginSettings;
	readonly allowedLogs?: readonly RegExp[];
	readonly stepTimeoutMs?: number;
	readonly session?: "ephemeral" | "persisted";
};

export type RpcScenarioSpec = ScenarioBase & {
	readonly uiMode?: "rpc";
	readonly cwd?: string;
	readonly driverSteps: readonly DriverStep[];
};

export type TernScenarioSpec = ScenarioBase & {
	readonly uiMode: "headless-tern";
	readonly ternSteps: readonly TernStep[];
};

export type ScenarioSpec = RpcScenarioSpec | TernScenarioSpec;

export type RuleChoice = { readonly index: number; readonly rule: ScenarioRule };

const REMINDER = /<system-reminder\b([^>]*)>/g;
const SOURCE_ATTRIBUTE = /\bsource\s*=\s*"([^"]*)"/;

function stringLeaves(value: unknown, into: string[]): string[] {
	if (typeof value === "string") into.push(value);
	else if (Array.isArray(value)) for (const item of value) stringLeaves(item, into);
	else if (isRecord(value)) for (const item of Object.values(value)) stringLeaves(item, into);
	return into;
}

export function messageTexts(snapshot: WireRequestSnapshot, scope: TextScope): readonly string[] {
	const messages = scope === "last-message" ? snapshot.messages.slice(-1) : scope === "system" ? [] : snapshot.messages;
	const texts = messages.flatMap((message) => stringLeaves(JSON.parse(message.rawJson), []));
	return scope === "messages" || scope === "last-message" ? texts : [...snapshot.systemBlocks, ...texts];
}

function reminderSources(snapshot: WireRequestSnapshot): readonly (string | undefined)[] {
	const sources: (string | undefined)[] = [];
	for (const text of messageTexts(snapshot, "messages")) {
		for (const match of text.matchAll(REMINDER)) sources.push(SOURCE_ATTRIBUTE.exec(match[1] ?? "")?.[1]);
	}
	return sources;
}

export function matches(predicate: Predicate, snapshot: WireRequestSnapshot): boolean {
	switch (predicate.kind) {
		case "turnIndex":
			return snapshot.turnIndex === predicate.equals;
		case "lastToolResult":
			return trailingToolResults(snapshot).some(
				(result) =>
					(predicate.tool === undefined || result.toolName === predicate.tool) &&
					(predicate.isError === undefined || result.isError === predicate.isError) &&
					(predicate.contains === undefined || result.text.includes(predicate.contains)),
			);
		case "hasSystemReminder": {
			const sources = reminderSources(snapshot);
			return predicate.source === undefined ? sources.length > 0 : sources.includes(predicate.source);
		}
		case "isCompaction":
			return snapshot.isCompaction;
		case "containsText":
			return messageTexts(snapshot, predicate.scope ?? "any").some((text) => text.includes(predicate.text));
		case "all":
			return predicate.of.every((member) => matches(member, snapshot));
		case "any":
			return predicate.of.some((member) => matches(member, snapshot));
		case "not":
			return !matches(predicate.predicate, snapshot);
		case "fallback":
			return true;
	}
}

export function chooseRule(
	rules: readonly ScenarioRule[],
	snapshot: WireRequestSnapshot,
	fired: ReadonlyMap<number, number>,
): RuleChoice | undefined {
	for (const [index, rule] of rules.entries()) {
		if (rule.times !== undefined && (fired.get(index) ?? 0) >= rule.times) continue;
		if (matches(rule.when, snapshot)) return { index, rule };
	}
	return undefined;
}
