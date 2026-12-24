# opencode-model-limits

An [OpenCode](https://opencode.ai) plugin that fills in model metadata
from each provider's own `GET {baseURL}/models` endpoint — the fields
OpenCode's `discovery: { format: "openai" }` leaves at their defaults
because it only reads model IDs.

## What it fills in

For OpenAI-compatible providers, the plugin discovers and applies:

- `limit.context` / `limit.input` / `limit.output` — from fields such as
  vLLM's `max_model_len` and `loaded_instances[].config.context_length`,
  `context_length`, `max_input_tokens`, and
  `top_provider.max_completion_tokens`.
- Display name — from `name` / `display_name`, when it differs from the
  model ID.
- Capabilities — tool support and input/output modalities (text, image,
  audio, video, pdf).
- Cost — from OpenRouter-style `pricing`, converted from USD per token
  to OpenCode's USD per million tokens (including cache read/write rates).

Only explicit server values are used. A missing field means "unknown",
never "unsupported", and a failed or slow fetch (5s timeout) just leaves
the defaults in place. Nothing blocks startup for long.

**Explicit values always win.** A discovered value is applied only when
the model is still at OpenCode's default (`context` 200000 / `output`
32000, name equal to the ID, default `["text"]` modalities, empty cost,
or `tools` still `true`). Values set in `opencode.json(c)` or from the
models.dev catalog are never overwritten.

Discovered metadata is re-fetched every 10 minutes, and on demand with
the `/model-limits` command, which reports what was found.

## Requirements

- OpenCode v2 (developed and tested with OpenCode 2.6.7 and
  `@opencode/plugin` 2.6.7).
- Providers configured as OpenAI-compatible (`package` containing
  `openai-compatible`), typically with `discovery: { format: "openai" }`.

## Install

### From GitHub (recommended)

```sh
opencode plugin add github:Nopvzutys/opencode-model-limits
```

Restart OpenCode. The plugin loads on startup, discovers metadata in
the background, and reloads the model list once results arrive.

### From a local checkout

Clone the repo, then point OpenCode at the directory in
`opencode.json(c)` (relative paths resolve from the config file):

```jsonc
{
  "plugins": ["./opencode-model-limits"]
}
```

### Loose file

Copy `src/index.ts` to your OpenCode config directory's `plugins/`
folder, named `00-model-limits.ts` (the `00-` prefix loads it first):

```sh
cp src/index.ts ~/.config/opencode/plugins/00-model-limits.ts
```

The file imports `@opencode/plugin`, which OpenCode resolves itself.

## How it works

1. On setup, the plugin registers a model transform, then collects the
   `baseURL` / `apiKey` for each OpenAI-compatible provider from the
   provider and model registries.
2. Each endpoint's `{baseURL}/models` is fetched (5s timeout, one
   request per endpoint, using the provider's configured API key).
   Only entries for models that provider actually lists are trusted.
3. Discovered values are applied through the model transform, then
   `ctx.model.reload()` picks them up.

## Privacy

The plugin only contacts base URLs you already configured, and sends
the API key you configured for that provider. Nothing is sent anywhere
else.

## Development

```sh
npm install
npm test         # node:test, no dependencies beyond the plugin SDK
npm run typecheck
```

## License

MIT — see [LICENSE](LICENSE).

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
