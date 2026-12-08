import path from "node:path";
import type { ChannelBOptions, ProtocolTrace } from "../../../lib/harness/trace-compiler.ts";

const b1 = { kind: "text", body: "b1" } as const;
const b2 = { kind: "text", body: "b2" } as const;
const none = { kind: "none" } as const;

export const HIGH_RISK_TRACES: readonly ProtocolTrace[] = [
	{
		name: "tool-batch-abort-next-prompt",
		handoffs: [],
		handoffBody: "handoff",
		expected: [],
		actions: [
			{ kind: "prompt", text: "p1", deltas: [{ source: "todo", delta: b1 }] },
			{ kind: "tool_call", calls: ["t1", "t2"] },
			{ kind: "tool_result_delta", call: "t1", source: "todo", delta: b2 },
			{ kind: "abort" },
			{ kind: "prompt", text: "p2", deltas: [{ source: "todo", delta: b2 }] },
			{ kind: "tool_call", calls: [] },
		],
	},
	{
		name: "multi-delta-local-compact-resume",
		handoffs: [{ pluginId: "pTodo", source: "todo/handoff" }],
		handoffBody: "handoff",
		expected: [],
		actions: [
			{ kind: "prompt", text: "p1", deltas: [{ source: "todo", delta: b1 }] },
			{ kind: "tool_call", calls: ["t1", "t2"] },
			{ kind: "tool_result_delta", call: "t1", source: "todo", delta: b2 },
			{ kind: "tool_result_delta", call: "t2", source: "todo", delta: none },
			{ kind: "tool_call", calls: [] },
			{ kind: "prompt", text: "p2", deltas: [{ source: "todo", delta: b1 }] },
			{ kind: "tool_call", calls: [] },
			{ kind: "local_compact" },
			{ kind: "prompt", text: "p3", deltas: [{ source: "todo", delta: b1 }] },
			{ kind: "tool_call", calls: ["t1"] },
			{ kind: "tool_result_delta", call: "t1", source: "todo", delta: b2 },
			{ kind: "tool_call", calls: [] },
		],
	},
	{
		name: "set-active-tools-multi-turn",
		handoffs: [],
		handoffBody: "handoff",
		expected: [],
		actions: [
			{ kind: "set_active_tools", names: ["read", "todo"] },
			{ kind: "prompt", text: "p1", deltas: [{ source: "todo", delta: b1 }] },
			{ kind: "tool_call", calls: [] },
			{ kind: "prompt", text: "p2", deltas: [{ source: "todo", delta: b1 }] },
			{ kind: "tool_call", calls: [] },
			{ kind: "set_active_tools", names: ["read", "todo"] },
			{ kind: "prompt", text: "p3", deltas: [{ source: "todo", delta: b2 }] },
			{ kind: "tool_call", calls: ["t1"] },
			{ kind: "tool_result_delta", call: "t1", source: "todo", delta: b2 },
			{ kind: "tool_call", calls: [] },
			{ kind: "set_active_tools", names: ["read", "term", "todo"] },
			{ kind: "prompt", text: "p4", deltas: [{ source: "todo", delta: b2 }] },
			{ kind: "tool_call", calls: [] },
			{ kind: "prompt", text: "p5", deltas: [{ source: "todo", delta: none }] },
			{ kind: "tool_call", calls: [] },
		],
	},
];

export const CHANNEL_B_OPTIONS: Omit<ChannelBOptions, "id" | "api"> = {
	probeEntry: path.resolve(import.meta.dir, "..", "..", "..", "lib", "harness", "trace-probe.ts"),
	toolNames: { read: "read", todo: "bash", term: "grep" },
};
