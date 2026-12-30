export const PROVIDER_ID = "openorange";
export const PROVIDER_NAME = "OpenOrange";

/** The Sunport's model address, e.g. https://<your-sunport>.openorange.cloud. */
export const BASE_URL_ENV = "OPENORANGE_BASE_URL";
/** A model key made on the Sunport. */
export const API_KEY_ENV = "OPENORANGE_API_KEY";
/** The person the model key belongs to; sent so the Sunport can show whose requests they are. */
export const USER_ID_ENV = "OPENORANGE_USER_ID";

/**
 * A Sunport serves its models on `<host>` and its dashboard on `web.<host>`.
 * Only remote HTTPS addresses are accepted: a model key is a secret, and a
 * Sunport never runs on this computer or over plain HTTP.
 */
export function normalizeBaseUrl(input: string): string {
	const raw = input.trim();
	if (!raw) throw new Error("OpenOrange Sunport address is required");

	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
	let url: URL;
	try {
		url = new URL(withScheme);
	} catch {
		throw new Error(`Invalid OpenOrange Sunport address: ${raw}`);
	}

	if (url.protocol !== "https:") {
		throw new Error(`OpenOrange Sunport address must use https, got: ${url.protocol}//`);
	}
	if (isLoopbackHost(url.hostname)) {
		throw new Error(`OpenOrange Sunport address must be a remote host, got: ${url.hostname}`);
	}

	// Accept pasted endpoints such as https://host/v1 or https://host/v1/ and keep the Sunport root.
	const path = url.pathname.replace(/\/+$/, "");
	if (path && path !== "/v1") {
		throw new Error(`OpenOrange Sunport address must be the Sunport root, got path: ${path}`);
	}
	return `${url.protocol}//${url.host}`;
}

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|]$/g, "");
	return (
		host === "localhost" ||
		host === "::1" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host === "::" ||
		host === "0.0.0.0" ||
		/^(::ffff:7f|127\.)/.test(host)
	);
}

/** For the OpenAI protocols: POST {base}/chat/completions and {base}/responses. */
export function openAiBaseUrl(sunportUrl: string): string {
	return `${sunportUrl}/v1`;
}

/** For Anthropic Messages: Pi adds /v1/messages itself. */
export function anthropicBaseUrl(sunportUrl: string): string {
	return sunportUrl;
}
