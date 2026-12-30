import {
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type ApiKeyCredential,
	type AuthContext,
	type AuthPrompt,
	type ModelsStoreEntry,
	type ProviderAuthInteraction,
	type RefreshModelsContext,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOpenOrangeProvider } from "../src/provider.js";

const SUNPORT = "https://acme.openorange.ai";

const MODEL_INFO = {
	data: [
		{
			model_name: "anthropic/claude-sonnet-5",
			model_info: { mode: "chat", max_input_tokens: 200_000, max_output_tokens: 64_000 },
		},
		{ model_name: "openai/gpt-5.5", model_info: { mode: "responses" } },
	],
};

function stubSunport(overrides: Record<string, unknown> = {}) {
	const fetchMock = vi.fn(async (url: string | URL) => {
		const path = new URL(String(url)).pathname;
		if (path === "/v1/model/info") return Response.json(overrides["modelInfo"] ?? MODEL_INFO);
		if (path === "/key/info") {
			return Response.json(overrides["keyInfo"] ?? { info: { user_id: "kim", key_alias: "pi-kim" } });
		}
		return new Response("not found", { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function interaction(answers: string[]): ProviderAuthInteraction {
	const queue = [...answers];
	return {
		signal: new AbortController().signal,
		prompt: async (_prompt: AuthPrompt) => {
			const next = queue.shift();
			if (next === undefined) throw new Error("unexpected prompt");
			return next;
		},
		notify: () => undefined,
	};
}

function authContext(env: Record<string, string> = {}): AuthContext {
	return {
		env: async (name: string) => env[name],
		fileExists: async () => false,
	};
}

function operationSignal(): AbortSignal {
	return new AbortController().signal;
}

function memoryStore() {
	let value: ModelsStoreEntry | undefined;
	return {
		context(credential: ApiKeyCredential | undefined, allowNetwork: boolean): RefreshModelsContext {
			return {
				credential,
				stored: value,
				publish: async ({ persist, update }) => {
					if (persist === null) value = undefined;
					else if (persist !== undefined) value = persist;
					update?.();
					return true;
				},
				allowNetwork,
				signal: operationSignal(),
			};
		},
		read: () => value,
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	delete process.env["OPENORANGE_BASE_URL"];
	delete process.env["OPENORANGE_API_KEY"];
});

describe("login", () => {
	it("stores the Sunport, the key, and the key owner", async () => {
		stubSunport();
		const provider = createOpenOrangeProvider();
		const credential = await provider.auth.apiKey?.login?.(
			interaction(["acme.openorange.ai", "sk-test"]),
		);
		expect(credential).toEqual({
			type: "api_key",
			key: "sk-test",
			env: { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_USER_ID: "kim" },
		});
		expect(provider.getModels().map((model) => model.id)).toEqual([
			"anthropic/claude-sonnet-5",
			"openai/gpt-5.5",
		]);
	});

	it("rejects a localhost Sunport before asking for the key", async () => {
		stubSunport();
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.login?.(interaction(["http://localhost:4000", "sk-test"])),
		).rejects.toThrow(/https/);
	});

	it("fails when the key is rejected by the Sunport", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 401 })));
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-bad"])),
		).rejects.toThrow("OpenOrange /v1/model/info failed: 401: no. Check the model key.");
	});

	it("lists a key's models with what the Sunport says about them", async () => {
		const sol = {
			mode: "responses",
			max_input_tokens: 500_000,
			max_output_tokens: 128_000,
			input_cost_per_token: 0.000002,
			output_cost_per_token: 0.00001,
			cache_read_input_token_cost: 0.0000001,
			cache_creation_input_token_cost: 0.0000025,
			pi_api: "openai-responses",
			pi_reasoning: true,
			pi_thinking_level_map: { off: null, minimal: null, low: "low", high: "high", xhigh: "xhigh" },
		};
		const opus = {
			mode: "chat",
			max_input_tokens: 1_000_000,
			pi_api: "anthropic-messages",
			pi_reasoning: true,
			pi_compat: { forceAdaptiveThinking: true },
		};
		stubSunport({
			modelInfo: {
				data: [
					{ model_name: "openai/gpt-6.2-sol", model_info: sol },
					{
						model_name: "anthropic/claude-opus-5-5",
						model_info: opus,
					},
				],
			},
		});
		const provider = createOpenOrangeProvider();
		await provider.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-test"]));
		const byId = new Map(provider.getModels().map((model) => [model.id, model]));
		expect(byId.get("openai/gpt-6.2-sol")).toMatchObject({
			api: "openai-responses",
			baseUrl: `${SUNPORT}/v1`,
			reasoning: true,
			contextWindow: 500_000,
			maxTokens: 128_000,
			cost: { input: 2, output: 10, cacheRead: expect.closeTo(0.1, 10), cacheWrite: 2.5 },
			thinkingLevelMap: { off: null, minimal: null, low: "low", high: "high", xhigh: "xhigh" },
		});
		expect(byId.get("anthropic/claude-opus-5-5")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: SUNPORT,
			compat: { forceAdaptiveThinking: true },
		});
	});

	it("still logs in when /key/info is unavailable", async () => {
		stubSunport({ keyInfo: undefined });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string | URL) =>
				new URL(String(url)).pathname === "/v1/model/info"
					? Response.json(MODEL_INFO)
					: new Response("forbidden", { status: 403 }),
			),
		);
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-test"])),
		).resolves.toEqual({
			type: "api_key",
			key: "sk-test",
			env: { OPENORANGE_BASE_URL: SUNPORT },
		});
	});

	it("synchronizes Pi model state after login", async () => {
		stubSunport();
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(createOpenOrangeProvider());

		await expect(
			runtime.login("openorange", "api_key", interaction(["acme.openorange.ai", "sk-test"])),
		).resolves.toMatchObject({ type: "api_key", key: "sk-test" });
		expect(runtime.getAvailableSnapshot().filter((model) => model.provider === "openorange")).toHaveLength(
			2,
		);
	});
});

describe("resolve", () => {
	it.each([
		["a key without an address", { type: "api_key", key: "sk-saved" }],
		["an address without a key", { type: "api_key", env: { OPENORANGE_BASE_URL: SUNPORT } }],
	] as [string, ApiKeyCredential][])("never completes %s from the environment", async (_case, credential) => {
		const provider = createOpenOrangeProvider();
		const ctx = authContext({ OPENORANGE_BASE_URL: "https://other.openorange.ai", OPENORANGE_API_KEY: "sk-env" });
		await expect(
			provider.auth.apiKey?.resolve({ ctx, credential, signal: operationSignal() }),
		).resolves.toBeUndefined();
	});

	const credential: ApiKeyCredential = {
		type: "api_key",
		key: "sk-test",
		env: { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_USER_ID: "kim" },
	};

	it("uses the stored credential", async () => {
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.resolve({ ctx: authContext(), credential, signal: operationSignal() }),
		).resolves.toEqual({
			auth: { apiKey: "sk-test" },
			env: { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_USER_ID: "kim" },
			source: `stored credential (acme.openorange.ai)`,
		});
	});

	it("falls back to environment configuration", async () => {
		const provider = createOpenOrangeProvider();
		const ctx = authContext({
			OPENORANGE_BASE_URL: "acme.openorange.ai",
			OPENORANGE_API_KEY: "sk-env",
		});
		await expect(
			provider.auth.apiKey?.resolve({ ctx, credential: undefined, signal: operationSignal() }),
		).resolves.toEqual({
			auth: { apiKey: "sk-env" },
			env: { OPENORANGE_BASE_URL: SUNPORT },
			source: "OPENORANGE_BASE_URL (acme.openorange.ai)",
		});
	});

	it("is unconfigured without a key", async () => {
		const provider = createOpenOrangeProvider();
		const ctx = authContext({ OPENORANGE_BASE_URL: SUNPORT });
		await expect(
			provider.auth.apiKey?.resolve({ ctx, credential: undefined, signal: operationSignal() }),
		).resolves.toBeUndefined();
	});

	it("is unconfigured when the stored Sunport address is not usable", async () => {
		const provider = createOpenOrangeProvider();
		await expect(
			provider.auth.apiKey?.resolve({
				ctx: authContext(),
				credential: { type: "api_key", key: "sk-test", env: { OPENORANGE_BASE_URL: "localhost" } },
				signal: operationSignal(),
			}),
		).resolves.toBeUndefined();
	});
});

describe("loadFromEnv", () => {
	afterEach(() => vi.unstubAllEnvs());

	function env(values: Record<string, string>) {
		for (const name of ["OPENORANGE_BASE_URL", "OPENORANGE_API_KEY", "PI_OFFLINE"]) vi.stubEnv(name, values[name] ?? "");
	}

	it("has the models before Pi's first refresh, and keeps them over a saved list", async () => {
		stubSunport();
		env({ OPENORANGE_BASE_URL: "acme.openorange.ai/v1", OPENORANGE_API_KEY: "sk-test" });
		const provider = createOpenOrangeProvider();
		await provider.loadFromEnv();
		expect(provider.getModels().map((model) => model.id)).toEqual(["anthropic/claude-sonnet-5", "openai/gpt-5.5"]);

		const store = memoryStore();
		await createOpenOrangeProvider().refreshModels?.(store.context(undefined, true));
		stubSunport({ modelInfo: { data: [MODEL_INFO.data[0]] } });
		const later = createOpenOrangeProvider();
		await later.loadFromEnv();
		await later.refreshModels?.(store.context(undefined, false));
		expect(later.getModels().map((model) => model.id)).toEqual(["anthropic/claude-sonnet-5"]);
	});

	it("gives way to a login on another Sunport", async () => {
		stubSunport();
		env({ OPENORANGE_BASE_URL: "https://other.openorange.ai", OPENORANGE_API_KEY: "sk-test" });
		const provider = createOpenOrangeProvider();
		await provider.loadFromEnv();
		expect(provider.getModels()).toHaveLength(2);
		const login: ApiKeyCredential = { type: "api_key", key: "sk-test", env: { OPENORANGE_BASE_URL: SUNPORT } };
		await provider.refreshModels?.(memoryStore().context(login, false));
		expect(provider.getModels()).toEqual([]);
	});

	it("gives way to a login on the same Sunport, whose key may use other models", async () => {
		stubSunport();
		env({ OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_API_KEY: "sk-env" });
		const provider = createOpenOrangeProvider();
		await provider.loadFromEnv();
		const login: ApiKeyCredential = { type: "api_key", key: "sk-test", env: { OPENORANGE_BASE_URL: SUNPORT } };
		const saved = provider.getModels().slice(0, 1);
		await provider.refreshModels?.({
			...memoryStore().context(login, false),
			stored: { models: saved, checkedAt: Date.now() },
		});
		expect(provider.getModels()).toEqual(saved);
		// Offline again, with nothing saved to read this time: the list stays.
		await provider.refreshModels?.(memoryStore().context(login, false));
		expect(provider.getModels()).toEqual(saved);
	});

	it("lets Pi start when the Sunport doesn't answer", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
		env({ OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_API_KEY: "sk-test" });
		const provider = createOpenOrangeProvider();
		await provider.loadFromEnv();
		expect(provider.getModels()).toEqual([]);
	});

	it.each([
		["no key", { OPENORANGE_BASE_URL: SUNPORT }],
		["no address", { OPENORANGE_API_KEY: "sk-test" }],
		["offline", { OPENORANGE_BASE_URL: SUNPORT, OPENORANGE_API_KEY: "sk-test", PI_OFFLINE: "1" }],
	])("asks nobody with %s", async (_case, values) => {
		const fetchMock = stubSunport();
		env(values);
		await createOpenOrangeProvider().loadFromEnv();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("refreshModels", () => {
	const credential: ApiKeyCredential = {
		type: "api_key",
		key: "sk-test",
		env: { OPENORANGE_BASE_URL: SUNPORT },
	};

	it("fetches and persists the Sunport catalog", async () => {
		stubSunport();
		const provider = createOpenOrangeProvider();
		const store = memoryStore();
		await provider.refreshModels?.(store.context(credential, true));
		expect(provider.getModels()).toHaveLength(2);
		expect(store.read()?.models).toHaveLength(2);
	});

	it("serves the cached catalog offline", async () => {
		stubSunport();
		const first = createOpenOrangeProvider();
		await first.auth.apiKey?.login?.(interaction(["acme.openorange.ai", "sk-test"]));

		const offline = createOpenOrangeProvider();
		await offline.refreshModels?.({
			credential,
			stored: { models: first.getModels(), checkedAt: Date.now() },
			publish: async ({ update }) => {
				update?.();
				return true;
			},
			allowNetwork: false,
			signal: operationSignal(),
		});
		expect(offline.getModels()).toHaveLength(2);
	});

	it.each(["https://other.openorange.ai", `${SUNPORT}:8443`, `${SUNPORT}.example`])(
		"drops a catalog cached for another origin (%s)",
		async (cachedSunport) => {
			stubSunport();
			const store = memoryStore();
			const first = createOpenOrangeProvider();
			await first.refreshModels?.(
				store.context(
					{ ...credential, env: { OPENORANGE_BASE_URL: cachedSunport } },
					true,
				),
			);
			expect(first.getModels()).toHaveLength(2);

			const offline = createOpenOrangeProvider();
			await offline.refreshModels?.(store.context(credential, false));
			expect(offline.getModels()).toEqual([]);
		},
	);

	it.each([
		["no address", { type: "api_key", key: "sk-saved" }],
		["an unusable address", { type: "api_key", key: "sk-saved", env: { OPENORANGE_BASE_URL: "http://10.0.0.1" } }],
		["no key", { type: "api_key", env: { OPENORANGE_BASE_URL: SUNPORT } }],
	] as [string, ApiKeyCredential][])("never fills a login with %s from the environment", async (_case, login) => {
		const fetchMock = stubSunport();
		process.env["OPENORANGE_BASE_URL"] = "https://other.openorange.ai";
		process.env["OPENORANGE_API_KEY"] = "sk-env";
		await createOpenOrangeProvider().refreshModels?.(memoryStore().context(login, true));
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("leaves out saved models that can't chat", async () => {
		stubSunport();
		const first = createOpenOrangeProvider();
		await first.refreshModels?.(memoryStore().context(credential, true));
		const [chat, other] = first.getModels();
		const provider = createOpenOrangeProvider();
		await provider.refreshModels?.({
			...memoryStore().context(credential, false),
			stored: { models: [chat, { ...other, type: "classifier" }] as never, checkedAt: Date.now() },
		});
		expect(provider.getModels()).toEqual([chat]);
	});

	it("does nothing without configuration", async () => {
		const fetchMock = stubSunport();
		const provider = createOpenOrangeProvider();
		await provider.refreshModels?.(memoryStore().context(undefined, true));
		expect(fetchMock).not.toHaveBeenCalled();
		expect(provider.getModels()).toEqual([]);
	});
});

describe("requests", () => {
	it.each(["https://other.openorange.ai/v1", "http://acme.openorange.ai/v1", `${SUNPORT}.example/v1`])(
		"never sends the key to %s",
		async (baseUrl) => {
			const fetchMock = stubSunport();
			const provider = createOpenOrangeProvider();
			await provider.auth.apiKey?.login?.(interaction([SUNPORT, "sk-test"]));
			fetchMock.mockClear();
			const model = { ...provider.getModels()[1]!, baseUrl };
			const options = { apiKey: "sk-test", env: { OPENORANGE_BASE_URL: SUNPORT } };
			const context = normalizeContext({ messages: [] });
			expect(() => provider.stream(model, context, options)).toThrow("isn't the Sunport");
			expect(() => provider.streamSimple(model, context, options)).toThrow("isn't the Sunport");
			expect(() => provider.streamSimple(model, context, { apiKey: "sk-test" })).toThrow("isn't the Sunport");
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);
});
