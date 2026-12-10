# AGENTS.md

Single source of truth for AI agents working on `@backblaze-labs/b2-sdk`.
`CLAUDE.md` and `GEMINI.md` point here — **edit this file, not those**.

This is a map, not a manual. Follow the pointers to the real source of truth.

## Repository map

| Where | What |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Subpath exports, source layout, layering, and the key design decisions. **Read before touching `src/`.** |
| [`docs/`](docs/README.md) | **System of record.** [core beliefs](docs/design-docs/core-beliefs.md), [design-docs/ADRs](docs/design-docs/index.md), [quality score](docs/QUALITY_SCORE.md), [exec-plans + tech-debt](docs/exec-plans/tech-debt-tracker.md), [references](docs/references/). |
| [`docs/writing-style.md`](docs/writing-style.md) | Writing guidance for documentation and TSDoc. |
| [`.claude/skills/use-b2-sdk/`](.claude/skills/use-b2-sdk/SKILL.md) | SDK usage patterns for application code. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Dev workflow, PR checklist, release steps. |
| [`REVIEW.md`](REVIEW.md) | Review contract: what failure looks like here, recurring lessons, the AI reviewer rules, the checklist. Layers, risk tiers and metrics: [`docs/review-process.md`](docs/review-process.md). |
| [`intent/`](intent/TEMPLATE.md) | AI-native SDLC artifact chain per change (`intent.md` -> `spec.md` -> `plan.md`). |
| [`.claude/skills/`](.claude/skills/ai-native-sdlc/SKILL.md) | The AI-native SDLC plays; start with `ai-native-sdlc`. |
| [`.changes/`](.changes/) / [`CHANGELOG.md`](CHANGELOG.md) / [`MIGRATION.md`](MIGRATION.md) | Changie fragments and generated history / upgrade guide. |
| `api-docs/` | Generated TypeDoc reference (`pnpm docs`; not versioned). |
| [`README.md`](README.md) | User-facing docs — governed by the docs policy below. |

## AI-native SDLC

Larger changes follow the AI-native SDLC artifact chain: `intent/<slug>/intent.md`
(problem, in the originator's words) -> `spec.md` (numbered requirements) ->
`plan.md` (files, order, proof), with a human approving each hand-off. The plays
live in [`.claude/skills/`](.claude/skills/); start with `ai-native-sdlc`, which
routes to the next `sdlc-*` skill from what exists. This repo already uses the
harness layout, so specs and plans for larger work may also live under
[`docs/exec-plans/`](docs/exec-plans/) with decisions as ADRs; use
`sdlc-harness-translate` to map between the two. Small, low-blast-radius changes
can go straight to a planned PR. Reviewers follow [`REVIEW.md`](REVIEW.md).

## Overview

Official Backblaze B2 Cloud Storage SDK for TypeScript/JavaScript. Isomorphic
(Node 22.3+, browsers, Bun, Deno, Cloudflare Workers, Vercel Edge). Zero runtime
dependencies in core. Built with Vite library mode + Vitest.

## Commands

```bash
pnpm build           # Vite library mode: ESM + CJS + DTS for all 12 export entries
pnpm test            # Vitest: src/**/*.test.ts against the in-memory B2Simulator, migrated files against the standalone b2-simulator (Node)
pnpm test:watch      # Vitest in watch mode
pnpm test:coverage   # Vitest v8 coverage (gates: 97% statements, 98% lines, 97% functions, 92% branches for the SDK; the embedded src/simulator/ has a separate gate set lower than the SDK's for statements, lines and branches)
pnpm test:browser    # Vitest browser mode: real Chromium/Firefox/WebKit via Playwright
pnpm lint            # Biome lint + format check (gate is --error-on-warnings)
pnpm lint:fix        # Biome auto-fix
pnpm lint:docs       # ESLint JSDoc/TSDoc strict checks
pnpm lint:spelling   # CSpell over comments + docs
pnpm typecheck       # tsc --noEmit (strict + exactOptionalPropertyTypes)
pnpm run audit:deps  # Dependency advisory audit (moderate+), expiring GHSA allowlist
pnpm docs            # Generate TypeDoc API docs under ./api-docs
pnpm clean           # rm -rf dist api-docs
pnpm verify          # Full local gate (lint, typecheck, tests, build, exports) — mirrors CI
pnpm run changelog:new  # Add a changie fragment for a user-visible change (see CONTRIBUTING.md)
pnpm run verify:docs-consistency # Check documentation links and front matter
pnpm run review:metrics # Review-health report for recently merged PRs (docs/review-process.md)
```

Before opening a PR: `pnpm verify`, then review the diff in a fresh context
(`/code-review`, `/security-review`, or the `reviewer` subagent) and fill in the PR
template's Testing, Risk and How to revert sections.

Run `pnpm verify` before claiming a change is done. CI runs the same gate on
Linux + Windows + macOS (Node 22.22.2 and 24) plus `bun test src/` and the
per-engine browser matrix.

## External tools

- **[b2-mcp](https://github.com/backblaze-labs/b2-mcp)** — a Model Context Protocol server for B2.

## Conventions that bite (full list in [ARCHITECTURE.md](ARCHITECTURE.md))

- **`exactOptionalPropertyTypes` is ON** — never pass `{ x: undefined }` for `x?: T`; use `...(v !== undefined ? { x: v } : {})`.
- **`verbatimModuleSyntax` is ON** — `import type` for types, value imports for runtime (incl. `instanceof`).
- **Internal imports use `.ts` extensions, never `.js`** — the Deno typecheck job fails immediately otherwise.
- **No top-level await** (CJS) — `streams/hash.ts` lazily inits the crypto backend; `IncrementalSha1.update()` is async.
- **`noUncheckedIndexedAccess` is ON** — index access is `T | undefined`; handle it.
- **`expect(promise).rejects`, never `expect(asyncFn).rejects`** — Bun's matcher needs an already-running promise. Wrap `for await` assertions in an invoked IIFE. The `bun test src/` CI job catches regressions.

## Testing

See the [testing guide](docs/testing.md) for test levels and evidence.

Most tests use the in-memory `B2Simulator` (no network):

```ts
const sim = new B2Simulator()
const client = new B2Client({ applicationKeyId: 'test-key-id', applicationKey: 'test-key', transport: sim.transport() })
await client.authorize()
```

Files are migrating to the standalone b2-simulator server: they use
`makeRemoteClient` / `resetRemoteSimulator` from `src/test-utils/remote-simulator.ts`
(run `pnpm run simulator:fetch` once). How it works and the migration recipe:
[CONTRIBUTING.md](CONTRIBUTING.md#tests-against-the-standalone-simulator).

| Pattern | Runs in |
|---|---|
| `**/*.test.ts` | Node (`pnpm test`) **and** browser (`pnpm test:browser`) — must be isomorphic |
| `**/*.node.test.ts` | Node only — use when touching `node:fs`/`node:os`/`node:util`/OS keychain |

Browser: `pnpm exec playwright install chromium firefox webkit` once; scope with
`VITEST_BROWSER_INSTANCE=chromium|firefox|webkit`. Real-B2 integration tests are
gated on `B2_APPLICATION_KEY_ID` + `B2_APPLICATION_KEY` (Partner/Backup on
`B2_MASTER_KEY_ID` + `B2_MASTER_KEY`) and skip cleanly without them.

### Live integration credentials

`pnpm test:integration` uses distinct live credential profiles. The application
key must be a non-master key; B2 rejects the account master key on the S3
endpoint. Partner and Computer Backup require the account master key; their
endpoints reject non-master application keys.

| Area | Env vars | Requirements |
|---|---|---|
| Native storage and Object Lock | `B2_APPLICATION_KEY_ID` / `B2_APPLICATION_KEY` | Non-master key with bucket create/list/delete, file read/write/list/delete, and Object Lock retention/legal-hold/bypass caps for the Object Lock suite. |
| Application-key lifecycle | `B2_KEY_MANAGEMENT_APPLICATION_KEY_ID` / `B2_KEY_MANAGEMENT_APPLICATION_KEY` | Dedicated non-master key with `writeKeys`, `listKeys`, `deleteKeys`, and `readFiles`; optionally `B2_KEY_MANAGEMENT_BUCKET_ID` when it cannot create/list buckets. |
| Partner API and Computer Backup | `B2_MASTER_KEY_ID` / `B2_MASTER_KEY` | Account master key with Business Groups, sales-approved Partner access, and Computer Backup entitlement for those live suites. |
| Master-key required mode | `B2_INTEGRATION_REQUIRE_MASTER_CREDENTIALS=1` | Makes missing or half-configured `B2_MASTER_KEY_ID` / `B2_MASTER_KEY` fail the scoped master-key suite. `B2_INTEGRATION_REQUIRE_PARTNER_CREDENTIALS` is a legacy alias only. |
| Destructive Partner provisioning | `B2_INTEGRATION_ALLOW_DESTRUCTIVE_PARTNER=1` plus the `B2_INTEGRATION_PARTNER_*` target variables | Manual `workflow_dispatch` opt-in only, on one Node matrix leg; use disposable Partner group/member targets. |
| Destructive Computer Backup deletion | `B2_INTEGRATION_ALLOW_DESTRUCTIVE_BACKUP=1` plus the `B2_INTEGRATION_BACKUP_*` target variables | Manual `workflow_dispatch` opt-in only, on one Node matrix leg; use disposable backup records. |

## CI

Every pull-request-triggered workflow (`ci`, `examples`, `security`,
`simulator-integration`, `quality-run-demo`, `review-risk`, `review-submitted`, `ai-review`) is guarded with
`if: ${{ github.event.pull_request.user.login != 'dependabot[bot]' }}` so
Dependabot PRs skip all CI (dependency bumps are consolidated manually). **When
you add a job to a PR-triggered workflow, add the same guard** (AND it into any
existing `if`). Docs-only PRs skip the heavy matrix via `.github/actions/detect-changes`
but still run `pnpm run verify:docs-consistency` — the guard that reconciles doc
claims (counts, coverage numbers, min Node, ADR catalog, links, script refs)
against ground truth. Change a cited number in source? Update the prose in the
same PR, or this fails.

## Formatting

Biome: 2-space indent, single quotes, trailing commas, 100-char width. Run
`pnpm lint:fix` before submitting. Prefer `as unknown as T` over `as any` in tests.

## User-facing docs policy

`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `examples/**/README.md`, and
anything shipped to npm or the repo landing page are **for users**, not marketing
or internal scorecards:

- **No competitor comparisons** ("X of N packages ship without Y", naming rival packages).
- **No internal scorecards** in user docs — coverage %, test counts, runtime matrices, lint-gate semantics belong in `CONTRIBUTING.md` / `CHANGELOG.md` / CI files / this file.
- **Describe what the SDK does, how to use it, and what to watch out for**, in that order.

## Git & commit policy

- A security or bug-fix patch ships first and alone, never with a breaking change; this also applies to 0.x patches. See [RELEASE.md](RELEASE.md).
- **Do not** run `git add/commit/push/rebase` or `gh pr create` unless the user
  explicitly asks for that action in the current turn. Edit files freely; suggest
  commands otherwise.
- Commit messages: **single line, subject only**, under 72 chars, Conventional-Commits
  prefix (`feat:`/`fix:`/`docs:`/`test:`/`refactor:`/`chore:`/`ci:`/…).
- **Never add AI attribution** — no `Co-Authored-By: Claude/…` trailer, and don't
  name any AI tool in the subject or body.
