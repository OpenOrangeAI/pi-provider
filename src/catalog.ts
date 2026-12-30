import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

import { PROVIDER_ID, anthropicBaseUrl, openAiBaseUrl } from "./config.js";

const REQUEST_TIMEOUT_MS = 15_000;

/** One model as `GET /v1/model/info` describes it. */
export interface SunportModel {
	model_name?: string;
	model_info?: Record<string, unknown>;
}

/** Whose key it is, from `GET /key/info`. */
export interface KeyIdentity {
	userId?: string;
	keyAlias?: string;
}

export class OpenOrangeApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "OpenOrangeApiError";
	}
}

/**
 * The models this key may use. `GET /v1/model/info` describes them, and
 * `GET /v1/models` lists the ones to offer: on a free trial, only those the
 * trial includes. Models missing from that list are dropped. If the list can't
 * be read, all of them stay.
 */
export async function fetchModels(
	sunportUrl: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<SunportModel[]> {
	const [info, listed] = await Promise.allSettled([
		request(sunportUrl, "/v1/model/info", apiKey, signal),
		request(sunportUrl, "/v1/models", apiKey, signal),
	]);
	if (info.status === "rejected") throw modelInfoFailure(info.reason, listed.status === "fulfilled");
	const data = (info.value as { data?: unknown }).data;
	const models = Array.isArray(data) ? (data as SunportModel[]) : [];
	const ids = listedModelIds(listed.status === "fulfilled" ? listed.value : undefined);
	return ids ? models.filter((model) => ids.has(model.model_name?.trim() ?? "")) : models;
}

/** The key's model list loads but its model details are refused: the key is fine, the Sunport is too old. */
function modelInfoFailure(error: unknown, keyAccepted: boolean): unknown {
	if (!keyAccepted || !(error instanceof OpenOrangeApiError) || error.status !== 403) return error;
	return new OpenOrangeApiError(
		`${error.message} The key works (the Sunport's model list loads with it), but this Sunport doesn't let it ` +
			"read the model details the OpenOrange provider needs. Ask the Sunport's administrator to update OpenOrange.",
		error.status,
	);
}

function listedModelIds(body: unknown): Set<string> | undefined {
	const data = isRecord(body) ? body["data"] : undefined;
	if (!Array.isArray(data)) return undefined;
	return new Set(data.flatMap((row) => (isRecord(row) && typeof row["id"] === "string" ? [row["id"]] : [])));
}

export async function fetchKeyIdentity(
	sunportUrl: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<KeyIdentity> {
	const body = await request(sunportUrl, "/key/info", apiKey, signal);
	const info = (body as { info?: Record<string, unknown> }).info ?? {};
	return {
		userId: stringOrUndefined(info["user_id"]),
		keyAlias: stringOrUndefined(info["key_alias"]),
	};
}

async function request(
	sunportUrl: string,
	path: string,
	apiKey: string,
	signal?: AbortSignal,
): Promise<unknown> {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await fetch(`${sunportUrl}${path}`, {
		headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	}).catch((error: unknown) => {
		throw new OpenOrangeApiError(
			`OpenOrange Sunport unreachable at ${sunportUrl}${path}: ${errorMessage(error)}`,
		);
	});

	if (!response.ok) {
		const reason = await refusalReason(response);
		const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
		const failure = `OpenOrange ${path} failed: ${status}${reason ? `: ${reason}` : ""}`;
		const hint = response.status === 401 ? " Check the model key." : "";
		throw new OpenOrangeApiError(`${/[.!?…]$/.test(failure) ? failure : `${failure}.`}${hint}`, response.status);
	}
	return (await response.json()) as unknown;
}

/** The Sunport's own words for a refusal: `detail` or `error.message`, else the start of the body. */
async function refusalReason(response: Response): Promise<string | undefined> {
	const text = (await response.text().catch(() => "")).trim();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	const error = isRecord(body) ? body["error"] : undefined;
	const reason =
		(isRecord(body) ? stringOrUndefined(body["detail"]) : undefined) ??
		(isRecord(error) ? stringOrUndefined(error["message"]) : undefined) ??
		(body === undefined ? stringOrUndefined(text) : undefined);
	return reason && reason.length > 300 ? `${reason.slice(0, 300)}…` : reason;
}

/** The `mode` of a model Pi can chat with; any other (embeddings, speech, images, video) is not one. */
const CHAT_MODES = new Set(["chat", "completion", "responses"]);

/** A Sunport can list a model again with a number, such as `openai/gpt-5.5/2`. */
const NUMBERED_COPY = /\/\d+$/;

/** The Pi protocols a Sunport may name in `pi_api`. */
const PI_APIS = new Set(["openai-responses", "openai-completions", "anthropic-messages"]);

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Claude models that only accept `thinking.type: "adaptive"`; `enabled` is a 400.
 * Used when a model's `pi_compat` doesn't say so, as in Pi's own Anthropic catalog.
 */
const ADAPTIVE_THINKING_CLAUDE = [
	"claude-fable-5",
	"claude-haiku-5-5",
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-opus-4-8",
	"claude-opus-5",
	"claude-sonnet-4-6",
	"claude-sonnet-5",
];

export function toModels(offered: SunportModel[], sunportUrl: string): Model<Api>[] {
	const models: Model<Api>[] = [];
	const seen = new Set<string>();

	for (const entry of offered) {
		const id = entry.model_name?.trim();
		if (!id || seen.has(id) || NUMBERED_COPY.test(id)) continue;

		const info = entry.model_info ?? {};
		const mode = stringOrUndefined(info["mode"])?.toLowerCase();
		if (mode && !CHAT_MODES.has(mode)) continue;

		seen.add(id);
		models.push(toModel(id, info, sunportUrl));
	}
	return models.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * A Sunport says what a model can do in fields made for Pi: `pi_api`,
 * `pi_reasoning`, `pi_thinking_level_map` and `pi_compat`. Where a model has
 * none, the general `mode` and `supports_*` fields stand in.
 */
function toModel(
	id: string,
	info: Record<string, unknown>,
	sunportUrl: string,
): Model<Api> {
	const api = resolveApi(id, info);
	const legacyLimit = numberOrUndefined(info["max_tokens"]);
	const contextWindow = numberOrUndefined(info["max_input_tokens"]) ?? legacyLimit ?? 128_000;
	const reasoning =
		booleanOrUndefined(info["pi_reasoning"]) ?? booleanOrUndefined(info["supports_reasoning"]) ?? false;
	const thinkingLevelMap = toThinkingLevelMap(info["pi_thinking_level_map"]);
	const compat = toCompat(info["pi_compat"]);
	if (api === "anthropic-messages" && compat["forceAdaptiveThinking"] === undefined && isAdaptiveClaude(id)) {
		compat["forceAdaptiveThinking"] = true;
	}
	if (api === "openai-completions") {
		compat["supportsReasoningEffort"] ??= reasoning;
		compat["supportsUsageInStreaming"] ??= true;
	}

	const model: Model<Api> = {
		id,
		name: id,
		api,
		provider: PROVIDER_ID,
		baseUrl: api === "anthropic-messages" ? anthropicBaseUrl(sunportUrl) : openAiBaseUrl(sunportUrl),
		reasoning,
		...(reasoning && thinkingLevelMap ? { thinkingLevelMap } : {}),
		// Vision is assumed unless the Sunport denies it: where `supports_vision` is
		// missing, Pi would silently drop images otherwise.
		input: booleanOrUndefined(info["supports_vision"]) === false ? ["text"] : ["text", "image"],
		cost: {
			input: perMillion(info["input_cost_per_token"]),
			output: perMillion(info["output_cost_per_token"]),
			cacheRead: perMillion(info["cache_read_input_token_cost"]),
			cacheWrite: perMillion(info["cache_creation_input_token_cost"]),
		},
		contextWindow,
		maxTokens: numberOrUndefined(info["max_output_tokens"]) ?? legacyLimit ?? Math.min(contextWindow, 16_384),
		...(Object.keys(compat).length > 0 ? { compat: compat as Model<Api>["compat"] } : {}),
	};
	return model;
}

function resolveApi(id: string, info: Record<string, unknown>): Api {
	const declared = stringOrUndefined(info["pi_api"]);
	if (declared && PI_APIS.has(declared)) return declared;
	if (stringOrUndefined(info["mode"])?.toLowerCase() === "responses") return "openai-responses";
	return isAnthropic(id) ? "anthropic-messages" : "openai-completions";
}

function isAnthropic(id: string): boolean {
	return /(^|\/)anthropic(\/|$)|(^|[./:_-])claude([./:_-]|$)/i.test(id);
}

function isAdaptiveClaude(id: string): boolean {
	const normalized = id.toLowerCase().replaceAll(".", "-");
	return ADAPTIVE_THINKING_CLAUDE.some((model) => normalized.includes(model));
}

function toThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
	if (!isRecord(value)) return undefined;
	const map: ThinkingLevelMap = {};
	for (const level of THINKING_LEVELS) {
		const mapped = value[level];
		if (mapped === null) map[level] = null;
		else if (typeof mapped === "string" && mapped.trim()) map[level] = mapped.trim();
	}
	return Object.keys(map).length > 0 ? map : undefined;
}

function toCompat(value: unknown): Record<string, boolean | string> {
	const compat: Record<string, boolean | string> = {};
	if (!isRecord(value)) return compat;
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "boolean" || typeof entry === "string") compat[key] = entry;
	}
	return compat;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function perMillion(value: unknown): number {
	const cost = numberOrUndefined(value);
	return cost === undefined ? 0 : cost * 1_000_000;
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
