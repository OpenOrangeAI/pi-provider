# OpenOrange for Pi

Use the models of your [OpenOrange](https://openorange.ai) Sunport in [Pi](https://pi.dev). Sign in once with a model
key, then pick any model the key may use.

## Install

On npm soon. Until then:

```bash
pi install git:github.com/OpenOrangeAI/pi-provider
```

To try it for one session without installing it:

```bash
pi -e git:github.com/OpenOrangeAI/pi-provider
```

## Sign in

First make a model key in your Sunport, under **Settings** › **Personal keys** › **Model keys**, or ask an administrator
for one. Copy the key and the base URL shown with it.

In Pi, type `/login`, choose **Sign in with an API key**, then **OpenOrange**. Pi asks for two things:

1. **Sunport address**: the base URL shown with the new key, such as `https://<your-sunport>.openorange.cloud/v1`. It
   isn't the address in your browser, which starts with `web.`.
2. **Model key**: it starts with `sk-`.

Pi then says that no default model is set. That's expected: type `/model` to pick one.

Pi keeps the key in `~/.pi/agent/auth.json` on your computer. The extension sends it only to your Sunport.

## Without signing in

For scripts and CI, set two variables instead:

```bash
export OPENORANGE_BASE_URL="https://<your-sunport>.openorange.cloud/v1"
export OPENORANGE_API_KEY=sk-...
pi --provider openorange --model MODEL -p "Say hello"
```

`pi --list-models openorange` shows what to put for `MODEL`.

## What you get

- **The models your key may use**, with each one's context window, price, thinking levels and image support. Your Sunport
  supplies the list, so a new model appears without an update here.
- **Each model on the protocol it works best with:** OpenAI Responses, Anthropic Messages or OpenAI Chat Completions.
- **Prompt caching** wherever the model supports it, so a long session doesn't pay full price for the same text again.
- **Your requests in one place:** the Sunport lists each call with its model and cost.

## Moving from the git package

If you installed `git:github.com/2bb-dev/pi-openorange-provider`, replace it. Your sign-in stays:

```bash
pi remove git:github.com/2bb-dev/pi-openorange-provider
pi install git:github.com/OpenOrangeAI/pi-provider
```

## Development

```bash
npm install
npm test
npm run typecheck
```

`test/live.test.ts` calls a real Sunport and spends real tokens. It's skipped unless you name one:

```bash
OPENORANGE_BASE_URL="https://<your-sunport>.openorange.cloud/v1" OPENORANGE_API_KEY=sk-... \
  OPENORANGE_LIVE_MODEL=MODEL npx vitest run test/live.test.ts
```

## Links

- [OpenOrange documentation](https://docs.openorange.ai)
- [Make your own model key](https://docs.openorange.ai/models-and-billing/make-your-own-model-key)
- [Pi packages](https://pi.dev/packages)

[MIT](LICENSE)
