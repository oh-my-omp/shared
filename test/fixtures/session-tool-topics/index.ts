import { AgentRegistry, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { addSessionToolTopics } from "../../../src/internal-url.ts";

export default function sessionToolTopics(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		if (process.env.FIXTURE_TOPICS !== "on") return;
		const session = AgentRegistry.global().get(ctx.agent.id)?.session;
		if (!session || !isLocalAgentSession(session)) throw new Error("the fixture found no session for its agent");
		addSessionToolTopics(session, "tests/session-tool-topics", [
			{ tool: "read", topic: "extra", title: "Extra", when: "in a test", body: "FIXTURE_READ_BODY" },
			{ tool: "grep", topic: "extra", title: "Extra", when: "in a test", body: "FIXTURE_GREP_BODY" },
		]);
	});
}
