import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createOpenOrangeProvider } from "../src/provider.js";

export default async function (pi: ExtensionAPI) {
	const provider = createOpenOrangeProvider();
	await provider.loadFromEnv();
	pi.registerProvider(provider);
}
