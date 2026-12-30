import type {
	Api,
	ApiKeyCredential,
	AuthContext,
	AuthInteraction,
	Model,
	Provider,
	ProviderEnv,
	ProviderStreamOptions,
	RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";

import { withOpenOrangePayload } from "./payload.js";
import {
	API_KEY_ENV,
	BASE_URL_ENV,
	PROVIDER_ID,
	PROVIDER_NAME,
	USER_ID_ENV,
	normalizeBaseUrl,
} from "./config.js";
import { type KeyIdentity, fetchKeyIdentity, fetchModels, toModels } from "./catalog.js";

interface ResolvedConfig {
	sunportUrl: string;
	apiKey: string;
	userId?: string;
	fromCredential: boolean;
}

/** How long Pi's start waits for the Sunport when only the environment names it. */
const ENV_LOAD_TIMEOUT_MS = 5_000;

export interface OpenOrangeProvider extends Provider<Api> {
	/**
	 * Load the models for OPENORANGE_BASE_URL and OPENORANGE_API_KEY. `pi -p` and
	 * `pi --list-models` don't refresh models from the network, so without this
	 * they'd find none until someone logs in. Never throws: Pi starts without
	 * the models, and its next refresh tries again.
	 */
	loadFromEnv(): Promise<void>;
}

export function createOpenOrangeProvider(): OpenOrangeProvider {
	let models: Model<Api>[] = [];
	let fromEnv = false;

	return {
		async loadFromEnv() {
			const sunportUrl = envSunportUrl();
			const apiKey = process.env[API_KEY_ENV]?.trim();
			if (!sunportUrl || !apiKey || /^(1|true|yes)$/i.test(process.env["PI_OFFLINE"] ?? "")) return;
			try {
				models = toModels(await fetchModels(sunportUrl, apiKey, AbortSignal.timeout(ENV_LOAD_TIMEOUT_MS)), sunportUrl);
				fromEnv = true;
			} catch {
				// Pi says there are no models; /login shows the reason.
			}
		},

		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		auth: {
			apiKey: {
				name: "OpenOrange model key",

				async login(interaction: AuthInteraction): Promise<ApiKeyCredential> {
					const entered = await interaction.prompt({
						type: "text",
						message: "OpenOrange Sunport address",
						placeholder: process.env[BASE_URL_ENV] ?? "https://<your-sunport>.openorange.cloud/v1",
					});
					const sunportUrl = normalizeBaseUrl(entered.trim() || process.env[BASE_URL_ENV] || "");

					const apiKey = (
						await interaction.prompt({
							type: "secret",
							message: "OpenOrange model key (sk-...)",
						})
					).trim();
					if (!apiKey) throw new Error("An OpenOrange model key is required");

					// Fail the login here rather than on the first model request.
					const offered = await fetchModels(sunportUrl, apiKey, interaction.signal);
					const identity: KeyIdentity = await fetchKeyIdentity(
						sunportUrl,
						apiKey,
						interaction.signal,
					).catch(() => ({}) as KeyIdentity);
					models = toModels(offered, sunportUrl);
					fromEnv = false;
					interaction.notify({
						type: "info",
						message: `OpenOrange: ${models.length} model(s) available on ${hostOf(sunportUrl)}`,
					});

					const userId = identity.userId ?? identity.keyAlias;
					return {
						type: "api_key",
						key: apiKey,
						env: {
							[BASE_URL_ENV]: sunportUrl,
							...(userId ? { [USER_ID_ENV]: userId } : {}),
						},
					};
				},

				async check({ ctx, credential }) {
					const config = await resolveConfig(ctx, credential);
					return config
						? { type: "api_key", source: sourceLabel(config) }
						: undefined;
				},

				async resolve({ ctx, credential }) {
					const config = await resolveConfig(ctx, credential);
					if (!config) return undefined;
					const env: ProviderEnv = {
						[BASE_URL_ENV]: config.sunportUrl,
						...(config.userId ? { [USER_ID_ENV]: config.userId } : {}),
					};
					return {
						auth: { apiKey: config.apiKey },
						env,
						source: sourceLabel(config),
					};
				},
			},
		},

		getModels: () => models,

		async refreshModels(context: RefreshModelsContext): Promise<void> {
			// The address and the key come from the same place, so a key never goes to another Sunport's address.
			const login = context.credential;
			const sunportUrl = login ? credentialSunportUrl(login) : envSunportUrl();
			const apiKey = login ? (login.type === "api_key" ? login.key : undefined) : process.env[API_KEY_ENV]?.trim();
			// Keep only this Sunport's models: the ones just loaded, else the saved ones. What another key in the
			// environment may use says nothing about a login.
			const loaded = login && fromEnv ? [] : models.filter((model) => belongsTo(model, sunportUrl));
			if (context.stored || loaded.length < models.length) {
				const saved = (context.stored?.models ?? []).filter(
					(model): model is Model<Api> =>
						model.provider === PROVIDER_ID &&
						(!("type" in model) || model.type === "chat") &&
						belongsTo(model, sunportUrl),
				);
				const published = await context.publish({
					update: () => {
						models = loaded.length > 0 ? loaded : saved;
						if (loaded.length === 0) fromEnv = false;
					},
				});
				if (!published) return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			if (!sunportUrl || !apiKey) return;

			const offered = await fetchModels(sunportUrl, apiKey, context.signal);
			if (context.signal.aborted) return;
			const refreshed = toModels(offered, sunportUrl);
			await context.publish({
				persist: { models: refreshed, checkedAt: Date.now() },
				update: () => {
					models = refreshed;
					fromEnv = false;
				},
			});
		},

		stream: (model, context, options) => {
			assertOwnSunport(model, options?.env);
			return stream(model, context, withOpenOrangePayload(model, options) as ProviderStreamOptions | undefined);
		},
		streamSimple: (model, context, options) => {
			assertOwnSunport(model, options?.env);
			return streamSimple(model, context, withOpenOrangePayload(model, options));
		},
	};
}

/** Pi's models.json can point a model anywhere; the key goes only to the Sunport it belongs to. */
function assertOwnSunport(model: Model<Api>, env: ProviderEnv | undefined): void {
	const sunportUrl = safeNormalize(env?.[BASE_URL_ENV]);
	if (!sunportUrl || !belongsTo(model, sunportUrl)) {
		throw new Error(`OpenOrange: ${model.id} points to ${model.baseUrl}, which isn't the Sunport this key belongs to.`);
	}
}

async function resolveConfig(
	ctx: AuthContext,
	credential: ApiKeyCredential | undefined,
): Promise<ResolvedConfig | undefined> {
	// As in refreshModels: the address and the key come from the same place.
	const rawUrl = credential ? credential.env?.[BASE_URL_ENV] : await ctx.env(BASE_URL_ENV);
	const apiKey = credential ? credential.key : await ctx.env(API_KEY_ENV);
	if (!rawUrl?.trim() || !apiKey?.trim()) return undefined;

	let sunportUrl: string;
	try {
		sunportUrl = normalizeBaseUrl(rawUrl);
	} catch {
		return undefined;
	}
	return {
		sunportUrl,
		apiKey: apiKey.trim(),
		userId: credential?.env?.[USER_ID_ENV],
		fromCredential: Boolean(credential?.key),
	};
}

function credentialSunportUrl(credential: RefreshModelsContext["credential"]): string | undefined {
	if (credential?.type !== "api_key") return undefined;
	return safeNormalize(credential.env?.[BASE_URL_ENV]);
}

function envSunportUrl(): string | undefined {
	return safeNormalize(process.env[BASE_URL_ENV]);
}

function safeNormalize(value: string | undefined): string | undefined {
	if (!value?.trim()) return undefined;
	try {
		return normalizeBaseUrl(value);
	} catch {
		return undefined;
	}
}

function belongsTo(model: { baseUrl: string }, sunportUrl: string | undefined): boolean {
	const endpoint = URL.parse(model.baseUrl);
	return endpoint?.protocol === "https:" && endpoint.origin === sunportUrl;
}

function sourceLabel(config: ResolvedConfig): string {
	return config.fromCredential
		? `stored credential (${hostOf(config.sunportUrl)})`
		: `${BASE_URL_ENV} (${hostOf(config.sunportUrl)})`;
}

function hostOf(sunportUrl: string): string {
	try {
		return new URL(sunportUrl).host;
	} catch {
		return sunportUrl;
	}
}
