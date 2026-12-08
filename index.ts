import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFallbackAccount } from "./src/extension.ts";
import { FallbackStore } from "./src/store.ts";

export default function fallbackAccountExtension(pi: ExtensionAPI): void {
	const store = new FallbackStore(getAgentDir());
	registerFallbackAccount(pi, store);
}
