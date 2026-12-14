import { PROVIDER_REGISTRY } from "@oh-my-pi/pi-ai";

export const DISCOVERY_DISABLED_PROVIDERS: readonly string[] = PROVIDER_REGISTRY.map((provider) => provider.id);
