import { AgentRegistry, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { nativeToolIncrement } from "../../../src/tool-entry.ts";

const OWNER = "tests/native-tool-increment";

export default function nativeIncrement(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		if (process.env.FIXTURE_INCREMENT !== "on") return;
		const session = AgentRegistry.global().get(ctx.agent.id)?.session;
		if (!session || !isLocalAgentSession(session)) throw new Error("the fixture found no session for its agent");
		pi.registerTool(nativeToolIncrement(session, OWNER, "read", { docTopics: () => ({ extra: "FIXTURE_READ_BODY" }) }));
		pi.registerTool(
			nativeToolIncrement(session, OWNER, "bash", {
				execute: async (_id, params, _signal, _onUpdate, toolCtx) => {
					const call = params as Record<string, unknown>;
					if (call.command === "fixture-own") return { content: [{ type: "text", text: "FIXTURE_OWN_RESULT" }] };
					if (call.command === "fixture-large") return { content: [{ type: "text", text: "large\n".repeat(100_000) }] };
					if (toolCtx.invokeTool === undefined) throw new Error("omp gave the fixture no built-in bash");
					return toolCtx.invokeTool(call);
				},
			}),
		);
	});
}
