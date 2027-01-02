import { createHash } from "node:crypto"
import * as NodePath from "node:path"
import { Effect, FileSystem, Result, Schema } from "effect"
import type { NonEmptyReadonlyArray } from "effect/Array"
import {
  type BranchSpec,
  type Gate,
  GateName,
  HarnessKey,
  type LabelMap,
  type Lane,
  LaneName,
  type Profile,
  type ProfileTarget,
  ProfileName,
  UserId
} from "./domain.ts"

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String
}) {}

const Text = Schema.String.check(Schema.isMinLength(1))
const SingleLine = Text.check(Schema.isPattern(/^[^\r\n\u2028\u2029]+$(?![\s\S])/))
const Positive = Schema.Int.check(Schema.isGreaterThan(0))

const Url = Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s/]+(\/[^\s]*)?$/))
/** A Hindsight bank id Heron may put in a URL path as it is. */
const BANK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const HarnessFile = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("claude-cli"), concurrency: Positive, command: Schema.optionalKey(Text) }),
  Schema.Struct({ kind: Schema.Literal("codex-cli"), concurrency: Positive, command: Schema.optionalKey(Text) }),
  Schema.Struct({ kind: Schema.Literal("ai-sdk"), provider: Schema.Literal("openrouter"), concurrency: Positive, baseUrl: Schema.optionalKey(Text) })
])
export type HarnessConfig = typeof HarnessFile.Type

const BranchFile = Schema.Struct({ gate: ProfileName, supervisor: ProfileName })
const Gates = Schema.NonEmptyArray(GateName)

const LaneFile = Schema.Union([
  Schema.Struct({ name: LaneName, shape: Schema.Literal("single"), gates: Gates, reviewer: ProfileName }),
  Schema.Struct({ name: LaneName, shape: Schema.Literal("gated"), gates: Gates, gate: ProfileName, supervisor: ProfileName }),
  Schema.Struct({
    name: LaneName,
    shape: Schema.Literal("dual"),
    gates: Gates,
    branches: Schema.Tuple([BranchFile, BranchFile]),
    judge: ProfileName
  })
])

const SkillFile = Schema.Struct({
  id: SingleLine.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  skill: SingleLine.check(Schema.isPattern(/^[^`]+$/)),
  source: Schema.Struct({
    repository: Url,
    commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
    path: Text,
    lines: Schema.optionalKey(SingleLine)
  }),
  file: Text,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  sessions: Schema.NonEmptyArray(Schema.Union([
    Schema.Literals(["reviewer", "supervisor", "judge", "answerer", "gate"]),
    Schema.String.check(Schema.isPattern(/^gate:[a-z][a-z0-9_-]*$/))
  ])),
  paths: Schema.optionalKey(Schema.NonEmptyArray(Text))
})

export type SkillUnit = typeof SkillFile.Type & { readonly text: string }

export const ConfigFile = Schema.Struct({
  forge: Schema.Struct({
    kind: Schema.Literal("gitlab"),
    url: Url,
    project: Text,
    botUserId: UserId
  }),
  skipAuthors: Schema.optionalKey(Schema.Array(Text)),
  admission: Schema.optionalKey(Schema.Struct({ allowedTriggerUserIds: Schema.optionalKey(Schema.Array(UserId)) })),
  labels: Schema.optionalKey(Schema.Struct({
    inProgress: Schema.optionalKey(Text),
    pass: Schema.optionalKey(Text),
    changesRequested: Schema.optionalKey(Text),
    blocked: Schema.optionalKey(Text)
  })),
  backend: Schema.optionalKey(HarnessKey),
  harnesses: Schema.Record(HarnessKey, HarnessFile),
  profiles: Schema.Record(ProfileName, Schema.Struct({ harness: Schema.optionalKey(HarnessKey), model: Text, effort: Text, fallback: Schema.optionalKey(ProfileName) })),
  gates: Schema.Record(GateName, Schema.Struct({ instructions: Text })),
  lanes: Schema.NonEmptyArray(LaneFile),
  defaultLane: LaneName,
  rules: Schema.optionalKey(Schema.Array(Schema.Struct({
    id: Text,
    lane: LaneName,
    when: Schema.Literals(["any", "all"]),
    paths: Schema.NonEmptyArray(Text)
  }))),
  policy: Schema.optionalKey(Schema.Struct({ instructions: Schema.Array(Text) })),
  skills: Schema.optionalKey(Schema.Array(SkillFile)),
  limits: Schema.optionalKey(Schema.Struct({ maxTurns: Schema.optionalKey(Positive), sessionTimeoutSeconds: Schema.optionalKey(Positive) })),
  poll: Schema.optionalKey(Schema.Struct({ concurrency: Schema.optionalKey(Positive) })),
  /** `kind` may be left out, so `HERON_HINDSIGHT_URL` alone turns the team memory on. */
  memory: Schema.optionalKey(Schema.Struct({
    kind: Schema.optionalKey(Schema.Literal("hindsight")),
    url: Url,
    bank: Schema.optionalKey(Schema.String.check(Schema.isPattern(BANK)))
  }))
})
export type ConfigFile = typeof ConfigFile.Type

export interface MemoryConfig {
  readonly kind: "hindsight"
  readonly url: string
  readonly bank: string
}

export interface Rule {
  readonly id: string
  readonly lane: Lane
  readonly when: "any" | "all"
  readonly paths: NonEmptyReadonlyArray<string>
}

export interface Config {
  readonly forge: ConfigFile["forge"]
  /** Usernames whose notes `read_discussions` never serves, such as other bots. */
  readonly skipAuthors: ReadonlyArray<string>
  readonly allowedTriggerUserIds: ReadonlyArray<UserId> | null
  readonly labels: LabelMap
  readonly harnesses: Readonly<Record<HarnessKey, HarnessConfig>>
  /** Severity order: a later lane is stricter. */
  readonly lanes: NonEmptyReadonlyArray<Lane>
  readonly defaultLane: Lane
  readonly rules: ReadonlyArray<Rule>
  readonly policy: ReadonlyArray<string>
  readonly skills: ReadonlyArray<SkillUnit>
  /** Both null unless the operator opts in: a review session has no turn or time limit by default. */
  readonly limits: { readonly maxTurns: number | null; readonly sessionTimeoutSeconds: number | null }
  /** How many merge requests `heron poll` handles at once; commands on one merge request always run one at a time. */
  readonly poll: { readonly concurrency: number }
  /** The team memory, or null when none is configured. The key never sits here; the adapter reads it from the env. */
  readonly memory: MemoryConfig | null
  /** The file after env overrides, as decoded; printed by `config check`. */
  readonly effective: ConfigFile
  readonly digest: string
}

type EnvKind = "path" | "json" | "string" | "int" | "int-list" | "secret"

export interface EnvVar {
  /** `*` stands for a record key upper-cased with `-` turned into `_`. */
  readonly name: string
  readonly target: ReadonlyArray<string> | null
  readonly kind: EnvKind
  readonly description: string
}

export const envVars: ReadonlyArray<EnvVar> = [
  { name: "HERON_CONFIG", target: null, kind: "path", description: "Config file path when --config is absent." },
  { name: "HERON_CONFIG_JSON", target: null, kind: "json", description: "Whole config as JSON, used when no file path is given." },
  { name: "HERON_GITLAB_URL", target: ["forge", "url"], kind: "string", description: "GitLab base URL." },
  { name: "HERON_PROJECT", target: ["forge", "project"], kind: "string", description: "Project path or numeric id." },
  { name: "HERON_BOT_USER_ID", target: ["forge", "botUserId"], kind: "int", description: "User id that owns the report note." },
  { name: "HERON_ALLOWED_TRIGGER_USERS", target: ["admission", "allowedTriggerUserIds"], kind: "int-list", description: "Comma-separated user ids allowed to trigger a review." },
  { name: "HERON_BACKEND", target: ["backend"], kind: "string", description: "Harness key for profiles that name none." },
  { name: "HERON_DEFAULT_LANE", target: ["defaultLane"], kind: "string", description: "Lane used when no rule matches." },
  { name: "HERON_LABEL_IN_PROGRESS", target: ["labels", "inProgress"], kind: "string", description: "Label set while a review runs." },
  { name: "HERON_LABEL_PASS", target: ["labels", "pass"], kind: "string", description: "Label for a PASS verdict." },
  { name: "HERON_LABEL_CHANGES_REQUESTED", target: ["labels", "changesRequested"], kind: "string", description: "Label for a CHANGES REQUESTED verdict." },
  { name: "HERON_LABEL_BLOCKED", target: ["labels", "blocked"], kind: "string", description: "Label for a BLOCKED verdict." },
  { name: "HERON_MAX_TURNS", target: ["limits", "maxTurns"], kind: "int", description: "Optional turn limit per session. Unset means no limit." },
  { name: "HERON_SESSION_TIMEOUT_SECONDS", target: ["limits", "sessionTimeoutSeconds"], kind: "int", description: "Optional wall-clock limit per session, in seconds. Unset means no limit." },
  { name: "HERON_POLL_CONCURRENCY", target: ["poll", "concurrency"], kind: "int", description: "Merge requests heron poll handles at once. Default 2." },
  { name: "HERON_HINDSIGHT_URL", target: ["memory", "url"], kind: "string", description: "Hindsight API base URL for the team memory. Setting it turns the team memory on." },
  { name: "HERON_PROFILE_*_HARNESS", target: ["profiles", "*", "harness"], kind: "string", description: "Harness key of one profile." },
  { name: "HERON_PROFILE_*_MODEL", target: ["profiles", "*", "model"], kind: "string", description: "Model of one profile." },
  { name: "HERON_PROFILE_*_EFFORT", target: ["profiles", "*", "effort"], kind: "string", description: "Reasoning effort of one profile." },
  { name: "HERON_PROFILE_*_FALLBACK", target: ["profiles", "*", "fallback"], kind: "string", description: "Terminal fallback profile on another harness key, used once for auth, quota, vendor or a silent end to a Codex turn." },
  { name: "HERON_HARNESS_*_CONCURRENCY", target: ["harnesses", "*", "concurrency"], kind: "int", description: "Parallel sessions on one harness." },
  { name: "HERON_HARNESS_*_COMMAND", target: ["harnesses", "*", "command"], kind: "string", description: "Vendor CLI path for a claude-cli or codex-cli harness." },
  { name: "HERON_HARNESS_*_BASE_URL", target: ["harnesses", "*", "baseUrl"], kind: "string", description: "API base URL for an ai-sdk harness." },
  { name: "GITLAB_TOKEN", target: null, kind: "secret", description: "Bot token for the GitLab API. Never passed to a harness." },
  { name: "GITLAB_USER_ID", target: null, kind: "int", description: "Triggering user when --triggered-by is absent; GitLab CI sets it." },
  { name: "CLAUDE_CODE_OAUTH_TOKEN", target: null, kind: "secret", description: "Token for the claude-cli harness." },
  { name: "ANTHROPIC_API_KEY", target: null, kind: "secret", description: "API key for the claude-cli harness, instead of CLAUDE_CODE_OAUTH_TOKEN." },
  { name: "CODEX_HOME", target: null, kind: "path", description: "Persistent Codex home holding the codex-cli login." },
  { name: "CODEX_API_KEY", target: null, kind: "secret", description: "API key for the codex-cli harness, instead of a login in CODEX_HOME." },
  { name: "OPENROUTER_API_KEY", target: null, kind: "secret", description: "API key for the ai-sdk harness." },
  { name: "HERON_HINDSIGHT_API_KEY", target: null, kind: "secret", description: "Hindsight API key, when its API requires one. Never passed to a harness." }
]

export type Env = Readonly<Record<string, string | undefined>>

const envKey = (key: string) => key.toUpperCase().replace(/-/g, "_")

const envValue = (row: EnvVar, text: string): Result.Result<unknown, ConfigError> => {
  const int = (s: string) => /^\d+$/.test(s.trim()) ? Result.succeed(Number(s.trim())) : Result.fail(new ConfigError({ message: `${row.name}: expected an integer, got "${s}"` }))
  switch (row.kind) {
    case "int":
      return int(text)
    case "int-list":
      return Result.all(text.split(",").filter((s) => s.trim() !== "").map(int))
    default:
      return Result.succeed(text)
  }
}

type Json = { [key: string]: unknown }
const isObject = (u: unknown): u is Json => typeof u === "object" && u !== null && !Array.isArray(u)

const setPath = (root: Json, path: ReadonlyArray<string>, value: unknown): void => {
  let node = root
  for (const key of path.slice(0, -1)) {
    const next = node[key]
    node = isObject(next) ? next : (node[key] = {})
  }
  node[path[path.length - 1]!] = value
}

/** Env overrides apply to the raw JSON so the decoded result is checked exactly like a file value. */
export const applyEnv = (raw: unknown, env: Env): Result.Result<unknown, ConfigError> => {
  if (!isObject(raw)) return Result.succeed(raw)
  const out: Json = structuredClone(raw)
  for (const row of envVars) {
    if (row.target === null) continue
    const star = row.target.indexOf("*")
    const record = star < 0 ? null : out[row.target[0]!]
    const targets: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = star < 0
      ? [[row.name, row.target]]
      : isObject(record)
      ? Object.keys(record).map((k) => [row.name.replace("*", envKey(k)), row.target!.map((p) => p === "*" ? k : p)] as const)
      : []
    for (const [name, path] of targets) {
      const text = env[name]
      if (text === undefined || text === "") continue
      const value = envValue(row, text)
      if (Result.isFailure(value)) return value
      setPath(out, path, value.success)
    }
  }
  return Result.succeed(out)
}

export const decodeConfigFile = (raw: unknown, env: Env): Result.Result<ConfigFile, ConfigError> =>
  Result.flatMap(applyEnv(raw, env), (withEnv) =>
    Result.mapError(
      Schema.decodeUnknownResult(ConfigFile, { onExcessProperty: "error", errors: "all" })(withEnv),
      (e) => new ConfigError({ message: e.message })
    ))

/** Every instruction file the config names, relative to the config's directory. */
export const instructionPaths = (file: ConfigFile): ReadonlyArray<string> => [
  ...Object.values(file.gates).map((g) => g.instructions),
  ...(file.policy?.instructions ?? []),
  ...(file.skills ?? []).map((s) => s.file)
]

const canonical = (u: unknown): string =>
  Array.isArray(u)
    ? `[${u.map(canonical).join(",")}]`
    : isObject(u)
    ? `{${Object.keys(u).sort().map((k) => `${JSON.stringify(k)}:${canonical(u[k])}`).join(",")}}`
    : JSON.stringify(u)

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/**
 * The bank of one project: its path in lower case, runs of other characters turned into `-`, and a short hash of the exact
 * path, so `acme/store-front` and `acme/store/front` never share a bank.
 */
export const bankOf = (project: string): string => {
  const slug = project.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 96)
  return `heron-${slug === "" ? "project" : slug}-${sha256(project).slice(0, 8)}`
}

const missing = (what: string) => Result.fail(new ConfigError({ message: what }))

/** Cross-reference checks and name resolution; `texts` maps each instruction path to its content. */
export const resolveConfig = (
  file: ConfigFile,
  texts: ReadonlyMap<string, string>
): Result.Result<Config, ConfigError> =>
  Result.gen(function*() {
    const text = (path: string) => {
      const content = texts.get(path)
      return content === undefined ? missing(`instruction file not read: ${path}`) : Result.succeed(content)
    }
    const target = (name: ProfileName): Result.Result<ProfileTarget, ConfigError> => {
      const p = file.profiles[name]
      if (p === undefined) return missing(`unknown profile "${name}"`)
      const harness = p.harness ?? file.backend
      if (harness === undefined) return missing(`profile "${name}" names no harness and no backend is set`)
      if (file.harnesses[harness] === undefined) return missing(`profile "${name}" uses unknown harness "${harness}"`)
      return Result.succeed({ name, harness, model: p.model, effort: p.effort })
    }
    const profiles = new Map<ProfileName, Profile>()
    for (const key of Object.keys(file.profiles)) {
      const primary = yield* target(ProfileName.make(key))
      const name = primary.name
      const fallbackName = file.profiles[name]!.fallback
      if (fallbackName === undefined) {
        profiles.set(name, primary)
        continue
      }
      if (fallbackName === name) return yield* missing(`profile "${name}" cannot fall back to itself`)
      if (file.profiles[fallbackName] === undefined) return yield* missing(`profile "${name}" fallback names unknown profile "${fallbackName}"`)
      const fallback = yield* target(fallbackName)
      if (fallback.harness === primary.harness) return yield* missing(`profile "${name}" fallback "${fallbackName}" must use a different harness key`)
      if (file.profiles[fallbackName]!.fallback !== undefined) return yield* missing(`profile "${name}" fallback "${fallbackName}" must not have its own fallback (chains and cycles are not allowed)`)
      profiles.set(name, { ...primary, fallback })
    }
    const profile = (name: ProfileName): Result.Result<Profile, ConfigError> => {
      const found = profiles.get(name)
      return found === undefined ? missing(`unknown profile "${name}"`) : Result.succeed(found)
    }
    const gate = (name: GateName): Result.Result<Gate, ConfigError> => {
      const g = file.gates[name]
      return g === undefined ? missing(`unknown gate "${name}"`) : Result.map(text(g.instructions), (instructions) => ({ name, instructions }))
    }
    const branch = (b: { gate: ProfileName; supervisor: ProfileName }): Result.Result<BranchSpec, ConfigError> =>
      Result.all({ gate: profile(b.gate), supervisor: profile(b.supervisor) })

    const lanes: Array<Lane> = []
    for (const l of file.lanes) {
      if (lanes.some((x) => x.name === l.name)) return yield* missing(`duplicate lane "${l.name}"`)
      if (new Set(l.gates).size !== l.gates.length) return yield* missing(`lane "${l.name}" repeats a gate`)
      const [first, ...rest] = l.gates
      const gates = [yield* gate(first), ...(yield* Result.all(rest.map(gate)))] as const
      switch (l.shape) {
        case "single":
          lanes.push({ name: l.name, shape: "single", gates, reviewer: yield* profile(l.reviewer) })
          break
        case "gated":
          lanes.push({ name: l.name, shape: "gated", gates, branch: yield* branch(l) })
          break
        case "dual":
          lanes.push({
            name: l.name,
            shape: "dual",
            gates,
            branches: [yield* branch(l.branches[0]), yield* branch(l.branches[1])],
            judge: yield* profile(l.judge)
          })
      }
    }
    const lane = (name: LaneName) => {
      const found = lanes.find((l) => l.name === name)
      return found === undefined ? missing(`unknown lane "${name}"`) : Result.succeed(found)
    }
    const rules: Array<Rule> = []
    for (const r of file.rules ?? []) rules.push({ id: r.id, lane: yield* lane(r.lane), when: r.when, paths: r.paths })

    const labels: LabelMap = {
      inProgress: file.labels?.inProgress ?? null,
      pass: file.labels?.pass ?? null,
      changesRequested: file.labels?.changesRequested ?? null,
      blocked: file.labels?.blocked ?? null
    }
    const named = Object.values(labels).filter((l) => l !== null)
    if (new Set(named).size !== named.length) return yield* missing("label names must be distinct")

    const policy = yield* Result.all((file.policy?.instructions ?? []).map(text))
    const skills: Array<SkillUnit> = []
    for (const unit of file.skills ?? []) {
      if (skills.some((s) => s.id === unit.id)) return yield* missing(`duplicate skill unit "${unit.id}"`)
      for (const selector of unit.sessions) {
        if (selector.startsWith("gate:") && !Object.hasOwn(file.gates, selector.slice(5))) {
          return yield* missing(`skill unit "${unit.id}" selects unknown gate "${selector.slice(5)}"`)
        }
      }
      const content = yield* text(unit.file)
      const actual = sha256(content)
      if (actual !== unit.sha256) return yield* missing(`skill unit "${unit.id}" SHA-256 mismatch: actual ${actual}, pinned ${unit.sha256}`)
      skills.push({ ...unit, text: content })
    }
    const instructions = Object.fromEntries(instructionPaths(file).map((p) => [p, sha256(texts.get(p) ?? "")]))
    return {
      forge: file.forge,
      skipAuthors: file.skipAuthors ?? [],
      allowedTriggerUserIds: file.admission?.allowedTriggerUserIds ?? null,
      labels,
      harnesses: file.harnesses,
      lanes: [lanes[0]!, ...lanes.slice(1)],
      defaultLane: yield* lane(file.defaultLane),
      rules,
      policy,
      skills,
      limits: { maxTurns: file.limits?.maxTurns ?? null, sessionTimeoutSeconds: file.limits?.sessionTimeoutSeconds ?? null },
      poll: { concurrency: file.poll?.concurrency ?? 2 },
      memory: file.memory === undefined ? null : { kind: "hindsight", url: file.memory.url, bank: file.memory.bank ?? bankOf(file.forge.project) },
      effective: file,
      digest: sha256(canonical({ config: file, instructions }))
    }
  })

export type ConfigSource =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "json"; readonly text: string }

/** `--config` wins, then HERON_CONFIG, then HERON_CONFIG_JSON, then ./heron.config.json. */
export const configSource = (flag: string | null, env: Env): ConfigSource =>
  flag !== null
    ? { kind: "file", path: flag }
    : env["HERON_CONFIG"]
    ? { kind: "file", path: env["HERON_CONFIG"] }
    : env["HERON_CONFIG_JSON"]
    ? { kind: "json", text: env["HERON_CONFIG_JSON"] }
    : { kind: "file", path: "heron.config.json" }

export const loadConfig = Effect.fn("loadConfig")(function*(source: ConfigSource, env: Env) {
  const fs = yield* FileSystem.FileSystem
  const fail = (message: string) => new ConfigError({ message })
  const text = source.kind === "json"
    ? source.text
    : yield* fs.readFileString(source.path).pipe(Effect.mapError(() => fail(`cannot read config file ${source.path}`)))
  const raw = yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => fail("config is not valid JSON") })
  const file = yield* Effect.fromResult(decodeConfigFile(raw, env))
  const base = source.kind === "file" ? NodePath.dirname(source.path) : "."
  const texts = new Map<string, string>()
  for (const path of instructionPaths(file)) {
    const content = yield* fs.readFileString(NodePath.resolve(base, path)).pipe(
      Effect.mapError(() => fail(`cannot read instruction file ${path}`))
    )
    texts.set(path, content)
  }
  return yield* Effect.fromResult(resolveConfig(file, texts))
})
