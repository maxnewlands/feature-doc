#!/usr/bin/env node
// feature-doc — generate a product specification (docs/FEATURES.md) from an app's source code
// using an LLM, gated by a hash of the source it was generated from.
//
//   feature-doc build [--force] [--allow-shrink]   regenerate if the source changed (no-op otherwise)
//   feature-doc check                              fail if the doc's source hash is stale (no LLM call)
//
// The doc carries a hash of the source it was generated from. CI runs `check` in verify, so a
// stale spec fails the build; on main, CI runs `build` first and commits the refreshed doc.
//
// The previous spec is fed back to the model so naming, ordering and wording stay stable across
// regenerations; a completeness guard refuses to write a spec that has shrunk by 15% or more
// unless --allow-shrink is passed.
//
// Provider-neutral: configure via feature-doc.json and/or env vars (see README.md).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
// the documented subcommands are `build` and `check`; --check remains an alias
const VALUE_FLAGS = ["--root", "--config", "--out"];
const positional = argv.filter((a, i) => !a.startsWith("-") && !VALUE_FLAGS.includes(argv[i - 1]));
const COMMAND = positional[0] || "build";
if (!["build", "check"].includes(COMMAND)) {
  console.error(`feature-doc: unknown command "${COMMAND}" (use "build" or "check")`);
  process.exit(1);
}

const CHECK = has("--check") || COMMAND === "check";
const FORCE = has("--force");
const ALLOW_SHRINK = has("--allow-shrink");
const ROOT = path.resolve(opt("--root", process.cwd()));

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------
// Configuration: feature-doc.json, overridden by env vars and CLI flags
// ---------------------------------------------------------------------------------------------
const DEFAULT_SKIP = [
  "node_modules",
  "\\/\\.git\\/",
  "\\/components\\/ui\\/",
  "routeTree\\.gen\\.",
  "\\.test\\.",
  "\\/test\\/",
  "\\/dist\\/",
  "\\/\\.vercel\\/",
  "\\/\\.next\\/",
  "\\/public\\/",
];

const configPath = path.resolve(ROOT, opt("--config", "feature-doc.json"));
let fileConfig = {};
if (existsSync(configPath)) {
  try {
    fileConfig = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    fail(`feature-doc: could not parse ${configPath}: ${e.message}`);
  }
} else if (has("--config")) {
  fail(`feature-doc: config file not found: ${configPath}`);
}

const cfg = {
  out: opt("--out", fileConfig.out || "docs/FEATURES.md"),
  readme: fileConfig.readme === null ? null : fileConfig.readme || "README.md",
  sourceDirs: fileConfig.sourceDirs || ["src", "app", "components", "hooks", "lib"],
  extraFiles: fileConfig.extraFiles || ["index.html"],
  skip: fileConfig.skip || DEFAULT_SKIP,
  scriptName: fileConfig.scriptName || "feature-doc",
  temperature: fileConfig.temperature ?? 0.2,
  maxTokens: fileConfig.maxTokens ?? 16000,
};
const OUT = path.resolve(ROOT, cfg.out);
const SKIP = cfg.skip.map((s) => new RegExp(s));

// ---------------------------------------------------------------------------------------------
// Source corpus + hash
// ---------------------------------------------------------------------------------------------
const sourceDirs = cfg.sourceDirs.filter((d) => existsSync(path.join(ROOT, d)));
const files = [];

const walk = (d) => {
  for (const n of readdirSync(d)) {
    const f = path.join(d, n);
    const st = statSync(f);
    if (st.isDirectory()) {
      if (!SKIP.some((r) => r.test(f + "/"))) walk(f);
    } else if (/\.(tsx?|jsx?|css|html)$/.test(n) && !SKIP.some((r) => r.test(f))) {
      files.push(f);
    }
  }
};
for (const d of sourceDirs) walk(path.join(ROOT, d));
// single-file static apps and other explicitly listed extra files
for (const f of cfg.extraFiles) {
  const p = path.join(ROOT, f);
  if (existsSync(p) && !files.includes(p)) files.push(p);
}

if (files.length === 0) {
  fail(
    `feature-doc: no source files found under ${ROOT} (looked in: ${cfg.sourceDirs.join(", ")}). ` +
      `Set "sourceDirs" in feature-doc.json if your app lives elsewhere.`,
  );
}

let corpus = "";
for (const f of files.sort()) {
  const rel = path.relative(ROOT, f);
  const text = readFileSync(f, "utf8");
  if (text.length > 60000) continue;
  corpus += `\n\n===== FILE: ${rel} =====\n${text}`;
}

const testNames = [];
const walkTests = (d) => {
  for (const n of readdirSync(d)) {
    const f = path.join(d, n);
    const st = statSync(f);
    if (st.isDirectory()) {
      if (!/node_modules|\.git|\.next|\.vercel|\/dist\//.test(f + "/")) walkTests(f);
    } else if (/\.test\.tsx?$/.test(n)) {
      const t = readFileSync(f, "utf8");
      for (const m of t.matchAll(/(?:it|test)\(\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g))
        testNames.push(m[2].replace(/\s+/g, " ").trim());
    }
  }
};
walkTests(ROOT);

const sourceHash = createHash("sha256")
  .update(corpus)
  .update("\n#tests\n" + testNames.join("\n"))
  .digest("hex")
  .slice(0, 16);

const HASH_RE = /^<!-- feature-doc source-hash: ([0-9a-f]+) -->$/m;

// ---------------------------------------------------------------------------------------------
// check / up-to-date short-circuits (before any provider config is required)
// ---------------------------------------------------------------------------------------------
if (CHECK) {
  if (!existsSync(OUT)) {
    fail(`feature-doc: ${cfg.out} is missing — run \`docs:build\` and commit it.`);
  }
  const m = readFileSync(OUT, "utf8").match(HASH_RE);
  if (!m || m[1] !== sourceHash) {
    fail(
      `feature-doc: ${cfg.out} is stale (source changed since it was generated).\n` +
        `Run \`docs:build\` and commit the result.`,
    );
  }
  console.log("feature doc ok");
  process.exit(0);
}

if (existsSync(OUT) && !FORCE) {
  const m = readFileSync(OUT, "utf8").match(HASH_RE);
  if (m && m[1] === sourceHash) {
    console.log("feature doc up to date (source unchanged)");
    process.exit(0);
  }
}

// ---------------------------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------------------------
const PRESETS = {
  deepseek: {
    provider: "openai-compatible",
    baseURL: "https://api.deepseek.com",
    model: "deepseek-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
  },
  openai: {
    provider: "openai-compatible",
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  anthropic: {
    provider: "anthropic",
    baseURL: "https://api.anthropic.com/v1",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
};

function resolveProvider() {
  let name = process.env.FEATURE_DOC_PROVIDER || fileConfig.provider || null;
  if (!name) {
    if (process.env.DEEPSEEK_API_KEY) name = "deepseek";
    else if (process.env.ANTHROPIC_API_KEY) name = "anthropic";
    else if (process.env.OPENAI_API_KEY) name = "openai";
    else if (process.env.FEATURE_DOC_BASE_URL && process.env.FEATURE_DOC_API_KEY)
      name = "openai-compatible";
    else
      fail(
        "feature-doc: no provider configured.\n" +
          "Set FEATURE_DOC_PROVIDER + FEATURE_DOC_MODEL (and FEATURE_DOC_API_KEY / FEATURE_DOC_BASE_URL),\n" +
          "or a conventional key var such as DEEPSEEK_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY,\n" +
          "or a feature-doc.json with provider/model/baseURL/apiKeyEnv. See README.md.",
      );
  }

  const preset = PRESETS[name] || {};
  const provider = preset.provider || name;
  if (!["openai-compatible", "anthropic"].includes(provider))
    fail(`feature-doc: unknown provider "${provider}" (supported: openai-compatible, anthropic)`);

  const baseURL = process.env.FEATURE_DOC_BASE_URL || fileConfig.baseURL || preset.baseURL || null;
  if (!baseURL)
    fail(`feature-doc: provider "${provider}" needs a baseURL (feature-doc.json or FEATURE_DOC_BASE_URL).`);

  const model = process.env.FEATURE_DOC_MODEL || fileConfig.model || preset.model || null;
  if (!model)
    fail(
      `feature-doc: no model configured for provider "${provider}". ` +
        `Set "model" in feature-doc.json or FEATURE_DOC_MODEL.`,
    );

  const apiKeyEnv = fileConfig.apiKeyEnv || preset.apiKeyEnv || null;
  const apiKey =
    process.env.FEATURE_DOC_API_KEY || (apiKeyEnv ? process.env[apiKeyEnv] : null) || null;
  if (!apiKey)
    fail(
      `feature-doc: missing API key. Set FEATURE_DOC_API_KEY` +
        (apiKeyEnv ? ` or ${apiKeyEnv}` : "") +
        ".",
    );

  const jsonMode = process.env.FEATURE_DOC_JSON_MODE
    ? process.env.FEATURE_DOC_JSON_MODE !== "false" && process.env.FEATURE_DOC_JSON_MODE !== "0"
    : fileConfig.jsonMode !== false;

  return { provider, baseURL, model, apiKey, jsonMode };
}

const { provider, baseURL, model, apiKey, jsonMode } = resolveProvider();

// ---------------------------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------------------------
const readmePath = cfg.readme ? path.join(ROOT, cfg.readme) : null;
const readme = readmePath && existsSync(readmePath) ? readFileSync(readmePath, "utf8").slice(0, 8000) : "";
const previous = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";

const system = `You maintain the product specification for an application. It has two readers:
a human who wants to understand what the product does and why, and an AI coding agent checking
whether a change would regress a user-visible guarantee.

Write a specification, not a changelog and not an inventory.

Strict rules:
- Describe ONLY user-facing behaviour: capabilities the app gives its user (or whoever consumes its output files), guarantees that must remain true, and deliberate limits.
- NO tech stack, libraries, frameworks, build tooling, deployment, hosting, CI, tests, linting, docs or roadmap content, file layout, module-by-module descriptions, or architecture talk. README content may inform purpose and audience only.
- Every feature must be something the app DOES or lets someone DO. "Exports to Ableton Live 12 Drum Rack (.adg)" is a feature. "Uses TanStack Start" is not. "src/lib/kit/types.ts defines Pad" is not. "Up to 4 velocity layers per pad" is.
- Include supported formats, limits (counts, ranges), and notable behaviours that clearly exist in the code even if not documented.
- Be exhaustive about capabilities: every distinct capability and limit in the source must appear. Do not merge unrelated capabilities into one entry.
- Group capabilities into sections that follow the user's journey through the product (e.g. Import, Choose a target, Review, Prepare, Export). Use plain-language headings. Give each section a one-sentence intro.
- Each capability has:
  - name: a short stable noun/verb phrase (title case, sentence case is fine — keep consistent)
  - intent: one clause saying why it exists or the user problem it solves
  - behaviour: 1-2 sentences of exactly what it does, including numbers, ranges and conditions
  - constraints: 0-3 statements of user-visible rules the code enforces, phrased MUST / MUST NOT / NEVER (e.g. "NEVER overwrites a printed clue")
  - where: a citation of where it lives in the code, e.g. "lib/audio/dsp.ts (\`trimSilence\`)" — file paths, optionally function names
- Invariants: 3-10 guarantees that a regression would break. Phrase each as a MUST / MUST NOT / NEVER rule about user-visible behaviour. These are the most important part of the document: be precise and specific, not generic. Include a where citation for each.
- Non-goals: deliberate things the app does not do and that the code explicitly rejects or omits, each with the reason the code implies.
- title: the product name only, exactly as branded (e.g. the README H1 / package name), with no tagline.
- Overview: 2-3 sentences saying what the product is, who it is for, and the core loop. No implementation detail.
- Plain, specific prose. No marketing language.
- If a PREVIOUS SPEC is supplied, preserve its section names, feature names, order and wording wherever still accurate; change only what the source requires. Do not renumber or reorder without a reason.

Return ONLY valid JSON matching this schema (no markdown, no prose outside JSON):
{
  "title": string,
  "overview": string,
  "invariants": [{ "rule": string, "where": string }],
  "nonGoals": [{ "item": string, "reason": string }],
  "sections": [{
    "title": string,
    "intro": string,
    "features": [{
      "name": string,
      "intent": string,
      "behaviour": string,
      "constraints": [string],
      "where": string
    }]
  }]
}`;

const query = `Here is the source of the app. Write its product specification.

===== README (purpose and audience evidence only — do not copy setup/build/stack/deploy content) =====
${readme}

===== PREVIOUS SPEC (preserve names, order and wording where still accurate; change only what the source requires) =====
${previous || "(no previous spec)"}

===== SOURCE =====
${corpus}

===== TEST NAMES (evidence only; do not mention tests) =====
${testNames.join("\n")}`;

// ---------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------
async function callOpenAICompatible(useJsonMode) {
  const body = {
    model,
    temperature: cfg.temperature,
    messages: [
      { role: "system", content: system },
      { role: "user", content: query },
    ],
  };
  if (useJsonMode) body.response_format = { type: "json_object" };
  const res = await fetch(`${baseURL.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  let j;
  try {
    j = await res.json();
  } catch {
    j = {};
  }
  if (!res.ok) {
    const err = new Error(j?.error?.message || JSON.stringify(j).slice(0, 500));
    err.jsonModeRejected = useJsonMode && /response_format|json_object|json mode/i.test(err.message);
    err.body = j;
    throw err;
  }
  return {
    text: j.choices?.[0]?.message?.content ?? "",
    usage: j.usage,
  };
}

async function callAnthropic() {
  const res = await fetch(`${baseURL.replace(/\/+$/, "")}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: cfg.maxTokens,
      temperature: cfg.temperature,
      system,
      messages: [{ role: "user", content: query }],
    }),
  });
  let j;
  try {
    j = await res.json();
  } catch {
    j = {};
  }
  if (!res.ok) {
    const err = new Error(j?.error?.message || JSON.stringify(j).slice(0, 500));
    err.body = j;
    throw err;
  }
  const text = (j.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  return {
    text,
    usage: j.usage
      ? { prompt_tokens: j.usage.input_tokens, completion_tokens: j.usage.output_tokens }
      : undefined,
  };
}

async function callModel() {
  if (provider === "anthropic") return callAnthropic();
  try {
    return await callOpenAICompatible(jsonMode);
  } catch (e) {
    if (e.jsonModeRejected) return callOpenAICompatible(false);
    fail(`feature-doc: model request failed: ${e.message}`);
  }
}

const result = await callModel();
if (!result.text || !result.text.trim()) fail("feature-doc: model returned an empty response");

// ---------------------------------------------------------------------------------------------
// Parse + validate
// ---------------------------------------------------------------------------------------------
function parseJson(text) {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("no JSON object in response");
  return JSON.parse(body.slice(start, end + 1));
}

let spec;
try {
  spec = parseJson(result.text);
} catch (e) {
  console.error(`feature-doc: could not parse model response as JSON: ${e.message}`);
  console.error(result.text.slice(0, 800));
  process.exit(1);
}

if (typeof spec.title !== "string" || !spec.title.trim()) fail("feature-doc: spec is missing a title");
if (typeof spec.overview !== "string" || !spec.overview.trim())
  fail("feature-doc: spec is missing an overview");
if (!Array.isArray(spec.invariants) || spec.invariants.length < 3)
  fail("feature-doc: spec has fewer than 3 invariants");
if (!Array.isArray(spec.sections) || spec.sections.length === 0)
  fail("feature-doc: spec has no capability sections");
for (const s of spec.sections) {
  if (!s.title || !Array.isArray(s.features) || s.features.length === 0)
    fail(`feature-doc: section "${s?.title ?? "?"}" has no features`);
  for (const f of s.features) {
    if (!f.name || !f.intent || !f.behaviour || !f.where)
      fail(`feature-doc: feature "${f?.name ?? "?"}" is missing required fields`);
  }
}

const featureCount = spec.sections.reduce((n, s) => n + s.features.length, 0);

// Count features in the previous doc: old format uses "- **Name** —" bullets, the spec
// format uses "### Name" headings (its "- **…**" bullets are invariants and non-goals).
const prevFeatureCount = (prev) => {
  const headings = (prev.match(/^### /gm) || []).length;
  if (headings > 0) return headings;
  return (prev.match(/^- \*\*[^*]+\*\*/gm) || []).length;
};
const oldCount = previous ? prevFeatureCount(previous) : 0;
if (
  oldCount &&
  featureCount < Math.floor(oldCount * 0.85) &&
  !ALLOW_SHRINK
) {
  fail(
    `feature-doc: refusing to write — new spec has ${featureCount} features vs ${oldCount} in the ` +
      `previous doc (>=15% drop). Re-run with --allow-shrink if the reduction is intentional.`,
  );
}

// ---------------------------------------------------------------------------------------------
// Deterministic Markdown render
// ---------------------------------------------------------------------------------------------
const esc = (s) => String(s).trim().replace(/\s+/g, " ");
const bullets = (arr) => (Array.isArray(arr) ? arr.map(esc).filter(Boolean) : []);
const anchor = (s) =>
  esc(s)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");

const out = [];
out.push(
  `<!-- Generated from the source by \`${cfg.scriptName}\` (\`docs:build\`). Do not edit by hand — change the code. -->`,
);
out.push(`<!-- feature-doc source-hash: ${sourceHash} -->`);
out.push("");
out.push(`# ${esc(spec.title)} — Product Spec`);
out.push("");
out.push(esc(spec.overview));
out.push("");
out.push("## Contents");
out.push("");
out.push("- [Invariants](#invariants)");
if (Array.isArray(spec.nonGoals) && spec.nonGoals.length) out.push("- [Not supported](#not-supported)");
for (const s of spec.sections) out.push(`- [${esc(s.title)}](#${anchor(s.title)})`);
out.push("");
out.push("## Invariants");
out.push("");
out.push(
  "User-visible guarantees. A change that breaks one of these is a regression, not an iteration.",
);
out.push("");
for (const inv of spec.invariants) out.push(`- **${esc(inv.rule)}** — ${esc(inv.where)}`);
out.push("");
if (Array.isArray(spec.nonGoals) && spec.nonGoals.length) {
  out.push("## Not supported");
  out.push("");
  for (const ng of spec.nonGoals) out.push(`- **${esc(ng.item)}** — ${esc(ng.reason)}`);
  out.push("");
}
for (const s of spec.sections) {
  out.push(`## ${esc(s.title)}`);
  out.push("");
  if (s.intro) {
    out.push(esc(s.intro));
    out.push("");
  }
  for (const f of s.features) {
    out.push(`### ${esc(f.name)}`);
    out.push("");
    out.push(`**Intent** — ${esc(f.intent)}`);
    out.push("");
    out.push(`**Behaviour** — ${esc(f.behaviour)}`);
    const constraints = bullets(f.constraints);
    if (constraints.length) {
      out.push("");
      out.push(`**Constraints** — ${constraints.join(" ")}`);
    }
    out.push("");
    out.push(`**Where** — ${esc(f.where)}`);
    out.push("");
  }
}

const doc = out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";

mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, doc);
console.error(
  `feature-doc: wrote ${cfg.out} (${provider}/${model}) — ` +
    `${result.usage?.prompt_tokens ?? "?"} in / ${result.usage?.completion_tokens ?? "?"} out tokens, ` +
    `${spec.sections.length} sections, ${featureCount} features, ${spec.invariants.length} invariants, ` +
    `hash ${sourceHash}`,
);
