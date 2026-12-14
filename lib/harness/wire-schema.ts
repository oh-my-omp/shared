import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";

export type WireApi = "anthropic-messages" | "openai-completions" | "openai-responses";

export type WireToolSnapshot = { readonly name: string; readonly rawSchemaJson: string };

export type WireMessageSnapshot = {
	readonly index: number;
	readonly role: string;
	readonly rawJson: string;
	readonly contentWithoutCacheControlJson: string;
};

export type WireRequestSnapshot = {
	readonly turnIndex: number;
	readonly api: WireApi;
	readonly model: string;
	readonly rawBodyBytes: string;
	readonly systemBlocks: readonly string[];
	readonly tools: readonly WireToolSnapshot[];
	readonly messages: readonly WireMessageSnapshot[];
	readonly cacheBreakpoints: readonly string[];
	readonly cacheTtls: readonly string[];
	readonly thinkingJson: string | null;
	readonly outputConfigJson: string | null;
	readonly serviceTier: string | null;
	readonly promptCacheKey: string | null;
	readonly isCompaction: boolean;
};

export type ToolCallSpec = { readonly id?: string; readonly name: string; readonly args: Record<string, unknown> };

export type RawToolCallSpec = { readonly id?: string; readonly name: string; readonly rawArguments: string };

export type ModelAction =
	| { readonly kind: "emit_text"; readonly text: string; readonly thinking?: string }
	| { readonly kind: "emit_tool_calls"; readonly calls: readonly ToolCallSpec[] }
	| { readonly kind: "emit_tool_calls_raw"; readonly calls: readonly RawToolCallSpec[] }
	| { readonly kind: "emit_error"; readonly status: number; readonly errorType: string; readonly message: string }
	| { readonly kind: "emit_remote_compaction"; readonly replacementHistory: readonly unknown[]; readonly text?: string }
	| { readonly kind: "emit_anthropic_compaction"; readonly content: string; readonly signature?: string };

export const WIRE_APIS = ["anthropic-messages", "openai-completions", "openai-responses"] as const satisfies readonly WireApi[];

export const WireApiSchema: ZodLikeSchema<WireApi> = z.enum(WIRE_APIS);

export const WireToolSnapshotSchema: ZodLikeSchema<WireToolSnapshot> = z.object({ name: z.string(), rawSchemaJson: z.string() });

export const WireMessageSnapshotSchema: ZodLikeSchema<WireMessageSnapshot> = z.object({
	index: z.number().int().nonnegative(),
	role: z.string(),
	rawJson: z.string(),
	contentWithoutCacheControlJson: z.string(),
});

export const WireRequestSnapshotSchema: ZodLikeSchema<WireRequestSnapshot> = z.object({
	turnIndex: z.number().int().nonnegative(),
	api: WireApiSchema,
	model: z.string(),
	rawBodyBytes: z.string(),
	systemBlocks: z.array(z.string()),
	tools: z.array(WireToolSnapshotSchema),
	messages: z.array(WireMessageSnapshotSchema),
	cacheBreakpoints: z.array(z.string()),
	cacheTtls: z.array(z.string()),
	thinkingJson: z.union([z.string(), z.null()]),
	outputConfigJson: z.union([z.string(), z.null()]),
	serviceTier: z.union([z.string(), z.null()]),
	promptCacheKey: z.union([z.string(), z.null()]),
	isCompaction: z.boolean(),
});

const ToolCallSpecSchema = z.object({ id: z.string().optional(), name: z.string(), args: z.record(z.unknown()) });

const RawToolCallSpecSchema = z.object({ id: z.string().optional(), name: z.string(), rawArguments: z.string() });

export const ModelActionSchema: ZodLikeSchema<ModelAction> = z.union([
	z.object({ kind: z.literal("emit_text"), text: z.string(), thinking: z.string().optional() }),
	z.object({ kind: z.literal("emit_tool_calls"), calls: z.array(ToolCallSpecSchema).min(1) }),
	z.object({ kind: z.literal("emit_tool_calls_raw"), calls: z.array(RawToolCallSpecSchema).min(1) }),
	z.object({ kind: z.literal("emit_error"), status: z.number().int(), errorType: z.string(), message: z.string() }),
	z.object({ kind: z.literal("emit_remote_compaction"), replacementHistory: z.array(z.unknown()), text: z.string().optional() }),
	z.object({ kind: z.literal("emit_anthropic_compaction"), content: z.string(), signature: z.string().optional() }),
]);
