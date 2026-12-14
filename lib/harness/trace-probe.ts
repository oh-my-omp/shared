import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { applyActiveTools } from "../../src/active-tools.ts";
import { defineStatefulHarnessHandoff, registerCompactHandoff } from "../../src/compact-handoff.ts";
import { createDeltaStream, type Delta } from "../../src/context-delta.ts";

export const TRACE_PLAN_ENV = "OMOMP_TRACE_PLAN";
export const TRACE_TOOLS_COMMAND = "trace-tools";
export const PROBE_SOURCE = "omomp-trace-probe/todo";
const PROBE_HANDOFF_PREFIX = "omomp-trace-probe/handoff-";

export type ProbeHandoff = { readonly pluginId: string; readonly body: string };

export type ProbePlan = {
	readonly prompts: readonly Delta[];
	readonly toolResults: readonly { readonly toolCallId: string; readonly delta: Delta }[];
	readonly toolSets: readonly (readonly string[])[];
	readonly handoffs: readonly ProbeHandoff[];
};

export function probeHandoffSource(pluginId: string): string {
	return `${PROBE_HANDOFF_PREFIX}${pluginId}`;
}

const DeltaSchema: ZodLikeSchema<Delta> = z.union([
	z.object({ kind: z.literal("none") }),
	z.object({ kind: z.literal("text"), body: z.string() }),
]);

const ProbePlanSchema: ZodLikeSchema<ProbePlan> = z.object({
	prompts: z.array(DeltaSchema),
	toolResults: z.array(z.object({ toolCallId: z.string(), delta: DeltaSchema })),
	toolSets: z.array(z.array(z.string())),
	handoffs: z.array(z.object({ pluginId: z.string(), body: z.string() })),
});

export function parseProbePlan(text: string | undefined): ProbePlan {
	if (text === undefined) throw new Error(`${TRACE_PLAN_ENV} is not set`);
	return ProbePlanSchema.parse(JSON.parse(text));
}

export default function traceProbe(pi: ExtensionAPI): void {
	const plan = parseProbePlan(process.env[TRACE_PLAN_ENV]);
	const deltas = createDeltaStream(PROBE_SOURCE);
	const sequenced = plan.toolResults.map((result) => ({
		result,
		batch: result.toolCallId.slice(result.toolCallId.lastIndexOf("-") + 1),
		done: Promise.withResolvers<void>(),
	}));
	let prompts = 0;
	pi.on("turn_start", () => {
		deltas.turnStarted();
	});
	pi.on("before_agent_start", (_event, ctx) => {
		const delta = plan.prompts[prompts];
		prompts += 1;
		return delta === undefined ? undefined : deltas.atPrompt(ctx, delta);
	});
	pi.on("tool_result", async (event, ctx) => {
		const [callId] = event.toolCallId.split("|");
		const at = sequenced.findIndex((entry) => entry.result.toolCallId === callId);
		const entry = sequenced[at];
		if (entry === undefined) return undefined;
		await Promise.all(
			sequenced
				.slice(0, at)
				.filter((earlier) => earlier.batch === entry.batch)
				.map((earlier) => earlier.done.promise),
		);
		try {
			return deltas.afterTools(ctx, entry.result.delta);
		} finally {
			entry.done.resolve();
		}
	});
	pi.registerCommand(TRACE_TOOLS_COMMAND, {
		description: "Apply one planned active tool set",
		handler: async (args) => {
			const names = plan.toolSets[Number(args.trim())];
			if (names === undefined) throw new Error(`no planned tool set ${args}`);
			await applyActiveTools(pi, names);
		},
	});
	for (const handoff of plan.handoffs) {
		registerCompactHandoff(
			pi,
			defineStatefulHarnessHandoff<string>({
				pluginId: handoff.pluginId,
				captureState: () => probeHandoffSource(handoff.pluginId),
				renderCompactPromptClaim: (source) => `${source} hands off its state`,
				renderPostCompactInjection: (source) => ({ source, delivery: "delta-stream", content: handoff.body }),
			}),
		);
	}
}
