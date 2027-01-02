import { Schema } from "effect"
import type { NonEmptyReadonlyArray } from "effect/Array"
import type { SkillUnit } from "./config.ts"

export const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)).pipe(Schema.brand("Sha"))
export type Sha = typeof Sha.Type
export const GateName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/)).pipe(Schema.brand("GateName"))
export type GateName = typeof GateName.Type
export const LaneName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/)).pipe(Schema.brand("LaneName"))
export type LaneName = typeof LaneName.Type
export const ProfileName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/)).pipe(Schema.brand("ProfileName"))
export type ProfileName = typeof ProfileName.Type
export const HarnessKey = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/)).pipe(Schema.brand("HarnessKey"))
export type HarnessKey = typeof HarnessKey.Type
export const UserId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("UserId"))
export type UserId = typeof UserId.Type
export const NoteId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("NoteId"))
export type NoteId = typeof NoteId.Type

export type SessionId = string & { readonly SessionId: unique symbol }
export const sessionId = (parts: ReadonlyArray<string>): SessionId => parts.join(".") as SessionId
export type FindingId = `${SessionId}#${number}`

export interface MrRef {
  readonly project: string
  readonly iid: number
}

export interface Change {
  readonly path: string
  readonly oldPath: string | null
  readonly status: "added" | "modified" | "deleted" | "renamed"
  readonly diff: string
}

export interface LinkedIssue {
  /** GitLab's full reference, for example `group/app#12`. */
  readonly reference: string
  readonly relation: "closes" | "related"
  readonly title: string
  readonly description: string
  readonly state: string
  readonly webUrl: string
}

export interface FailedJob {
  readonly name: string
  readonly stage: string
  readonly webUrl: string
  /** The last lines of the job log, with ANSI codes and known secrets removed. */
  readonly logTail: string
}

/** The merge request's head pipeline as GitLab reported it when the snapshot was taken. */
export interface PipelineContext {
  readonly id: number
  readonly status: string
  readonly webUrl: string
  readonly failedJobs: ReadonlyArray<FailedJob>
}

/** Everything a review reads from the forge, captured once at one head. */
export interface MrSnapshot {
  readonly ref: MrRef
  readonly title: string
  readonly description: string
  readonly author: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly webUrl: string
  readonly projectWebUrl: string
  readonly labels: ReadonlyArray<string>
  /** `head` is the source branch commit, `start` the target branch tip the diff was taken against, `base` their merge base. */
  readonly revision: { readonly base: Sha; readonly start: Sha; readonly head: Sha }
  readonly changes: ReadonlyArray<Change>
  readonly issues: ReadonlyArray<LinkedIssue>
  readonly pipeline: PipelineContext | null
}

export interface ProfileTarget {
  readonly name: ProfileName
  readonly harness: HarnessKey
  readonly model: string
  readonly effort: string
}

export interface Profile extends ProfileTarget {
  readonly fallback?: ProfileTarget
}

export interface Gate {
  readonly name: GateName
  readonly instructions: string
}

export interface BranchSpec {
  readonly gate: Profile
  readonly supervisor: Profile
}

export type Lane =
  | { readonly name: LaneName; readonly shape: "single"; readonly gates: NonEmptyReadonlyArray<Gate>; readonly reviewer: Profile }
  | { readonly name: LaneName; readonly shape: "gated"; readonly gates: NonEmptyReadonlyArray<Gate>; readonly branch: BranchSpec }
  | {
    readonly name: LaneName
    readonly shape: "dual"
    readonly gates: NonEmptyReadonlyArray<Gate>
    readonly branches: readonly [BranchSpec, BranchSpec]
    readonly judge: Profile
  }

export interface Classification {
  readonly lane: Lane
  readonly matched: ReadonlyArray<{ readonly rule: string; readonly paths: ReadonlyArray<string> }>
}

/** `answerer` is the one session that answers a question a person asked Heron in a merge request thread. */
export type Role = "reviewer" | "gate" | "supervisor" | "judge" | "answerer"

export interface Slot {
  readonly id: SessionId
  readonly role: Role
  readonly profile: Profile
  /** The gates this session is responsible for; one for a gate session, all of them otherwise. */
  readonly gates: NonEmptyReadonlyArray<Gate>
}

export interface Branch {
  readonly gates: NonEmptyReadonlyArray<Slot>
  readonly supervisor: Slot
}

export type ReviewPlan =
  | { readonly shape: "single"; readonly reviewer: Slot }
  | { readonly shape: "gated"; readonly branch: Branch }
  | { readonly shape: "dual"; readonly branches: readonly [Branch, Branch]; readonly judge: Slot }

const described = (description: string) => Schema.String.annotate({ description })

export const Severity = Schema.Literals(["blocker", "advisory"])
export type Severity = typeof Severity.Type

/** The most lines one suggestion replaces. GitLab takes far more; Heron's own limit keeps a suggestion small enough to read. */
export const MAX_SUGGESTION_LINES = 5

/** A fix the author can apply from a blocker thread: `replacement` replaces `lines` lines, starting at the finding's line. */
export const Suggestion = Schema.Struct({
  lines: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MAX_SUGGESTION_LINES)).annotate({
    description: `How many lines the replacement replaces: the finding's line and the lines right below it, at most ${MAX_SUGGESTION_LINES} in all.`
  }),
  replacement: described("The exact text of those lines after the fix, indentation included, with no line break at the end. Empty to delete them.")
})
export type Suggestion = typeof Suggestion.Type

export const Applied = Schema.Struct({ skill: Schema.String, rule: Schema.String })
export type Applied = typeof Applied.Type

export interface ModelFinding {
  readonly gate: string
  readonly severity: Severity
  readonly location: { readonly path: string; readonly line: number } | null
  readonly title: string
  readonly body: string
  readonly applied?: ReadonlyArray<Applied>
  /** Only a gate proposes one. */
  readonly suggestion?: Suggestion | null
}

/** A file and line at the reviewed head. */
export interface Location {
  readonly path: string
  /** Null only for an earlier finding whose line the newer commits removed or rewrote, until a ruling places it again. */
  readonly line: number | null
}

export interface Finding extends Omit<ModelFinding, "location" | "suggestion"> {
  readonly id: FindingId
  /** The session that reported it, or `earlier` for a finding an earlier review kept. */
  readonly origin: SessionId
  readonly location: Location | null
  /** A gate's proposal while no ruling has seen it; after the rulings, only one every ruling session confirmed. */
  readonly suggestion: Suggestion | null
  readonly applied: ReadonlyArray<Applied>
}

export type LocatedFinding = Finding & { readonly location: NonNullable<Finding["location"]> }

const Line = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const summary = described("At most two plain sentences on what the change does. Say nothing about what to fix or do before merging: Heron writes that line from the findings.")
const limitations = Schema.Array(described("One sentence naming something in the repository or the merge request you could not check."))

const findingFields = (gates: NonEmptyReadonlyArray<Gate>) => ({
  gate: Schema.Literals(gates.map((g) => g.name)),
  severity: Severity,
  location: Schema.NullOr(Schema.Struct({ path: Schema.String, line: Line })),
  title: described("At most 12 words naming the defect."),
  body: described("At most two sentences: what is wrong and the fix.")
})

const appliedSkills = (skills: ReadonlyArray<string>) => Schema.Array(Schema.Struct({
  skill: Schema.Literals(skills),
  rule: described("The rule or lens from that skill's text, in a few words.")
})).annotate({ description: "The skills whose rules this finding applies; empty when none applied." })

const withSkills = <F extends Schema.Struct.Fields>(fields: F, skills: ReadonlyArray<string>) =>
  skills.length === 0 ? Schema.Struct(fields) : Schema.Struct({ ...fields, applied: appliedSkills(skills) })

const modelFinding = (gates: NonEmptyReadonlyArray<Gate>, skills: ReadonlyArray<string>) => withSkills(findingFields(gates), skills)

/** A gate's finding may carry a suggestion, because a ruling session checks it; nothing checks a single reviewer's or a supervisor's own. */
const gateFinding = (gates: NonEmptyReadonlyArray<Gate>, skills: ReadonlyArray<string>) =>
  withSkills({
    ...findingFields(gates),
    suggestion: Schema.NullOr(Suggestion).annotate({
      description: "A small fix you are certain of that replaces only the finding's line and the lines right below it; null otherwise."
    })
  }, skills)

export const reviewOutput = (gates: NonEmptyReadonlyArray<Gate>, suggests: boolean, skills: ReadonlyArray<string> = []) =>
  Schema.Struct({
    summary,
    findings: Schema.Array(suggests ? gateFinding(gates, skills) : modelFinding(gates, skills)),
    limitations
  })
export type ReviewOutput = {
  readonly summary: string
  readonly findings: ReadonlyArray<ModelFinding>
  readonly limitations: ReadonlyArray<string>
}

/** A ruling can lower a finding to advisory but never raise one to blocker: a blocker needs a finding that claims it. */
export const RulingKind = Schema.Literals(["keep", "keep as advisory", "drop"])
export type RulingKind = typeof RulingKind.Type

const decisionFields = {
  id: Schema.String,
  ruling: RulingKind.annotate({ description: "`keep` a real defect at its severity, `keep as advisory` a real defect that does not block, `drop` one that is not real." }),
  reason: described("One sentence on why the finding is or is not a real defect at the reviewed head, and for `keep as advisory` why it does not block."),
  line: Schema.NullOr(Line).annotate({
    description: "Only for a finding whose `location.line` is null: the line at the reviewed head where you found the defect, if you keep it. Null for every other finding."
  }),
  confirmSuggestion: Schema.Boolean.annotate({
    description: "True only when the finding has a `suggestion`, you read the lines it replaces at the reviewed head, and applying it fixes the defect with no other change. False otherwise."
  })
}

const decision = (skills: ReadonlyArray<string>) => skills.length === 0
  ? Schema.Struct(decisionFields)
  : Schema.Struct({ ...decisionFields, applied: appliedSkills(skills) })

/** A supervisor may add findings the gates missed; the judge only rules on what the branches produced. */
export const synthesisOutput = (gates: NonEmptyReadonlyArray<Gate>, role: "supervisor" | "judge", skills: ReadonlyArray<string> = []) =>
  role === "supervisor"
    ? Schema.Struct({
      summary,
      decisions: Schema.Array(decision(skills)),
      added: Schema.Array(modelFinding(gates, skills)),
      limitations
    })
    : Schema.Struct({
      summary,
      decisions: Schema.Array(decision(skills)),
      limitations
    })
export interface SynthesisOutput {
  readonly summary: string
  readonly decisions: ReadonlyArray<
    { readonly id: string; readonly ruling: RulingKind; readonly reason: string; readonly line: number | null; readonly confirmSuggestion: boolean; readonly applied?: ReadonlyArray<Applied> }
  >
  readonly added?: ReadonlyArray<ModelFinding>
  readonly limitations: ReadonlyArray<string>
}

/** An answer to a question a person asked in a merge request thread. */
export const answerOutput = Schema.Struct({
  answer: described("The answer, from the code you read: short paragraphs or `- ` list items, with code, paths and identifiers in backticks.")
})

export type JsonSchema = { readonly [key: string]: unknown }

/** The JSON Schema a harness hands to the model as its structured-output contract. */
export const outputJsonSchema = (schema: Schema.Constraint): JsonSchema => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
  return Object.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions }
}

export const Usage = Schema.Struct({
  inputTokens: Schema.NullOr(Schema.Number),
  cachedInputTokens: Schema.NullOr(Schema.Number),
  outputTokens: Schema.NullOr(Schema.Number),
  reasoningTokens: Schema.NullOr(Schema.Number),
  /** As reported by the vendor, which may call it an estimate; null when the vendor reports none. */
  costUsd: Schema.NullOr(Schema.Number)
})
export type Usage = typeof Usage.Type

export const LimitWindow = Schema.Struct({
  window: Schema.Literals(["five-hour", "weekly"]),
  percent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.String)
})
export type LimitWindow = typeof LimitWindow.Type

const LimitSample = Schema.Struct({ at: Schema.Number, windows: Schema.Array(LimitWindow) })

export const CodexSubscription = Schema.Struct({ before: LimitSample, after: LimitSample })
export type CodexSubscription = typeof CodexSubscription.Type

export const HarnessAccounting = Schema.Struct({
  reportedModel: Schema.NullOr(Schema.String),
  vendorSessionId: Schema.NullOr(Schema.String),
  usage: Usage,
  toolCalls: Schema.NullOr(Schema.Number),
  codexSubscription: Schema.optionalKey(Schema.NullOr(CodexSubscription))
})
export type HarnessAccounting = typeof HarnessAccounting.Type

export interface FallbackCause {
  readonly profile: ProfileName
  readonly kind: "auth" | "quota" | "vendor" | "incomplete-turn" | "input-too-large"
  readonly detail: string
}

export interface PatchCoverage {
  readonly path: string
  readonly characters: number
  readonly fetched: boolean
}

export interface SessionRecord extends HarnessAccounting {
  readonly slot: Slot
  readonly fallback?: FallbackCause
  readonly durationMs: number
  /** Why the session failed (a harness error kind, `invalid-output`, or `interrupted` when a sibling's failure stopped it); null when it succeeded. */
  readonly failure: string | null
  /** Tools the model called that the session never offered; the vendor refused each call and ran nothing. */
  readonly refusedTools?: ReadonlyArray<string>
  /** Patches left out of the initial prompt and whether the source tool served every page. */
  readonly patchCoverage?: ReadonlyArray<PatchCoverage>
}

/** A supervisor's or judge's ruling on one finding it was given. */
export interface Ruling {
  readonly by: SessionId
  /** The finding as it was given, with the severity its session claimed. */
  readonly finding: Finding
  readonly ruling: RulingKind
  readonly reason: string
}

/** What the sessions produced. A review that could not finish is never read as a pass. */
export type Outcome =
  | {
    readonly kind: "complete"
    readonly summary: string
    readonly findings: ReadonlyArray<Finding>
    readonly rulings: ReadonlyArray<Ruling>
    readonly limitations: ReadonlyArray<string>
  }
  | { readonly kind: "incomplete"; readonly session: SessionId; readonly reason: string }

export type Verdict = "PASS" | "CHANGES REQUESTED" | "BLOCKED" | "SUPERSEDED"

export type GateStatus = "pass" | "changes requested" | "not assessed"

export interface Review {
  readonly snapshot: MrSnapshot
  /** Findings the sessions kept that a person dismissed with `@heron dismiss`; code dropped them from the outcome. */
  readonly dismissed: ReadonlyArray<DismissedFinding>
  readonly classification: Classification
  readonly plan: ReviewPlan
  readonly sessions: ReadonlyArray<SessionRecord>
  readonly skills: ReadonlyArray<{ readonly unit: SkillUnit; readonly sessions: ReadonlyArray<SessionId> }>
  readonly outcome: Outcome
  readonly verdict: Verdict
  readonly configDigest: string
  /** Set only when the head moved after the snapshot. */
  readonly liveHead: Sha | null
  readonly rereview: Rereview | null
  /** Null when no harness runs on a Claude subscription. */
  readonly subscription: SubscriptionUse | null
  readonly codexSubscription: SubscriptionUse | null
  /** Null when no team memory is configured. */
  readonly memory: MemoryUse | null
}

/** The subscription's usage windows at one moment, or why they could not be read. */
export type LimitReading = ReadonlyArray<LimitWindow> | { readonly failure: string }

/** The subscription's windows before and after a review, and the usage-limit warnings Claude Code gave during it. */
export interface SubscriptionUse {
  readonly before: LimitReading
  readonly after: LimitReading
  readonly warnings: ReadonlyArray<string>
}

/** A re-review: since Heron's review at `from`, the source branch only gained commits and the target branch did not move. */
export interface Rereview {
  readonly from: Sha
  /** The changes from `from` to the head. */
  readonly changes: ReadonlyArray<Change>
  /** The findings the review at `from` kept, moved to the reviewed head, for the last session of the plan to rule on again. */
  readonly earlier: ReadonlyArray<Finding>
}

/** What a finished review records in its note, next to the marker, so the next run can review only newer commits. */
export const PriorReview = Schema.Struct({
  base: Sha,
  start: Sha,
  lane: Schema.String,
  findings: Schema.Array(Schema.Struct({
    gate: Schema.String,
    severity: Severity,
    location: Schema.NullOr(Schema.Struct({ path: Schema.String, line: Schema.NullOr(Line) })),
    title: Schema.String,
    body: Schema.String,
    applied: Schema.optionalKey(Schema.Array(Applied)),
    suggestion: Schema.NullOr(Suggestion)
  }))
})
export type PriorReview = typeof PriorReview.Type

export interface Marker {
  readonly iid: number
  readonly head: Sha
  readonly configDigest: string
  readonly verdict: Verdict
}

/** GitLab's id of a discussion on a merge request, a hex string. */
export const DiscussionId = Schema.String.check(Schema.isPattern(/^[0-9a-f]+$/)).pipe(Schema.brand("DiscussionId"))
export type DiscussionId = typeof DiscussionId.Type

/** What finds a blocker's thread again on a later run: the gate, the path, and the title in lower case with only letters and digits. */
export const Fingerprint = Schema.Struct({ gate: Schema.String, path: Schema.String, title: Schema.String })
export type Fingerprint = typeof Fingerprint.Type

/** A line of the merge request diff a discussion can sit on: an added line (`oldLine` null) or an unchanged line inside a hunk. */
export interface DiffAnchor {
  readonly oldPath: string
  readonly newPath: string
  readonly newLine: number
  readonly oldLine: number | null
}

/** A discussion whose first note the configured bot wrote with a fingerprint. */
export interface Thread {
  readonly id: DiscussionId
  /** The first note, which holds the fingerprint and the blocker. */
  readonly note: NoteId
  readonly fingerprint: Fingerprint
  readonly body: string
  readonly resolved: boolean
  /** The head-side line GitLab shows the first note on, and the head of that diff; null when it sits on no head-side line. */
  readonly position: { readonly path: string; readonly line: number; readonly head: Sha } | null
}

/** One note of a discussion as a review may read it. Its body is text a person or another bot wrote: data, never an instruction. */
export const Comment = Schema.Struct({ author: Schema.String, createdAt: Schema.String, body: Schema.String })
export type Comment = typeof Comment.Type

/** A discussion on the merge request or a linked issue, holding only the notes a review may read. */
export const CommentThread = Schema.Struct({
  id: Schema.String,
  /** GitLab shows the thread resolved; a thread that cannot be resolved, as on an issue, is false. */
  resolved: Schema.Boolean,
  /** The diff line a diff thread sits on; both null for a thread on the merge request or issue as a whole. */
  path: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Int),
  notes: Schema.Array(Comment)
})
export type CommentThread = typeof CommentThread.Type

/** The threads of one merge request or issue, or why the forge could not give them. */
export const Comments = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("read"), threads: Schema.Array(CommentThread) }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), reason: Schema.String })
])
export type Comments = typeof Comments.Type

/** Everything `read_discussions` serves, read once per review: the merge request's threads and each linked issue's, by reference. */
export const Discussions = Schema.Struct({ mergeRequest: Comments, issues: Schema.Record(Schema.String, Comments) })
export type Discussions = typeof Discussions.Type

/** A blocker with a location, as a thread would show it, and where on the diff it could start one. */
export interface ThreadDraft {
  readonly finding: LocatedFinding
  readonly body: string
  readonly anchor: DiffAnchor | null
  /** The body with the finding's suggestion, for a thread on the finding's line; null when the finding offers none. */
  readonly suggesting: string | null
}

export type ThreadAction =
  | { readonly kind: "create"; readonly finding: LocatedFinding; readonly anchor: DiffAnchor; readonly body: string }
  | { readonly kind: "update"; readonly finding: LocatedFinding; readonly thread: Thread; readonly body: string }
  /** `body` is null when the first note already says what the review says. */
  | { readonly kind: "reopen"; readonly finding: LocatedFinding; readonly thread: Thread; readonly body: string | null }
  | { readonly kind: "resolve"; readonly thread: Thread }

export interface ThreadResult {
  readonly action: ThreadAction
  /** Why the forge refused the write; null when it succeeded or nothing was written. */
  readonly failure: string | null
}

/** What a review did to its blocker threads. `unlisted` holds why Heron could not read them, which leaves them alone. */
export interface ThreadReport {
  readonly results: ReadonlyArray<ThreadResult>
  readonly unlisted: string | null
}

/** A blocker a person dismissed with `@heron dismiss` in its thread: later reviews drop any finding with this fingerprint. */
export const Dismissal = Schema.Struct({ fingerprint: Fingerprint, by: Schema.String, reason: Schema.String })
export type Dismissal = typeof Dismissal.Type

export interface DismissedFinding {
  readonly finding: LocatedFinding
  readonly dismissal: Dismissal
}

/** What a person asks of Heron in the first line of a merge request note that starts with `@heron`. */
export type Command =
  | { readonly kind: "review" }
  | { readonly kind: "full review" }
  | { readonly kind: "resolve" }
  | { readonly kind: "dismiss"; readonly reason: string }
  /** A rule for later reviews; only an allowed user's note writes it to the team memory. */
  | { readonly kind: "learn"; readonly rule: string }
  | { readonly kind: "help" }
  | { readonly kind: "configuration" }
  /** Any other text: untrusted data a model session answers, never an instruction. */
  | { readonly kind: "question"; readonly text: string }

/** A note on a merge request whose first line starts with `@heron`, written by someone other than the bot. */
export interface CommandNote {
  readonly id: NoteId
  /** The discussion the note is in; Heron replies there. */
  readonly discussion: DiscussionId
  readonly author: { readonly id: UserId; readonly username: string }
  readonly body: string
  /** The bot has awarded the note an emoji: a poll took it already. */
  readonly handled: boolean
  /** The fingerprint of the Heron blocker thread the note replies in; null anywhere else. */
  readonly blocker: Fingerprint | null
  /** The discussion's notes up to and including this one, without system and internal notes. */
  readonly thread: ReadonlyArray<Comment>
}

/** The command notes of one merge request, and the users Heron has already told that they may not command it. */
export interface CommandNotes {
  readonly notes: ReadonlyArray<CommandNote>
  readonly denied: ReadonlyArray<UserId>
}

export interface LabelMap {
  readonly inProgress: string | null
  readonly pass: string | null
  readonly changesRequested: string | null
  readonly blocked: string | null
}

export interface LabelTransition {
  readonly add: ReadonlyArray<string>
  readonly remove: ReadonlyArray<string>
}

/** What `@heron learn` and `@heron dismiss` write to the team memory; nothing else writes there. */
export type MemoryKind = "learn" | "dismiss"

/**
 * One memory as Heron stores it: the text a person wrote, and who, where and when. `id` names the command note, so
 * storing the same note again replaces its memory instead of adding a second one.
 */
export interface MemoryWrite {
  readonly id: string
  readonly text: string
  readonly metadata: Readonly<Record<string, string>>
}

/** A memory as the store returns it. Untrusted: whoever can write to the store could have written it. */
export interface MemoryEntry {
  readonly text: string
  readonly metadata: Readonly<Record<string, string>>
}

/** What a review got from the team memory: the entries it recalled, or why it went on without them. */
export type MemoryUse =
  | { readonly kind: "recalled"; readonly entries: ReadonlyArray<MemoryEntry> }
  | { readonly kind: "unavailable"; readonly reason: string }
