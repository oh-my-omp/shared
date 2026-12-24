import { reflectHostRuntime, reflectionRequest } from "./host-runtime.ts";

process.on("message", async (message: unknown) => {
	process.send?.(await reflectHostRuntime(reflectionRequest.parse(message)));
});
