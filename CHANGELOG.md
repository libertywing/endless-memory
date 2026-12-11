# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-12-11

### Changed

- Display name is now **Context Manager** in the plugin metadata and market
  index. The npm package name `endless-memory`, bundle row id, slash commands,
  on-disk state paths, and the durable message source kind are unchanged.

## [0.2.0] - 2026-12-06

First public release. The package was renamed from the internal
`@local/dsh-context-manager`; behavior is the 0.2 line of the internal bundle.

### Added

- **Adviser channel and claims.** A step-cadence adviser pass records one claim
  per pass in `<notes>/claims.md` and can stage one short piece of advice.
  Advice is delivered at the next `agent/pre-step` as a user-role
  `context_manager_advice` frame with a stable fingerprint; a newer fingerprint
  supersedes the older one. Claims and advice are advisory context, never
  workflow gates. New config: `adviserEverySteps`, `adviserMaxOutputTokens`,
  `adviserTranscriptBytes`, `adviserMaxItems`.
- **Step cadence.** `stepCadenceMs` (default 60s) runs threshold checks mid-turn
  so long turns do not wait for `turn/end`; `idleDelayMs` still debounces the
  after-turn pass.
- **Pruning-first thresholds and the hold guard.** `pruneLivingRatio` defaults
  to `0.70`, below native compaction's `0.8`, so pruning takes the threshold
  first. New `holdRatio` (default `0.78`): at `agent/pre-step` the next model
  request is held while a plan is prepared or published, and released after the
  surface shrinks. `state.holdCount` and `state.lastHold` record each hold.
  Any `compaction/*` session event makes the plugin log a warning, because it
  means pruning did not win the threshold.
- **Idempotent publication.** A prepared pass is committed only at
  `agent/pre-step`, only while no tool call is unanswered, and only once: the
  plan is dropped after its single commit, and each cut is re-validated against
  the current surface before any append. All I/O happens before the synchronous
  append sequence, so a failed or deferred pass never leaves half a publication
  in the log.
- **Repair command.** `POST /dsh-context/api/repair` finds a history fragment that
  separates a tool call from its result and replaces the fragment with one user
  message that preserves the text. Dry run by default; `{"apply":true}` commits.
  Raw events stay in the log, so the archive and the original call remain
  recoverable.
- Configuration also exposes `maxNoteBytes` and `maxNoteAbstractBytes`, and the
  `prune-cancel` HTTP action.
- **Public packaging.** npm name `endless-memory`, MIT license, DSH engine range
  `>=0.2.1-rc.5 <0.3`, publishable metadata, and a files whitelist limited to
  runtime files plus this changelog and the license.

### Changed

- The bundle row id and the loader module specifier are `endless-memory`
  (previously `dsh-context-manager`). On-disk state paths, config keys, slash
  commands, and the durable message source kind stay `dsh-context-manager`
  unchanged, so existing notes, archives, state, and logged frames keep working.

## [0.1.0] - internal baseline (unpublished)

Internal baseline (`@local/dsh-context-manager`), never published on npm.

### Added

- Session-scoped Markdown notes under `<workspace>/.sciagent/memory/<session-id>/`
  as the editable authority for facts, decisions, and claims.
- Background ContextManager: a curator pass maintains notes from the current
  model-visible snapshot and the note directory.
- Reversible pruning: the pruner selects contiguous surface spans, replaces each
  with one summary plus `memory://pruning/...` pointers, and archives every
  original under `.sciagent/context-manager/archives/`.
- Bounded note catalog injection at the first step of a session or after a lost
  checkpoint, and a fresh checkpoint after each pruning pass.
- `/compact` (mounted inside each root agent's scope, taking precedence over the
  preset's native compaction command) and `/contextmanager`
  `status | on | off | prune | cancel | curate`.
- Per-session off switch and the diagnostic HTTP surface under
  `/dsh-context/api/`.
- Offline verification scripts (`scripts/smoke.mjs`,
  `scripts/verify-step-boundary.mjs`, `scripts/check-surface.mjs`,
  `scripts/inspect-render.mjs`).

### Known issue

- A publish triggered from an HTTP handler could append a checkpoint between a
  tool call and its result, producing a history that the Messages protocol
  rejects with `tool calls need immediate results`. The 0.2.0 prepare/commit
  split plus the repair command address this.
