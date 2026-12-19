# Provider configuration

Set environment variables in the process that launches Mythos. Review [.env.example](../.env.example) in the source checkout. A file named .env is not automatically loaded by the CLI. Keep credentials outside Git. Only enable providers that may receive your project data.

| Provider | Key | Default model | Override |
|---|---|---|---|
| Anthropic | `ANTHROPIC_API_KEY` | Opus 5, Sonnet 5, Haiku 4.5 by tier | `MYTHOS_ANTHROPIC_MODEL_HIGH`, `_MEDIUM`, `_LOW` |
| OpenAI | `OPENAI_API_KEY` | `gpt-6-luna` | `MYTHOS_OPENAI_MODEL` |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-flash` | `MYTHOS_DEEPSEEK_MODEL` |
| Surplus | `SURPLUS_API_KEY` | `claude-opus-4.8` | `MYTHOS_SURPLUS_MODEL` |

The OpenAI-compatible clients also read suffixes such as `MYTHOS_DEEPSEEK_MODEL_HIGH=deepseek-v4-pro`. An explicit tier takes precedence over the shared model. For other endpoints use the matching variable, such as `MYTHOS_OPENAI_BASE_URL`. Only use endpoints you control or trust. The endpoint receives the provider credential.

Use `--provider <id>` to pin one provider. Auto selection can choose among configured services based on availability, recent request success, latency and estimated price. These measurements do not measure correctness. `--no-fallback` disables trying another provider after a failure. The first automatic selection can still vary. Use a single credential and pin the provider for sensitive work.

## Request behavior

- Claude Opus 5 and Sonnet 5 use adaptive thinking with output effort. Supported legacy models retain manual thinking. Check account access and compatibility before pinning another model.
- GPT-6 Luna uses Chat Completions with `max_completion_tokens`. With native tools its reasoning effort is `none`, as required by the endpoint. Text mode can map the selected effort. To escalate between models with tools, configure separate tier IDs compatible with Chat Completions.
- DeepSeek Flash and V4 Pro use low, high and max for the three text tiers. Tool mode disables thinking to avoid requiring replay of private reasoning content.
- Other OpenAI-compatible endpoints differ in supported roles, flags, streaming and tool calling. Configure a tested model before depending on an override.

## Budgets and evidence

A request reserves an estimated input allowance and clamps output to the remaining session budget. Actual tokenization, provider retries, cache charges, missing usage and prompt compression affect totals. Enforce billing limits at the provider. Unknown model prices use a labeled fallback. DeepSeek estimates use peak uncached prices. A configured `MYTHOS_PRICE_MULTIPLIER_OPENAI` or corresponding provider multiplier adjusts list estimates.

Receipts record returned calls for the prompt, inspection, correction and test repair. These records are distinct from low-level HTTP attempts or a provider invoice. A skill can change the model, output limit and budget. Review skills and memory before use.

## Source inspection

`--inspect <directory>` lets a model request up to four inspection rounds per prompt and four calls per round. Candidate paths are drawn from at most 2,000 eligible Git-tracked text files under the selected folder. Files over 200,000 bytes, hidden paths, common credential names, policy-restricted files and ignored paths are excluded. List pages contain up to 100 paths. Per read, the limit is 160 lines or 12,000 characters. Literal search examines up to 200 files per page and returns at most 25 matches. The model can ask for later pages using `startLine`. Filtering cannot guarantee that source is free of confidential information. Tool results may enter saved conversation history.

## Reference material

- [Claude thinking compatibility](https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting)
- [OpenAI GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)
- [DeepSeek models](https://api-docs.deepseek.com/quick_start/pricing/) and [thinking options](https://api-docs.deepseek.com/guides/thinking_mode/)

Contract fixtures check request construction, tool handling, usage and incomplete replies. Before production rollout, run an opt-in smoke test with each intended provider, a small disposable project and an account-level budget. Check both a text request and a native tool call, then verify the receipt against the resulting file.
