/**
 * Deployment policy for the context-manager plugin.
 *
 * Thresholds follow codex-lh's window-relative cadence: maintenance every 1/8
 * of the usable model window, pruning at 1/4 new tokens or 3/4 living tokens.
 */

import os from 'node:os'
import path from 'node:path'

/** Loader entry name and the durable source kind used by injected context. */
export const NAME = 'dsh-context-manager'

const DEFAULTS = {
  enabled: true,
  maintenanceRatio: 1 / 8,
  pruneNewRatio: 1 / 4,
  pruneLivingRatio: 0.70,
  holdRatio: 0.78,
  tailRatio: 1 / 4,
  contextWindowFallback: 262_144,
  provider: undefined,
  model: undefined,
  reasoningEffort: undefined,
  curatorMaxOutputTokens: 8_000,
  prunerMaxOutputTokens: 8_000,
  requestTimeoutMs: 300_000,
  maxTranscriptBytes: 120_000,
  maxPruneInputBytes: 400_000,
  maxNoteBytes: 1_048_576,
  maxNoteAbstractBytes: 350,
  maxCatalogBytes: 22_000,
  maxNotesForCurator: 60,
  idleDelayMs: 15_000,
  stepCadenceMs: 60_000,
  adviserEverySteps: 8,
  adviserMaxOutputTokens: 1_200,
  adviserTranscriptBytes: 24_000,
  adviserMaxItems: 30,
  retryDelayMs: 300_000,
  verbose: false,
}

const KNOWN = new Set(Object.keys(DEFAULTS))

function fail(message) {
  throw new TypeError(`dsh-context-manager: ${message}`)
}

function numberIn(raw, key, min, max) {
  const value = raw[key]
  if (value === undefined) return DEFAULTS[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    fail(`${key} must be a number between ${min} and ${max}, got ${String(value)}`)
  }
  return value
}

function integerIn(raw, key, min, max) {
  const value = numberIn(raw, key, min, max)
  if (!Number.isSafeInteger(value)) fail(`${key} must be a safe integer`)
  return value
}

function optionalString(raw, key) {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') fail(`${key} must be a non-empty string`)
  return value.trim()
}

function booleanOf(raw, key) {
  const value = raw[key]
  if (value === undefined) return DEFAULTS[key]
  if (typeof value !== 'boolean') fail(`${key} must be a boolean`)
  return value
}

/** Default state root: `$DSH_HOME/context-manager`. */
export function defaultStateRoot(env = process.env) {
  const home = env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'context-manager')
}

/**
 * Validate one raw bundle config.
 * @param raw loader row config.
 * @param env process environment.
 * @returns frozen resolved policy.
 */
export function resolveConfig(raw = {}, env = process.env) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('config must be an object')
  for (const key of Object.keys(raw)) {
    if (!KNOWN.has(key)) fail(`unknown config key "${key}"`)
  }
  const provider = optionalString(raw, 'provider')
  const model = optionalString(raw, 'model')
  if ((provider === undefined) !== (model === undefined)) fail('provider and model must be configured together')

  return Object.freeze({
    enabled: booleanOf(raw, 'enabled'),
    maintenanceRatio: numberIn(raw, 'maintenanceRatio', 0.01, 1),
    pruneNewRatio: numberIn(raw, 'pruneNewRatio', 0.05, 1),
    pruneLivingRatio: numberIn(raw, 'pruneLivingRatio', 0.25, 1),
    holdRatio: numberIn(raw, 'holdRatio', 0.5, 1),
    tailRatio: numberIn(raw, 'tailRatio', 0, 0.9),
    contextWindowFallback: integerIn(raw, 'contextWindowFallback', 8_192, 4_000_000),
    provider,
    model,
    reasoningEffort: optionalString(raw, 'reasoningEffort'),
    curatorMaxOutputTokens: integerIn(raw, 'curatorMaxOutputTokens', 512, 64_000),
    prunerMaxOutputTokens: integerIn(raw, 'prunerMaxOutputTokens', 512, 64_000),
    requestTimeoutMs: integerIn(raw, 'requestTimeoutMs', 5_000, 3_600_000),
    maxTranscriptBytes: integerIn(raw, 'maxTranscriptBytes', 8_000, 2_000_000),
    maxPruneInputBytes: integerIn(raw, 'maxPruneInputBytes', 8_000, 4_000_000),
    maxNoteBytes: integerIn(raw, 'maxNoteBytes', 1_024, 16 * 1_048_576),
    maxNoteAbstractBytes: integerIn(raw, 'maxNoteAbstractBytes', 64, 4_000),
    maxCatalogBytes: integerIn(raw, 'maxCatalogBytes', 1_000, 200_000),
    maxNotesForCurator: integerIn(raw, 'maxNotesForCurator', 1, 500),
    idleDelayMs: integerIn(raw, 'idleDelayMs', 0, 600_000),
    stepCadenceMs: integerIn(raw, 'stepCadenceMs', 0, 3_600_000),
    adviserEverySteps: integerIn(raw, 'adviserEverySteps', 0, 500),
    adviserMaxOutputTokens: integerIn(raw, 'adviserMaxOutputTokens', 256, 16_000),
    adviserTranscriptBytes: integerIn(raw, 'adviserTranscriptBytes', 4_000, 200_000),
    adviserMaxItems: integerIn(raw, 'adviserMaxItems', 4, 200),
    retryDelayMs: integerIn(raw, 'retryDelayMs', 1_000, 3_600_000),
    verbose: booleanOf(raw, 'verbose'),
    stateRoot: defaultStateRoot(env),
  })
}
