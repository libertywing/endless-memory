# Context Manager

Session-scoped long-horizon memory and reversible context pruning for
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).

`endless-memory` is a DSH plugin bundle. It keeps an editable Markdown note set for
the current session, maintains those notes in the background, and prunes long
history into summarized spans whose originals stay recoverable from disk. It
replaces the internal `@local/dsh-context-manager` package without changing where
state lives on disk.

| | |
|---|---|
| npm package | `endless-memory` |
| version | 0.2.1 |
| license | MIT |
| DSH engine | `>=0.2.1-rc.5 <0.3` (prereleases included) |
| Node.js | `>=24.9.0` |
| runtime dependencies | none (Node built-ins and relative imports only) |
| plugin row id | `endless-memory` |

## What it does

1. **Markdown notes per session.** Facts, decisions, and falsifiable claims live in
   `<workspace>/.sciagent/memory/<session-id>/` as editable Markdown files. They are
   the authority: the model can create, revise, and supersede them through the
   background curator. A new session starts with an empty note directory; notes
   never migrate between sessions.
2. **A background ContextManager.** At window fractions, the curator and the
   adviser read the current model-visible surface plus the note directory and
   maintain notes without gating the main agent. The adviser records one claim per
   pass in `claims.md` and can stage one short piece of advice, delivered at the
   next safe boundary.
3. **Reversible pruning.** At the pruning threshold the pruner selects contiguous
   history spans; the host archives every replaced original under
   `.sciagent/context-manager/archives/` and replaces each span with one summary
   plus `memory://pruning/...` recovery pointers. `/compact` runs the same path on
   demand.

Publication is split into **prepare** (model call, archive writes, catalog render)
and **commit** (the synchronous appends). A plan is committed only at
`agent/pre-step`, and only when no tool call is still waiting for its result: a
user message appended between a call and its result makes the Messages API reject
the session with `tool calls need immediate results`. HTTP requests only prepare a
pruning pass; they never publish one.

## Reported effect

A December 2026 technical report evaluated the context-manager design against the same
**DeepSeek-V4.1-Flash** baseline with native DSH compaction. Across BrokenArxiv0926, ArxivMath 0926,
and TCSExam construction it reports a **14.2% mean relative gain**, including ArxivMath accuracy
45.28% → 54.0% and TCSExam mean reward 0.8013 → 0.8991, at an estimated **+6.0% cost per task**.

The evaluation used the internal 0.1-line bundle; this public 0.2.x package is not guaranteed to
reproduce those numbers. The full excerpt, caveats, and the evaluation setup are in
[the report](https://github.com/libertywing/endless-plugins/blob/main/reports/context-manager-and-skill-router.md).

## Requirements

- DSH `0.2.1-rc.5` or later within the `0.2` line. The declared `engines.dsh` range
  is checked by DSH's plugin manager with prerelease versions included, so it
  accepts `0.2.1-rc.5`, `0.2.1`, `0.2.2-rc.1`, `0.2.2-rc.5`, `0.2.2`, and later `0.2.x`
  releases, and rejects `0.1.x` and `0.3.x`.
- Node.js `>=24.9.0` (the DSH runtime requirement).
- A configured auxiliary model route. Background passes use the session's default
  model unless `provider` / `model` are set in the plugin config.
- The plugin manages **root sessions** only. Subagent and delegated sessions are
  left untouched.

## Install

The package is a DSH bundle: DSH resolves it from the profile's `node_modules`
after the profile package manager installs it, and applies its
`cordis.patch.yml` as one composition layer.

### Install from the Endless market index (one click)

1. Enable the optional **Plugin market** bundle
   (`@deepseek-ai/dsh-experimental-plugin-market-bundle`) in the Plugins page if
   it is not already on.
2. In **Plugins → Discover**, add the index URL
   `https://libertywing.github.io/endless-plugins/market-index.json`.
3. Search **Endless Memory** and choose **Install**. Installing a market bundle
   also selects it in `dsh.profile.bundles`.

### Install from npm (direct)

In the DSH Web/Desktop app:

1. Open the **Plugins** page and choose **Add plugin**.
2. Enter the npm package name `endless-memory` and confirm the install.
3. Installation selects the bundle. If the page says the bundle is not running
   yet, restart DSH (profiles without live reload apply the new layer on the
   next start).

From a terminal, using the DSH CLI:

```sh
# 1. Install the package into a profile (forwarded to the profile's pnpm).
dsh plugin --profile web add endless-memory

# 2. The install also selects the bundle: on DSH 0.2.2 the plugin manager
#    reconciles dsh.profile.bundles in $DSH_HOME/profiles/web/package.json.
#    Verify the row is composed, and enable it on the Plugins page if your DSH
#    version leaves the new bundle unselected:
dsh --profile web --dump-config | Select-String endless-memory
```

### Install a local tarball

```sh
npm pack                       # in a checkout of this repository
dsh plugin --profile endless-test add ./endless-memory-0.2.1.tgz
```

Then add `"endless-memory"` to that profile's `dsh.profile.bundles` (or enable it
on the Plugins page). Use a scratch profile for testing; do not change a profile
that is in active use until you have verified the bundle loads.

### Verify the installation

```sh
# The composed profile must contain the row id "endless-memory".
dsh --profile web --dump-config

# Then, in a session:
/contextmanager status
```

`/contextmanager status` reports the on/off switch, note count, surface item and
token counts, a pending plan, and the last curator/prune time.

## Usage

| Command | Meaning |
|---|---|
| `/contextmanager status` | On/off, notes, tokens, pending plan, last pass |
| `/contextmanager on` \| `off` | Per-session automatic maintenance switch (writes a marker file) |
| `/contextmanager prune` | Same as `/compact` |
| `/contextmanager cancel` | Discard a prepared pass; history is unchanged |
| `/contextmanager curate` | Run one note-maintenance pass now |
| `/compact` | Prune older history into archived summaries; publishes before the next model request |

`/compact` is mounted inside each root agent's own scope so it takes precedence
over the preset's native compaction command. `model`, `effort`, and `replay`
subcommands are not available: the auxiliary route is plugin configuration, and
telemetry replay is not implemented.

## Configuration

Configuration lives under the `endless-memory` row in a profile patch. A patch
replaces the row's whole `config`, so restate every setting you want to keep.
Unknown keys fail the plugin load.

Example profile patch (`$DSH_HOME/profiles/web/cordis.patch.yml`):

```yaml
- id: endless-memory
  config:
    enabled: true
    provider: deepseek-official
    model: deepseek-v4-flash
    pruneLivingRatio: 0.7
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch for automatic maintenance and pruning. |
| `maintenanceRatio` | `0.125` | New-token fraction of the window for a curator pass. |
| `pruneNewRatio` | `0.25` | New-token fraction of the window for pruning. |
| `pruneLivingRatio` | `0.70` | Total-token fraction of the window for pruning. |
| `holdRatio` | `0.78` | At `agent/pre-step`, hold the request and prune when the surface is already at this fraction. |
| `tailRatio` | `0.25` | Newest surface fraction never cut. |
| `contextWindowFallback` | `262144` | Window used when the token meter has no projection. |
| `provider` | session default | Auxiliary model provider; must be set together with `model`. |
| `model` | session default | Auxiliary model id; must be set together with `provider`. |
| `reasoningEffort` | provider default | Explicit reasoning effort; otherwise `off` when the provider offers it. |
| `curatorMaxOutputTokens` | `8000` | Curator output cap. |
| `prunerMaxOutputTokens` | `8000` | Pruner output cap. |
| `requestTimeoutMs` | `300000` | Deadline for one auxiliary model call. |
| `maxTranscriptBytes` | `120000` | Curator input snapshot bound. |
| `maxPruneInputBytes` | `400000` | Pruner input snapshot bound. |
| `maxNoteBytes` | `1048576` | Maximum size of one note file. |
| `maxNoteAbstractBytes` | `350` | Maximum size of one note abstract. |
| `maxCatalogBytes` | `22000` | Resident note catalog bound. |
| `maxNotesForCurator` | `60` | Notes included in one curator prompt. |
| `idleDelayMs` | `15000` | Debounce after `turn/end`. |
| `stepCadenceMs` | `60000` | Mid-run cadence check interval; `0` disables. |
| `adviserEverySteps` | `8` | Run one adviser pass every N steps; `0` disables. |
| `adviserMaxOutputTokens` | `1200` | Adviser output cap. |
| `adviserTranscriptBytes` | `24000` | Adviser input transcript cap. |
| `adviserMaxItems` | `30` | Most recent surface items shown to the adviser. |
| `retryDelayMs` | `300000` | Backoff after a failed background pass. |
| `verbose` | `false` | Log no-op passes. |

Thresholds are fractions of the model's usable context window. The defaults are
deliberately below native compaction (`thresholdRatio = 0.8` in
`compaction-basic`) so pruning takes the threshold first. `holdRatio = 0.78` is
the hard guard: at `agent/pre-step` the next model request is held while a plan is
prepared or published, and released once the surface shrinks. Any `compaction/*`
session event makes the plugin log a warning, because it means pruning did not
take the threshold first.

## Storage

| Path | Contents |
|---|---|
| `<workspace>/.sciagent/memory/<session-id>/<note-id>.md` | Notes (the editable authority) |
| `<workspace>/.sciagent/context-manager/<session-id>.disabled` | Per-session off switch |
| `<workspace>/.sciagent/context-manager/archives/<session-id>/<pass>/` | Pruned originals: `manifest.json` and `<sha256>.txt` |
| `$DSH_HOME/context-manager/<session-id>/state.json` | Counters, checkpoint sequence, pending advice, hold counters |
| `$DSH_HOME/context-manager/<session-id>/claims.md` | Claims recorded by the adviser (append-only) |

`$DSH_HOME` defaults to `~/.dsh`. A note file uses this header:

```markdown
Finding
kind: memory | claim
status: proposed | verified | invalidated | superseded
abstract: one line under 350 UTF-8 bytes

body
```

## Privacy and data handling

Endless Memory works on the session's model-visible history. Read this before
enabling it on sensitive work.

- **Model calls.** The curator, adviser, and pruner send truncated session content
  (recent messages, tool output, and note contents) to the **configured model
  provider**. Three kinds of background call exist: note curation, adviser claims,
  and pruning plans. **The adviser is on by default** (`adviserEverySteps: 8`);
  the curator and pruner run at their configured thresholds. Set
  `adviserEverySteps: 0` to stop adviser calls, or `enabled: false` to stop all
  background calls. The plugin runs no server of its own, and sends no telemetry,
  analytics, or crash data anywhere. Setting `provider` / `model` routes these
  calls to a provider of your choice.
- **On-disk content.** Notes, claims, archives, and the state file contain
  conversation content. Archives hold the original messages verbatim so a pruned
  span stays recoverable. Treat `.sciagent/` and `$DSH_HOME/context-manager/` as
  sensitive as the session itself.
- **Retention.** Nothing is deleted automatically. Archived passes and notes stay
  until you remove them. To purge one session's memory data, delete
  `.sciagent/memory/<session-id>/`, `.sciagent/context-manager/archives/<session-id>/`,
  and `$DSH_HOME/context-manager/<session-id>/`.
- **Per-session off switch.** `/contextmanager off` (or the `off` HTTP action)
  stops automatic maintenance and pruning for that session; the marker file lives
  in the workspace. The plugin itself is disabled for every session by setting
  `enabled: false` in its row config.
- **Logs.** Diagnostic lines carry counts, session ids, archive pass ids, and error
  messages — the plugin does not log raw conversation text on its own path.
- **Secrets.** The plugin does not store credentials; model access uses the DSH
  provider configuration already present in the profile.

## Known limitations

- **Root sessions only.** Delegated and subagent sessions are never managed.
- **Note writer without a child agent.** The curator returns validated JSON note
  operations and the host writes the files. Per-child tool permissions and child
  replay are not part of this design.
- **Whole-message cuts.** Pruning replaces contiguous surface items summarized as
  whole messages; rewriting text inside a single message is not implemented. A
  cut never splits a tool call from its results: a span widens to cover the whole
  call/result group, and the cut is dropped when the group cannot be covered.
- **Reasoning items.** Typed reasoning items outside pruned spans stay untouched,
  unlike the reference implementation, which drops every typed reasoning item at a
  checkpoint.
- **Native compaction stays installed.** The standard preset still mounts
  `compaction-basic`, so automatic DSH compaction can run as a backstop. `/compact`
  is this plugin's pruning command, not the preset's manual compaction.
- **Advisory only.** Claims and advice are context, never workflow gates.
- **Recovery of old histories.** A history written by the 0.1 line can hold a
  checkpoint between a tool call and its result. The repair endpoint finds and
  folds that fragment in place (dry run by default); the raw events stay in the
  log, so the archive and the original call remain recoverable.
- **No auxiliary route, no background work.** Without a usable model route the
  plugin injects the note catalog but skips curator, adviser, and pruner passes.
- **Not ported yet.** An independent read-only adviser process (the adviser here
  runs inline in the step cadence), mandatory checking turns, protection
  snapshots, reply recovery, and telemetry replay.

## Troubleshooting and recovery

The plugin exposes a diagnostic HTTP surface on the DSH web server. Every response
is JSON; cross-origin requests are rejected.

| Method | Path | Meaning |
|---|---|---|
| GET | `/dsh-context/api/status` | Sessions, notes, tokens, checkpoint, pending plan |
| GET | `/dsh-context/api/probe?sessionId=` | Durable event types, open tool calls, boundary verdict |
| GET | `/dsh-context/api/commands?sessionId=` | Effective slash commands for one agent |
| POST | `/dsh-context/api/command` | Execute one slash command line (debug surface) |
| POST | `/dsh-context/api/curate` | Run one curator pass now |
| POST | `/dsh-context/api/prune` | Dry-run a plan; `{"publish":true}` prepares it |
| POST | `/dsh-context/api/prune-publish` | Prepare a plan; the next `agent/pre-step` publishes it |
| POST | `/dsh-context/api/prune-cancel` | Discard the prepared plan |
| POST | `/dsh-context/api/repair` | Dry-run a history repair; `{"apply":true}` commits |
| POST | `/dsh-context/api/off` \| `/on` | Per-session switch (marker file) |

Every POST route accepts `sessionId` in its JSON body; when the profile holds
exactly one live session, the routes can infer it.

If a session's requests start failing with `tool calls need immediate results`,
dry-run the repair first and read the preview, then apply it:

```sh
curl -X POST http://127.0.0.1:<port>/dsh-context/api/repair -d '{"sessionId":"<id>"}'
curl -X POST http://127.0.0.1:<port>/dsh-context/api/repair -d '{"sessionId":"<id>","apply":true}'
```

To inspect a stored session offline, rebuild its surface and list protocol
problems:

```sh
node scripts/check-surface.mjs <session.v4.jsonl.zstd>
```

## Uninstall and rollback

- **Disable.** Turn the bundle off on the Plugins page, or remove
  `"endless-memory"` from `dsh.profile.bundles` in the profile's `package.json`.
  Restart if the profile has no live reload.
- **Remove the package.**
  ```sh
  dsh plugin --profile web remove endless-memory
  ```
- **Remove data.** Uninstalling leaves notes, archives, and state in place. Delete
  `.sciagent/memory/`, `.sciagent/context-manager/`, and
  `$DSH_HOME/context-manager/` to reclaim the space and erase the content.
- **Rollback a release.** Install the previous version explicitly, for example
  `dsh plugin --profile web add endless-memory@0.2.0`, then restart. State and note
  formats are compatible across the 0.1 → 0.2 line (the on-disk paths and config
  keys did not change). Published versions are never unpublished; regressions are
  handled with `npm deprecate` plus a new patch release.
- **Verify the rollback.** `dsh --profile web --dump-config` must show the
  expected version's rows, and `/contextmanager status` must answer again.

## Migrating from `@local/dsh-context-manager`

`endless-memory@0.2.0` is the renamed public continuation of the internal
`@local/dsh-context-manager` bundle.

1. Disable or remove the old bundle row so the two plugins never run side by side.
   Two live instances would write notes and state for the same session twice.
2. Install `endless-memory` and select its bundle as described above.
3. Retarget profile overrides. The bundle row id changed from
   `dsh-context-manager` to `endless-memory`, so a profile patch that overrides the
   old row by id must use the new id and restate its complete `config`:

   ```yaml
   - id: endless-memory
     config:
       enabled: true
       provider: deepseek-official
       model: deepseek-v4-flash
   ```

4. Keep your configuration values. Config keys and their defaults are unchanged.
5. Keep your data. Note directories, archives, and the state root are unchanged
   (`<workspace>/.sciagent/...` and `$DSH_HOME/context-manager/`). Existing notes,
   archives, and checkpoint state stay readable, and the durable message source
   kind written into session logs is unchanged, so older injected frames remain
   recognizable.

The slash command names (`/contextmanager`, `/compact`) are also unchanged.

## Development

The package ships plain ESM JavaScript. There is no build step and no runtime
dependency; the package root declares `"type": "module"`.

```sh
node scripts/smoke.mjs                  # offline mechanism smoke test (fake session + stub model)
node scripts/verify-step-boundary.mjs   # publish-boundary invariant
node scripts/check-surface.mjs <session.v4.jsonl.zstd>   # stored-session protocol check
node scripts/inspect-render.mjs <session.v4.jsonl.zstd>  # render pipeline inspection
npm pack --dry-run --json               # inspect the published file list
```

The scripts are development-only and are not part of the published tarball. The
smoke test covers note parsing and operations, catalog bounds, archive
write/read, plan validation, tool-pair preservation, background curation, plan
preparation and publication, deferral while a tool call is unanswered, and the
checkpoint/token baseline. `verify-step-boundary.mjs` pins the publish invariant:
`atSafeBoundary` is false exactly while a tool call has no result, and
`publishPlan` appends nothing then.

## License

MIT. See [LICENSE](LICENSE).
