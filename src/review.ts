import { Cause, Clock, Data, Duration, Effect, Exit, Option, Schema, Semaphore } from "effect"
import type { Config } from "./config.ts"
import {
  type Branch,
  type Comments,
  type Discussions,
  type Finding,
  type Gate,
  type HarnessAccounting,
  type MemoryEntry,
  type MemoryUse,
  type MrRef,
  type MrSnapshot,
  type Outcome,
  outputJsonSchema,
  type PatchCoverage,
  type Rereview,
  type Review,
  type ReviewPlan,
  reviewOutput,
  type Ruling,
  type SessionId,
  type SessionRecord,
  type Slot,
  type SubscriptionUse,
  synthesisOutput,
  type ThreadAction,
  type ThreadReport,
  type Usage,
  type UserId
} from "./domain.ts"
import { anchorAt, withinDiff } from "./diff.ts"
import { promptOverhead } from "./harness/promptText.ts"
import { withPatchPages } from "./patchPages.ts"
import {
  admits,
  applySynthesis,
  assignIds,
  carried,
  classify,
  dropDismissed,
  labelTransition,
  memoryQueries,
  planFor,
  publication,
  rereviewStart,
  skillsFor,
  threadable,
  threadActions,
  verdictOf
} from "./policy.ts"
import { Forge, Harness, HarnessError, Memory, type Noteable, type SourceCheckout } from "./ports.ts"
import { earlierText, findingsText, instructionsFor, preparePrompt, reviewPacket } from "./prompt.ts"
import { renderCleared, renderReport, renderThread } from "./report.ts"
import { runSession, sharesFallbackDeadline } from "./session.ts"

export class NotAdmitted extends Schema.TaggedError<NotAdmitted>()("NotAdmitted", {
  triggeredBy: Schema.NullOr(Schema.Number)
}) {
  override get message() {
    return this.triggeredBy === null
      ? "no triggering user given (--triggered-by or GITLAB_USER_ID) and admission.allowedTriggerUserIds is set"
      : `user ${this.triggeredBy} is not in admission.allowedTriggerUserIds`
  }
}

const noUsage: Usage = { inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningTokens: null, costUsd: null }

class SessionFailed extends Data.TaggedError("SessionFailed")<{
  readonly session: SessionId
  readonly reason: string
  readonly failure?: "missing-diff-pages"
}> {}

export interface ReviewRequest {
  readonly ref: MrRef
  readonly triggeredBy: UserId | null
  readonly publish: boolean
  /** Review the whole change even when an earlier note would allow a re-review of the newer commits only. */
  readonly full: boolean
}

export type NoteAction =
  | { readonly kind: "dry-run" }
  | { readonly kind: "created" | "updated" | "skipped"; readonly note: number }

export interface ReviewResult {
  readonly review: Review
  readonly body: string
  readonly note: NoteAction
  /** On a dry run, the thread writes a published run would make, none of them made. */
  readonly threads: ThreadReport
}

interface BranchResult {
  readonly summary: string
  readonly findings: ReadonlyArray<Finding>
  readonly rulings: ReadonlyArray<Ruling>
  readonly limitations: ReadonlyArray<string>
}

/** On a re-review the gates see only the new commits, and the last session of the plan rules on the earlier findings. */
const execute = Effect.fn("execute")(function*(
  config: Config,
  plan: ReviewPlan,
  snapshot: MrSnapshot,
  source: SourceCheckout,
  discussions: Discussions,
  rereview: Rereview | null,
  memory: MemoryUse | null
) {
  const harness = yield* Harness
  const permits = new Map<string, Semaphore.Semaphore>()
  for (const [key, h] of Object.entries(config.harnesses)) permits.set(key, yield* Semaphore.make(h.concurrency))
  const sessions: Array<SessionRecord> = []
  const warnings = new Set<string>()
  const packet = reviewPacket(snapshot, rereview, memory?.kind === "recalled" ? memory.entries : [])
  const earlier = rereview?.earlier ?? []
  const earlierSections = (adds: boolean) => rereview === null ? [] : [earlierText(rereview, adds)]
  const unitsFor = (slot: Slot) => skillsFor(slot, config.skills, snapshot.changes)
  const namesFor = (slot: Slot) => [...new Set(unitsFor(slot).map((unit) => unit.skill))]

  const run = <S extends Schema.ConstraintDecoder<unknown>>(slot: Slot, schema: S, sections: ReadonlyArray<string> = []) => {
    const instructions = instructionsFor(slot, config.policy, memory !== null, unitsFor(slot))
    const requireAll = slot.role === "reviewer" || slot.role === "gate"
    return runSession({
        slot,
        instructions,
        source,
        discussions,
        outputSchema: outputJsonSchema(schema),
        maxTurns: config.limits.maxTurns,
        timeout: config.limits.sessionTimeoutSeconds === null ? null : Duration.seconds(config.limits.sessionTimeoutSeconds)
      }, (actual, fallback) => Effect.suspend(() => {
        const withPrimaryFailure = (reason: string) => fallback !== undefined && sharesFallbackDeadline(fallback.kind)
          ? `${reason}. Before this fallback, profile ${fallback.profile} failed with ${fallback.kind}: ${fallback.detail}`
          : reason
        const prepared = preparePrompt(promptOverhead(config.harnesses[actual.slot.profile.harness]!.kind, actual), packet, sections, requireAll)
        if (!prepared.ok) return Effect.fail(new SessionFailed({ session: slot.id, reason: withPrimaryFailure(prepared.reason) }))
        return withPatchPages(actual.source, prepared, (tracked, coverage) => Effect.gen(function*() {
          const started = yield* Clock.currentTimeMillis
          let accounting: HarnessAccounting | undefined
          let refusedTools: ReadonlyArray<string> | undefined
          let patchCoverage: ReadonlyArray<PatchCoverage> | undefined
          return yield* Effect.gen(function*() {
            const result = yield* harness.run({ ...actual, prompt: prepared.prompt, source: tracked, onAccounting: (current) => { accounting = current } }).pipe(Effect.tapError((e) => Effect.sync(() => { accounting = e.accounting ?? accounting })))
            accounting = result
            refusedTools = result.refusedTools
            if (result.limitWarning !== undefined) warnings.add(result.limitWarning)
            patchCoverage = coverage()
            const missing = patchCoverage.filter((patch) => !patch.fetched).length
            if (requireAll && missing > 0) {
              return yield* new SessionFailed({
                session: slot.id,
                failure: "missing-diff-pages",
                reason: withPrimaryFailure(`Missing diff pages for ${missing} omitted ${missing === 1 ? "patch" : "patches"}. See REVIEW CHECKS`)
              })
            }
            return yield* Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(result.output).pipe(
              Effect.mapError((e) => new SessionFailed({ session: slot.id, reason: withPrimaryFailure(`output did not match its schema: ${e.message}`) }))
            )
          }).pipe(Effect.onExit((exit) => Effect.map(Clock.currentTimeMillis, (now) => {
            const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()
            const failure = Exit.isSuccess(exit) ? null
              : Option.isNone(error) ? "interrupted"
              : error.value instanceof HarnessError ? error.value.kind
              : error.value.failure ?? "invalid-output"
            const patches = patchCoverage ?? coverage()
            sessions.push({
              slot: actual.slot,
              reportedModel: accounting?.reportedModel ?? null,
              vendorSessionId: accounting?.vendorSessionId ?? null,
              usage: accounting?.usage ?? noUsage,
              toolCalls: accounting?.toolCalls ?? null,
              ...(accounting?.codexSubscription === undefined ? {} : { codexSubscription: accounting.codexSubscription }),
              durationMs: now - started,
              failure,
              ...(fallback === undefined ? {} : { fallback }),
              ...(refusedTools === undefined ? {} : { refusedTools }),
              ...(patches.length === 0 ? {} : { patchCoverage: patches })
            })
          })))
        }))
      }), config.harnesses, permits).pipe(Effect.mapError((error) => {
        if (error instanceof SessionFailed) return error
        if (error.kind === "timeout") {
          // The shared deadline interrupts a running fallback before returning the timeout.
          const index = sessions.findIndex((session) =>
            session.slot.id === slot.id && session.fallback !== undefined &&
            sharesFallbackDeadline(session.fallback.kind) && session.failure === "interrupted")
          if (index >= 0) sessions[index] = { ...sessions[index]!, failure: "timeout" }
        }
        return new SessionFailed({ session: slot.id, reason: error.message })
      }))
  }

  const rulingsOf = (inputs: ReadonlyArray<Finding>, out: Parameters<typeof applySynthesis>[1], slot: Slot): ReadonlyArray<Ruling> =>
    out.decisions.map((d) => ({ by: slot.id, finding: inputs.find((f) => f.id === d.id)!, ruling: d.ruling, reason: d.reason }))

  const synthesize = (inputs: ReadonlyArray<Finding>, out: Parameters<typeof applySynthesis>[1], slot: Slot) =>
    Effect.fromResult(applySynthesis(inputs, out, slot.id)).pipe(
      Effect.mapError((e) =>
        new SessionFailed({
          session: slot.id,
          reason: `decisions do not cover the findings exactly once (missing ${e.missing.join(", ") || "none"}; duplicated ${e.duplicated.join(", ") || "none"}; unknown ${e.unknown.join(", ") || "none"})`
        })
      )
    )

  const runBranch = (branch: Branch, last: boolean) =>
    Effect.gen(function*() {
      const outputs = yield* Effect.forEach(branch.gates, (slot) =>
        run(slot, reviewOutput(slot.gates, true, namesFor(slot))).pipe(Effect.map((out) => ({ slot, out }))), { concurrency: "unbounded" })
      const found = outputs.flatMap(({ out, slot }) => assignIds(slot.id, out.findings))
      const inputs = last ? [...found, ...earlier] : found
      const sup = branch.supervisor
      const sections = [findingsText("Gate findings", found), ...(last ? earlierSections(false) : [])]
      const out = yield* run(sup, synthesisOutput(sup.gates, "supervisor", namesFor(sup)), sections)
      return {
        summary: out.summary,
        findings: yield* synthesize(inputs, out, sup),
        rulings: rulingsOf(inputs, out, sup),
        limitations: [...outputs.flatMap(({ out }) => out.limitations), ...out.limitations]
      } satisfies BranchResult
    })

  const complete = Effect.gen(function*() {
    switch (plan.shape) {
      case "single": {
        const reviewer = plan.reviewer
        if (rereview === null) {
          const out = yield* run(reviewer, reviewOutput(reviewer.gates, false, namesFor(reviewer)))
          return { summary: out.summary, findings: assignIds(reviewer.id, out.findings), rulings: [], limitations: out.limitations }
        }
        const out = yield* run(reviewer, synthesisOutput(reviewer.gates, "supervisor", namesFor(reviewer)), earlierSections(true))
        return {
          summary: out.summary,
          findings: yield* synthesize(earlier, out, reviewer),
          rulings: rulingsOf(earlier, out, reviewer),
          limitations: out.limitations
        }
      }
      case "gated":
        return yield* runBranch(plan.branch, true)
      case "dual": {
        const [b1, b2] = yield* Effect.all([runBranch(plan.branches[0], false), runBranch(plan.branches[1], false)], { concurrency: "unbounded" })
        const found = [...b1.findings, ...b2.findings]
        const inputs = [...found, ...earlier]
        const judge = plan.judge
        const sections = [`## Branch 1 summary\n\n${b1.summary}`, `## Branch 2 summary\n\n${b2.summary}`, findingsText("Branch findings", found), ...earlierSections(false)]
        const out = yield* run(judge, synthesisOutput(judge.gates, "judge", namesFor(judge)), sections)
        return {
          summary: out.summary,
          findings: yield* synthesize(inputs, out, judge),
          rulings: [...b1.rulings, ...b2.rulings, ...rulingsOf(inputs, out, judge)],
          limitations: [...new Set([...b1.limitations, ...b2.limitations, ...out.limitations])]
        }
      }
    }
  })
  const outcome: Outcome = yield* complete.pipe(
    Effect.map((r): Outcome => ({ kind: "complete", ...r })),
    Effect.catchTag("SessionFailed", (e) => Effect.succeed<Outcome>({ kind: "incomplete", session: e.session, reason: e.reason }))
  )
  const skills = config.skills.flatMap((unit) => {
    const received = [...new Set(sessions.filter((s) => unitsFor(s.slot).includes(unit)).map((s) => s.slot.id))]
    return received.length === 0 ? [] : [{ unit, sessions: received }]
  })
  return { sessions, skills, outcome, warnings: [...warnings] }
})

/** `group/app#12` as a project path and an issue iid; null when the reference names no issue. */
const issueOf = (reference: string): Noteable | null => {
  const at = reference.lastIndexOf("#")
  const iid = Number(reference.slice(at + 1))
  return at > 0 && Number.isInteger(iid) && iid > 0 ? { kind: "issue", project: reference.slice(0, at), iid } : null
}

/**
 * The threads `read_discussions` serves, read once before any session: a session never reaches the forge, so the parent
 * reads for it. Only the merge request and the issues the snapshot links are read, and a list the forge refuses says why
 * instead of failing the review.
 */
export const readDiscussions = Effect.fn("readDiscussions")(function*(snapshot: MrSnapshot) {
  const forge = yield* Forge
  const read = (noteable: Noteable | null): Effect.Effect<Comments> =>
    noteable === null
      ? Effect.succeed({ kind: "unavailable", reason: "the reference names no issue" })
      : forge.discussions(noteable).pipe(
        Effect.match({
          onFailure: (e): Comments => ({ kind: "unavailable", reason: e.message }),
          onSuccess: (threads): Comments => ({ kind: "read", threads })
        })
      )
  const mergeRequest = yield* read({ kind: "merge_request", ref: snapshot.ref })
  const issues = yield* Effect.forEach(snapshot.issues, (i) => Effect.map(read(issueOf(i.reference)), (c) => [i.reference, c] as const))
  return { mergeRequest, issues: Object.fromEntries(issues) } satisfies Discussions
})

/** How long a review waits for the team memory before it goes on without it. */
export const MEMORY_TIMEOUT = Duration.seconds(10)
/** The most memories one packet carries. */
const MAX_MEMORIES = 30

/**
 * The team memory for this change, read once by the parent, as `read_discussions` is: no session reaches the store or its
 * key. Null when none is configured. A store that fails or is slow means a review without memory, never a failed one.
 */
export const recallMemory = Effect.fn("recallMemory")(function*(snapshot: MrSnapshot, gates: ReadonlyArray<Gate>) {
  const memory = yield* Effect.serviceOption(Memory)
  if (Option.isNone(memory)) return null
  const store = memory.value
  return yield* Effect.forEach(memoryQueries(snapshot, gates), store.recall, { concurrency: "unbounded" }).pipe(
    Effect.map((found): MemoryUse => {
      const seen = new Set<string>()
      const entries = found.flat().filter((e: MemoryEntry) => {
        const key = JSON.stringify([e.text, e.metadata["mergeRequest"] ?? "", e.metadata["note"] ?? ""])
        return seen.has(key) ? false : (seen.add(key), true)
      })
      return { kind: "recalled", entries: entries.slice(0, MAX_MEMORIES) }
    }),
    Effect.timeoutOrElse({
      duration: MEMORY_TIMEOUT,
      orElse: () => Effect.succeed<MemoryUse>({ kind: "unavailable", reason: `no answer within ${Duration.format(MEMORY_TIMEOUT)}` })
    }),
    Effect.catch((e) => Effect.succeed<MemoryUse>({ kind: "unavailable", reason: e.message }))
  )
})

const applyThread = (ref: MrRef, revision: MrSnapshot["revision"], action: ThreadAction) =>
  Effect.gen(function*() {
    const forge = yield* Forge
    switch (action.kind) {
      case "create":
        return yield* Effect.asVoid(forge.createThread(ref, revision, action.anchor, action.body))
      case "update":
        return yield* forge.updateThreadNote(ref, action.thread.id, action.thread.note, action.body)
      case "reopen":
        if (action.body !== null) yield* forge.updateThreadNote(ref, action.thread.id, action.thread.note, action.body)
        return yield* forge.resolveThread(ref, action.thread.id, false)
      case "resolve":
        yield* forge.replyToThread(ref, action.thread.id, renderCleared(revision.head))
        return yield* forge.resolveThread(ref, action.thread.id, true)
    }
  })

/**
 * The blocker threads of a review whose verdict describes the reviewed head; a BLOCKED or SUPERSEDED review leaves them
 * alone. Each write that fails is recorded and the rest still run: the note reports it and the next review retries it.
 */
const syncThreads = Effect.fn("syncThreads")(function*(review: Review, write: boolean) {
  const { outcome, snapshot } = review
  if (outcome.kind !== "complete" || review.verdict === "SUPERSEDED") return { results: [], unlisted: null } satisfies ThreadReport
  const forge = yield* Forge
  const listed = yield* Effect.result(forge.findThreads(snapshot.ref))
  if (listed._tag === "Failure") return { results: [], unlisted: listed.failure.message } satisfies ThreadReport
  const drafts = outcome.findings.filter(threadable).map((finding) => ({
    finding,
    body: renderThread(review, finding, false),
    anchor: anchorAt(snapshot.changes, finding.location),
    // A suggestion replaces only lines the author sees in the merge request diff.
    suggesting: finding.suggestion !== null && withinDiff(snapshot.changes, finding.location, finding.suggestion.lines)
      ? renderThread(review, finding, true)
      : null
  }))
  const actions = threadActions(snapshot.revision.head, drafts, listed.success)
  const results = yield* Effect.forEach(actions, (action) =>
    write
      ? applyThread(snapshot.ref, snapshot.revision, action).pipe(
        Effect.match({ onFailure: (e) => ({ action, failure: e.message }), onSuccess: () => ({ action, failure: null }) })
      )
      : Effect.succeed({ action, failure: null }))
  return { results, unlisted: null } satisfies ThreadReport
})

/** The one review pipeline; the CLI and the watcher both call it. */
export const reviewOnce = Effect.fn("reviewOnce")(function*(config: Config, request: ReviewRequest) {
  if (!admits(config.allowedTriggerUserIds, request.triggeredBy)) {
    return yield* new NotAdmitted({ triggeredBy: request.triggeredBy })
  }
  const forge = yield* Forge
  const { ref } = request
  const snapshot = yield* forge.snapshot(ref)
  const classification = classify(config, snapshot.changes)
  const plan = planFor(classification.lane)
  const head = snapshot.revision.head
  // A dry run reads the earlier note too, so it takes the same path as the published run would.
  // A full review starts from nothing an earlier note recorded.
  const resumable = request.full
    ? null
    : rereviewStart(yield* forge.findReport(ref), { digest: config.digest, lane: classification.lane, revision: snapshot.revision })
  // A forge that cannot compare the heads, for example because a force push removed the old one, means a full review.
  const rereview: Rereview | null = resumable === null ? null : yield* forge.delta(ref, resumable.from, head).pipe(
    Effect.map((changes) => changes === null ? null : { from: resumable.from, changes, earlier: carried(resumable.earlier, changes) }),
    Effect.orElseSucceed(() => null)
  )
  const dismissals = yield* forge.dismissals(ref)
  const base = { snapshot, classification, plan, configDigest: config.digest, rereview }

  const harness = yield* Harness
  // The subscription's windows around the sessions, so the report can show the review's share next to its cost.
  const reviewed = Effect.gen(function*() {
    const limits = harness.limits
    const before = limits === undefined ? null : yield* limits
    const discussions = yield* readDiscussions(snapshot)
    const memory = yield* recallMemory(snapshot, classification.lane.gates)
    const done = yield* Effect.scoped(
      Effect.flatMap(forge.checkout(ref, snapshot.revision), (source) => execute(config, plan, snapshot, source, discussions, rereview, memory))
    )
    const after = limits === undefined ? null : yield* limits
    const subscription: SubscriptionUse | null = before === null || after === null ? null : { before, after, warnings: done.warnings }
    // A person dismissed these in their threads; code drops them after the rulings, so no session can bring one back.
    const { dismissed, outcome } = dropDismissed(done.outcome, dismissals)
    const readings = done.sessions.flatMap((s) => s.codexSubscription ? [s.codexSubscription] : [])
    const first = readings.toSorted((a, b) => a.before.at - b.before.at)[0]?.before
    const last = readings.toSorted((a, b) => b.after.at - a.after.at)[0]?.after
    const codexSubscription: SubscriptionUse | null = first === undefined || last === undefined ? null : { before: first.windows, after: last.windows, warnings: [] }
    return { sessions: done.sessions, skills: done.skills, outcome, dismissed, subscription, codexSubscription, memory }
  })
  if (!request.publish) {
    const { dismissed, memory, outcome, sessions, skills, subscription, codexSubscription } = yield* reviewed
    const review: Review = { ...base, sessions, skills, outcome, dismissed, subscription, codexSubscription, memory, verdict: verdictOf(outcome), liveHead: null }
    const threads = yield* syncThreads(review, false)
    return { review, body: renderReport(review, threads), note: { kind: "dry-run" }, threads } satisfies ReviewResult
  }

  const labels = config.labels
  const before = yield* forge.live(ref)
  const start = labelTransition(labels, { kind: "running" }, before.labels)
  if (start.add.length > 0) yield* forge.updateLabels(ref, start)
  const clearRunning = labels.inProgress === null ? Effect.void : forge.updateLabels(ref, { add: [], remove: [labels.inProgress] }).pipe(Effect.ignore)

  return yield* Effect.gen(function*() {
    const { dismissed, memory, outcome, sessions, skills, subscription, codexSubscription } = yield* reviewed
    const live = yield* forge.live(ref)
    const moved = live.head !== head
    const review: Review = { ...base, sessions, skills, outcome, dismissed, subscription, codexSubscription, memory, verdict: moved ? "SUPERSEDED" : verdictOf(outcome), liveHead: moved ? live.head : null }
    // Threads go first so the note, the full record, can say what happened to them. A failed thread write never stops the note.
    const threads = yield* syncThreads(review, true)
    const body = renderReport(review, threads)
    const existing = yield* forge.findReport(ref)
    const plan = publication(existing, review.verdict, live.head)
    const note: NoteAction = plan.kind === "create"
      ? { kind: "created", note: yield* forge.createNote(ref, body) }
      : plan.kind === "update"
      ? yield* forge.updateNote(ref, plan.note, body).pipe(Effect.as({ kind: "updated", note: plan.note } as const))
      : { kind: "skipped", note: plan.note }
    const end = plan.kind === "skip"
      ? { add: [], remove: labels.inProgress !== null && live.labels.includes(labels.inProgress) ? [labels.inProgress] : [] }
      : labelTransition(labels, { kind: "done", verdict: review.verdict }, live.labels)
    if (end.add.length + end.remove.length > 0) yield* forge.updateLabels(ref, end)
    return { review, body, note, threads } satisfies ReviewResult
  }).pipe(Effect.onError(() => clearRunning))
})
