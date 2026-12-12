import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";

const OBSERVE_ENV = "OMOMP_UI_E2E_OBSERVE_URL";

function post(url: string, payload: Readonly<Record<string, unknown>>): void {
	void fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	}).catch(() => undefined);
}

const extension: ExtensionFactory = (pi) => {
	const url = process.env[OBSERVE_ENV];
	if (url === undefined || url === "") return;
	pi.on("session_start", () => {
		post(url, { event: "session_start" });
	});
	pi.on("agent_end", () => {
		post(url, { event: "agent_end" });
	});
	pi.on("message_end", (event) => {
		post(url, { event: "message_end", role: event.message.role });
	});
};

export default extension;
