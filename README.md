# feature-doc

Generate a **product specification** — `docs/FEATURES.md` — for an app directly from its source
code, using an LLM, gated by a hash of the source it was generated from.

The spec is written for two readers: a human who wants to understand what the product does and
why, and an AI coding agent checking whether a change would regress a user-visible guarantee.
It is a specification, not an inventory: overview, **invariants** (non-negotiable guarantees),
**not supported** (deliberate limits), and capabilities grouped along the user's journey, each
with an intent, behaviour, constraints and a source citation.

```
docs/FEATURES.md
├── Overview              what it is, who it's for, the core loop
├── Contents
├── Invariants            MUST / MUST NOT / NEVER user-visible guarantees  ← regression check
├── Not supported         deliberate limits and rejections
└── Capability sections   (Import, Choose a target, Review, …, Export)
    └── ### Feature name
        Intent        — why it exists
        Behaviour     — exactly what it does, with numbers and limits
        Constraints   — user-visible rules the code enforces (optional)
        Where         — source citation
```

## How it works

- `build` hashes the app source (and test names) into a 16-char `source-hash` committed in the
  doc's header. If the hash matches, it is a no-op and **no LLM call is made**.
- When the source changes, `build` sends the source corpus + README (purpose evidence only) +
  the **previous spec** to the configured model, and the previous spec is fed back so naming,
  ordering and wording stay stable across regenerations. The response is parsed as JSON and
  rendered to Markdown deterministically (so formatting/TOC/anchors never drift).
- `check` is deterministic and makes no LLM call: it fails if the doc is missing or its hash is
  stale. Run it in CI `verify` so stale specs block the deploy.
- On `main`, CI runs `build` and commits the refreshed doc (see `templates/ci.yml.snippet`).
- A **completeness guard** refuses to write a spec with ≥15% fewer features than the previous
  one; pass `--allow-shrink` when a reduction is intentional. Generation also fails if the
  required sections/fields are missing.

## Usage

```sh
node bin/feature-doc.mjs build            # regenerate if source changed
node bin/feature-doc.mjs build --force    # regenerate even if hash matches
node bin/feature-doc.mjs check            # fail if stale (no LLM call)
```

Flags: `--root <dir>` (default cwd), `--config <file>` (default `<root>/feature-doc.json`),
`--out <path>`, `--force`, `--allow-shrink`.

### Using it in a repo (git dependency, no npm publish)

Point `package.json` at a tag of this repo:

```json
{
  "devDependencies": {
    "@maxnewlands/feature-doc": "github:maxnewlands/feature-doc#v0.1.1"
  },
  "scripts": {
    "docs:build": "feature-doc build",
    "docs:check": "feature-doc check"
  }
}
```

Works with npm, pnpm and bun (public repo → no auth in CI/Vercel). Keep tags immutable; pin a
commit SHA instead if you ever need to rewrite one. Note that Dependabot generally does not bump
git dependencies — update the tag by hand (or publish to npm later for semver tooling).

Vendoring instead (e.g. if you prefer zero install-time dependency): copy `bin/feature-doc.mjs`
into the repo as `scripts/feature-doc.mjs`, set `"scriptName": "scripts/feature-doc.mjs"` in
`feature-doc.json`, and use `node scripts/feature-doc.mjs` in the two scripts above.

Add `docs:check` to `verify`, and the `templates/ci.yml.snippet` steps to the workflow that runs
on `main` (it needs `permissions: contents: write` and the model API key as a secret).

### Configuring a provider

Zero-config inference works when one of these env vars is present:

| Env var present | Provider preset | Default base URL | Default model |
|---|---|---|---|
| `DEEPSEEK_API_KEY` | `openai-compatible` | `https://api.deepseek.com` | `deepseek-flash` |
| `OPENAI_API_KEY` | `openai-compatible` | `https://api.openai.com/v1` | — set `FEATURE_DOC_MODEL` |
| `ANTHROPIC_API_KEY` | `anthropic` | `https://api.anthropic.com/v1` | — set `FEATURE_DOC_MODEL` |
| `FEATURE_DOC_API_KEY` + `FEATURE_DOC_BASE_URL` | `openai-compatible` | — | — set `FEATURE_DOC_MODEL` |

Explicit configuration (env overrides `feature-doc.json`):

```jsonc
// feature-doc.json — see feature-doc.json.example
{
  "provider": "openai-compatible",        // "openai-compatible" | "anthropic"
  "baseURL": "https://api.deepseek.com",  // any OpenAI-compatible endpoint (OpenAI, OpenRouter, Ollama, vLLM, …)
  "model": "deepseek-flash",
  "apiKeyEnv": "DEEPSEEK_API_KEY",
  "jsonMode": true,                        // set false for endpoints that reject response_format
  "temperature": 0.2,
  "maxTokens": 16000,                      // anthropic only
  "out": "docs/FEATURES.md",
  "readme": "README.md",                   // null to omit
  "sourceDirs": ["src", "app", "components", "hooks", "lib"],
  "extraFiles": ["index.html"],
  "skip": ["node_modules", "\\/\\.git\\/", "\\/components\\/ui\\/", "..."]  // replaces the defaults
}
```

Env overrides: `FEATURE_DOC_PROVIDER`, `FEATURE_DOC_BASE_URL`, `FEATURE_DOC_MODEL`,
`FEATURE_DOC_API_KEY` (checked before the provider's conventional key var),
`FEATURE_DOC_JSON_MODE`.

Two provider adapters are built in, both plain `fetch` calls (no SDKs):
`openai-compatible` (covers OpenAI, DeepSeek, OpenRouter, Together, Ollama, LM Studio, vLLM, …)
and `anthropic`. If an endpoint rejects `response_format`, the script retries without it.

## Using the spec to prevent regressions

Add the snippet in `templates/AGENTS.md.snippet` to each repo's `AGENTS.md` so agents are told to
read `docs/FEATURES.md`, treat its **Invariants** as non-negotiable, and flag any change that
breaks them (or adds/removes a listed capability) as a spec change. The `docs:check` gate plus
the changed-spec diff in PRs makes those changes visible to human review.

## Privacy

The generator sends your app's source (and README / previous spec) to whichever LLM endpoint you
configure. API keys are read from env vars only and never written to the spec. The generated
`docs/FEATURES.md` is a normal committed file — review it before committing into public repos.

## Development

This repo is the canonical source of truth for the prompt, schema, renderer and templates. Tag
releases (`v0.1.0`, …) and sync the CLI into app repos from the tag. Changes to the prompt or
rendering are versioned; repos pin a tag and regenerate on their own schedule.
