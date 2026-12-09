# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.2.x | Yes |
| 0.1.x and older internal builds (`@local/dsh-context-manager`) | No |

Only the latest published 0.2 release receives security fixes. Fixes ship as a
new patch release; published versions are never reused.

## Reporting a vulnerability

Report suspected vulnerabilities privately. Do not open a public issue for a
security report.

**Contact:** `yanwang.branden@gmail.com` — security contact for this project. Include
the package version, the DSH runtime version, reproduction steps, and the impact you
observed.

Expect an acknowledgement within 5 business days and a status update within 10
business days. Please allow time for a coordinated fix before public disclosure.

## Data handling

Endless Memory reads the current session's model-visible history and its note
directory, then sends truncated session content to the **configured model
provider** for three kinds of auxiliary call:

- note curation (curator),
- claim and advice extraction (adviser),
- pruning plan selection (pruner).

The plugin runs no server of its own and sends no telemetry, analytics, or crash
data anywhere. Network access is limited to the DSH model provider configuration
already present in the profile. **The adviser is enabled by default**
(`adviserEverySteps: 8`); the curator and pruner run at their configured
thresholds. `adviserEverySteps: 0` stops adviser calls and `enabled: false`
disables the plugin for every session.

Data written to disk, with content that should be treated as sensitive as the
session itself:

- `<workspace>/.sciagent/memory/<session-id>/` — notes and `claims.md`;
- `<workspace>/.sciagent/context-manager/<session-id>.disabled` — per-session
  off-switch marker;
- `<workspace>/.sciagent/context-manager/archives/<session-id>/<pass>/` — pruned
  original messages, kept so pruned spans stay recoverable;
- `$DSH_HOME/context-manager/<session-id>/` — `state.json` (counters, checkpoint
  sequence, and pending advice) and `claims.md` (adviser claims).

Nothing is deleted automatically. Users who need to purge session memory data
should delete the paths above for that session.

Mitigations available to users: `/contextmanager off` (or the `off` HTTP action)
suspends automatic maintenance and pruning for one session; `enabled: false` in
the plugin row config disables the plugin for every session; `provider` / `model`
in the plugin row config can route auxiliary calls to a provider the user
controls.

The plugin stores no credentials and does not log raw conversation text on its
own path. Diagnostic lines carry counts, session ids, archive pass ids, and error
messages.

## Scope

The bundle patch layer is trusted application composition. Installing
`endless-memory` grants it the host plugin privileges of the DSH profile it is
installed into. Reports about DSH itself, its sandbox, or the model provider
belong to those projects.
