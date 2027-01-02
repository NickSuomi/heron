import { Schema } from "effect"
import type { Config } from "./config.ts"
import {
  Dismissal,
  type Finding,
  Fingerprint,
  type LocatedFinding,
  type Marker,
  type MemoryUse,
  type PatchCoverage,
  PriorReview,
  type Review,
  type RulingKind,
  Sha,
  type SubscriptionUse,
  type ThreadReport,
  type Verdict
} from "./domain.ts"
import { EARLIER, fingerprintOf, gateStatuses, slotsOf } from "./policy.ts"

const slugs: Readonly<Record<Verdict, string>> = {
  "PASS": "pass",
  "CHANGES REQUESTED": "changes-requested",
  "BLOCKED": "blocked",
  "SUPERSEDED": "superseded"
}
const verdictOfSlug = new Map(Object.entries(slugs).map(([v, s]) => [s, v as Verdict]))

export const printMarker = (m: Marker): string =>
  `<!-- heron:v1 mr=${m.iid} head=${m.head} config=${m.configDigest} verdict=${slugs[m.verdict]} -->`

const markerPattern = /<!-- heron:v1 mr=(\d+) head=([0-9a-f]{40}) config=([0-9a-f]{64}) verdict=([a-z-]+) -->/
const isSha = Schema.is(Sha)

export const parseMarker = (body: string): Marker | null => {
  const m = markerPattern.exec(body)
  if (m === null) return null
  const [, iid, head, configDigest, slug] = m
  const verdict = verdictOfSlug.get(slug!)
  return verdict === undefined || !isSha(head) ? null : { iid: Number(iid), head, configDigest: configDigest!, verdict }
}

/*
 * A finished review writes what the next run needs as the note's last line: base64url JSON in an HTML comment. The
 * alphabet has no `>`, so the payload cannot close the comment or start markdown. Model text can reach the note source
 * unescaped only inside a code span, which never holds a line break and never comes last, so only Heron writes that line.
 */
const printPrior = (p: PriorReview): string => `<!-- heron:prior v1 ${Buffer.from(JSON.stringify(p)).toString("base64url")} -->`

const priorPattern = /\n<!-- heron:prior v1 ([A-Za-z0-9_-]+) -->\n$/
const decodePrior = Schema.decodeUnknownOption(Schema.fromJsonString(PriorReview), { onExcessProperty: "error" })

export const parsePrior = (body: string): PriorReview | null => {
  const m = priorPattern.exec(body)
  if (m === null) return null
  const decoded = decodePrior(Buffer.from(m[1]!, "base64url").toString("utf8"))
  return decoded._tag === "Some" ? decoded.value : null
}

/*
 * A blocker's thread starts with its fingerprint: base64url JSON in an HTML comment, as the note's last line holds the
 * earlier findings. Heron reads it only from the first line of a first note, and every such note starts with Heron's own
 * text, so model text cannot write it.
 */
const printFingerprint = (f: Fingerprint): string => `<!-- heron:thread v1 ${Buffer.from(JSON.stringify(f)).toString("base64url")} -->`

const fingerprintPattern = /^<!-- heron:thread v1 ([A-Za-z0-9_-]+) -->\n/
const decodeFingerprint = Schema.decodeUnknownOption(Schema.fromJsonString(Fingerprint), { onExcessProperty: "error" })

export const parseFingerprint = (body: string): Fingerprint | null => {
  const m = fingerprintPattern.exec(body)
  if (m === null) return null
  const decoded = decodeFingerprint(Buffer.from(m[1]!, "base64url").toString("utf8"))
  return decoded._tag === "Some" ? decoded.value : null
}

/*
 * Model- and vendor-written text never reaches the note as markdown. Heron reads it into a small structure of its own
 * (paragraphs, bullet items from lines that start with `- ` or `* `, and backtick code spans within one line), drops
 * `**` emphasis markers, and writes the structure back out using only markdown that Heron builds.
 *
 * Plain text: every ASCII punctuation character is backslash-escaped, so no code span, fence, emphasis, link, image,
 * heading, list, quote, table, HTML or entity can open and no line can start with the `/` of a quick action. Each escaped
 * character is also followed by a word joiner (U+2060), which renders as nothing but breaks every sigil-based GitLab
 * reference, mention and autolink pattern, cross-project forms included (a bare commit hash has no sigil and may still
 * link); the joiner goes after the escaped character because a backslash escapes only the character right after it.
 *
 * Code spans: CommonMark shows code-span content literally, and GitLab's reference filters skip text inside `code`
 * elements, so the content is written unescaped. Heron's fence is one backtick longer than any run in the content, so the
 * content cannot close it. A paragraph line that would start with a fence gets a leading joiner, so the note does not
 * depend on CommonMark refusing a fence whose info string holds a backtick. The escaped text around a span ends in a
 * joiner, so no backslash can escape Heron's opening fence.
 */
const plainLine = (line: string): string => line.replace(/[!-/:-@[-`{-~]/g, (c) => `\\${c}\u2060`)

/** Heron's code span. Newlines become spaces; padding keeps a leading or trailing backtick or space inside the span. */
const code = (text: string): string => {
  const flat = text.replace(/\s+/g, " ")
  const fence = "`".repeat(Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length)) + 1)
  return /^[` ]|[` ]$/.test(flat) ? `${fence} ${flat} ${fence}` : `${fence}${flat}${fence}`
}

interface Span {
  readonly code: boolean
  readonly text: string
}
type Line = ReadonlyArray<Span>
/** A paragraph of lines, or a bullet list of one-line items. */
interface Block {
  readonly list: boolean
  readonly lines: ReadonlyArray<Line>
}

/** A backtick run, then content, then a run of exactly the same length, as CommonMark pairs them. */
const codeSpan = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g

const spansOf = (line: string): Line => {
  const out: Array<Span> = []
  const text = (t: string) => {
    const kept = t.replace(/\*\*+/g, "")
    if (kept !== "") out.push({ code: false, text: kept })
  }
  let from = 0
  for (const m of line.matchAll(codeSpan)) {
    const content = m[2]!.trim()
    if (content === "") continue
    text(line.slice(from, m.index))
    out.push({ code: true, text: content })
    from = m.index + m[0].length
  }
  text(line.slice(from))
  return out.some((s) => s.text.trim() !== "") ? out : []
}

const blocksOf = (s: string): ReadonlyArray<Block> =>
  s.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/).flatMap((paragraph) => {
    const out: Array<{ list: boolean; lines: Array<Line> }> = []
    for (const raw of paragraph.split("\n")) {
      const item = /^[-*][ \t]+(.*)$/.exec(raw.trim())
      const line = spansOf(item === null ? raw.trim() : item[1]!)
      if (line.length === 0) continue
      const last = out.at(-1)
      if (last?.list === (item !== null)) last.lines.push(line)
      else out.push({ list: item !== null, lines: [line] })
    }
    return out
  })

const lineText = (line: Line): string => line.map((s) => s.code ? code(s.text) : plainLine(s.text)).join("").trim()

/** A paragraph line; one that would start with a fence starts with a joiner instead. */
const paragraphLine = (line: Line): string => {
  const text = lineText(line)
  return text.startsWith("`") ? `\u2060${text}` : text
}

const markdown = (blocks: ReadonlyArray<Block>): string =>
  blocks.map((b) => b.list ? b.lines.map((l) => `- ${lineText(l)}`).join("\n") : b.lines.map(paragraphLine).join("  \n")).join("\n\n")

/** Model text that renders mid-line, where a line break would end the construct around it. */
const inline = (s: string): string => lineText(spansOf(s.replace(/\s+/g, " ").trim()))

/** Model text in a link label, where a code span could not hold a `]`. */
const cell = (s: string): string => plainLine(s.replace(/\s+/g, " ").trim())

/** Model text in a table cell. GFM splits a row on every unescaped `|`, code spans included, so those are escaped. */
const tableCell = (s: string): string =>
  spansOf(s.replace(/\s+/g, " ").trim()).map((span) => span.code ? code(span.text).replace(/\|/g, "\\|") : plainLine(span.text)).join("").trim()

/** One line from several, with a space between them and neighbouring text spans merged, so a sentence end is visible. */
const joined = (lines: ReadonlyArray<Line>): Line =>
  lines.flatMap((l, i) => i === 0 ? l : [{ code: false, text: " " }, ...l]).reduce<Array<Span>>((out, s) => {
    const last = out.at(-1)
    return last !== undefined && !last.code && !s.code ? [...out.slice(0, -1), { code: false, text: last.text + s.text }] : [...out, s]
  }, [])

const sentencesOf = (line: Line): ReadonlyArray<Line> => {
  const out: Array<Array<Span>> = [[]]
  for (const s of line) {
    const pieces = s.code ? [s.text] : s.text.split(/(?<=[.!?])\s+/)
    pieces.forEach((text, i) => {
      if (i > 0) out.push([])
      if (text !== "") out.at(-1)!.push({ code: s.code, text })
    })
  }
  return out.filter((l) => l.length > 0)
}

/** The note shows at most this many sentences of the summary; the rest goes under REVIEW CHECKS. */
const leadSentences = 2

const splitSummary = (summary: string): { readonly lead: Line; readonly rest: ReadonlyArray<Block> } => {
  const [first, ...more] = blocksOf(summary)
  if (first === undefined || first.list) return { lead: [], rest: first === undefined ? [] : [first, ...more] }
  const sentences = sentencesOf(joined(first.lines))
  const overflow = sentences.slice(leadSentences)
  return {
    lead: joined(sentences.slice(0, leadSentences)),
    rest: [...(overflow.length === 0 ? [] : [{ list: false, lines: [joined(overflow)] }]), ...more]
  }
}

const short = (sha: string) => sha.slice(0, 8)

const actionLine = (blockers: number, advisories: number): string =>
  blockers > 0
    ? `Before merge, fix ${blockers === 1 ? "the blocker" : `the ${blockers} blockers`} below.`
    : `Nothing blocks merging.${advisories === 0 ? "" : advisories === 1 ? " The advisory is optional." : ` The ${advisories} advisories are optional.`}`

const location = (review: Review, f: Finding): string => {
  if (f.location === null) return ""
  const { path, line } = f.location
  const segment = (p: string) => encodeURIComponent(p).replace(/\(/g, "%28").replace(/\)/g, "%29")
  const url = `${review.snapshot.projectWebUrl}/-/blob/${review.snapshot.revision.head}/${path.split("/").map(segment).join("/")}`
  return line === null
    ? ` ([${cell(path)}](${url}), on a line the newer commits changed)`
    : ` ([${cell(`${path}:${line}`)}](${url}#L${line}))`
}

const findingItem = (review: Review, f: Finding): string => {
  const body = markdown(blocksOf(f.body))
  return `- ${code(f.gate)} ${inline(f.title)}${location(review, f)}${body === "" ? "" : `  \n${body.replace(/^/gm, "  ")}`}${review.skills.length === 0 ? "" : `  \n  ${appliedLine(f)}`}`
}

const appliedLine = (f: Finding): string =>
  `Skills applied: ${f.applied.length === 0 ? "none" : f.applied.map((a) => `${code(a.skill)}: ${inline(a.rule)}`).join("; ")}`

const rulingText: Readonly<Record<RulingKind, string>> = { "keep": "kept", "keep as advisory": "kept as advisory", "drop": "dropped" }

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const total = (xs: ReadonlyArray<number | null>): number | null =>
  xs.every((x) => x === null) ? null : xs.reduce<number>((a, x) => a + (x ?? 0), 0)

const tokens = (n: number | null) => n === null ? "n/a" : n.toLocaleString("en-US")

/**
 * The review's share of the subscription: the change in each usage window between the readings before and after it.
 * Vendors report whole percent, and every session on the account counts, so the report calls it an estimate.
 */
const subscriptionLines = (vendor: "Claude" | "Codex", s: SubscriptionUse | null): ReadonlyArray<string> => {
  if (s === null) return []
  const { after, before } = s
  const share = "failure" in before || "failure" in after
    ? [`${vendor} subscription share unknown: the usage reading failed (${inline("failure" in before ? before.failure : "failure" in after ? after.failure : "")}).`]
    : [
      `${vendor} subscription: ${
        after.flatMap((a) => {
          const b = before.find((w) => w.window === a.window)
          if (b === undefined) return []
          const now = Math.round(a.percent)
          return b.resetsAt !== a.resetsAt
            ? [`the ${a.window} window reset during the review (now ${now}%)`]
            : [`+${Math.max(0, now - Math.round(b.percent))}% of the ${a.window} window (now ${now}%)`]
        }).join(", ") || "no usage window reported"
      }. An estimate: ${vendor} reports whole percent, and other sessions on the account count too.`
    ]
  return [...share, ...s.warnings.map((w) => `Claude Code warned: ${inline(w)}.`)]
}

/** How many blocker threads the review opened, updated, reopened and resolved; empty when it touched none. */
const threadLine = (threads: ThreadReport): ReadonlyArray<string> => {
  if (threads.unlisted !== null) return [`Blocker threads left as they were: Heron could not list the discussions. ${inline(threads.unlisted)}`]
  const done = threads.results.filter((r) => r.failure === null)
  const counted = ([["create", "opened"], ["update", "updated"], ["reopen", "reopened"], ["resolve", "resolved"]] as const).flatMap(([kind, word]) => {
    const n = done.filter((r) => r.action.kind === kind).length
    return n === 0 ? [] : [`${n} ${word}`]
  })
  const failed = threads.results.length - done.length
  const parts = [...counted, ...(failed === 0 ? [] : [`${failed} failed, to be retried by the next review`])]
  return parts.length === 0 ? [] : [`Blocker threads on the diff: ${parts.join(", ")}.`]
}

/** One line on what the team memory gave the review; none when no team memory is configured. */
const memoryLine = (memory: MemoryUse | null): ReadonlyArray<string> =>
  memory === null
    ? []
    : memory.kind === "unavailable"
    ? ["", `Team memory unavailable, so this review ran without it: ${inline(memory.reason)}.`]
    : ["", `Team memory: ${count(memory.entries.length, "entry", "entries")} recalled for this change.`]

const details = (title: string, body: ReadonlyArray<string>): string =>
  `<details>\n<summary>${title}</summary>\n\n${body.join("\n")}\n\n</details>`

/** Escape whitespace before rendering so a Markdown code span cannot collapse distinct Git paths. */
const patchPath = (path: string): string =>
  code(/\s/u.test(path) ? JSON.stringify(path).replace(/\s/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) : path)

const patchCoverageLines = (patches: ReadonlyArray<PatchCoverage>): ReadonlyArray<string> =>
  patches.map((p) => `- ${p.fetched ? "All diff pages fetched" : "Missing diff pages"} for ${patchPath(p.path)} (${tokens(p.characters)} characters).`)

/** Said once in every report, so no session lists it as a limitation. */
export const SCOPE_LINE = "Heron reviews by reading the source and target branches. It does not run tests, the app, a browser or a device."

const noThreads: ThreadReport = { results: [], unlisted: null }

export const renderReport = (review: Review, threads: ThreadReport = noThreads): string => {
  const { outcome, sessions, snapshot, verdict } = review
  const head = snapshot.revision.head
  const lane = review.classification.lane
  const where = `head ${code(short(head))} · lane ${code(lane.name)}`
  const moved = review.liveHead === null
    ? []
    : ["", `The source branch moved to ${code(short(review.liveHead))} during the review. These results describe ${code(short(head))} only.`]
  const range = review.rereview === null ? "" : `Re-review of ${code(`${short(review.rereview.from)}..${short(head)}`)}`
  const earlier = review.rereview?.earlier.length ?? 0
  const lines: Array<string> = [
    printMarker({ iid: snapshot.ref.iid, head, configDigest: review.configDigest, verdict }),
    `## Heron review: ${verdict}`,
    ""
  ]
  const checks: Array<string> = [
    "| Gate | Status |",
    "| --- | --- |",
    ...gateStatuses(lane.gates, outcome).map(([g, s]) => `| ${g} | ${s} |`)
  ]
  if (outcome.kind === "incomplete") {
    lines.push(where, ...moved, ...(range === "" ? [] : ["", `${range} with ${earlier} earlier findings to rule on.`]))
    lines.push("", `The review could not finish: session ${code(outcome.session)} failed. ${inline(outcome.reason)}`)
  } else {
    const blockers = outcome.findings.filter((f) => f.severity === "blocker")
    const advisories = outcome.findings.filter((f) => f.severity === "advisory")
    const { lead, rest } = splitSummary(outcome.summary)
    lines.push(`${count(blockers.length, "blocker", "blockers")} · ${count(advisories.length, "advisory", "advisories")} · ${where}`, ...moved)
    if (range !== "") lines.push("", `${range}: ${outcome.findings.filter((f) => f.origin === EARLIER).length} of ${earlier} earlier findings carried.`)
    lines.push(...threadLine(threads).flatMap((l) => ["", l]))
    if (lead.length > 0) lines.push("", paragraphLine(lead))
    // The one line a reader acts on comes from the kept findings, the same source as the verdict, so the two agree.
    if (verdict === "PASS" || verdict === "CHANGES REQUESTED") lines.push("", actionLine(blockers.length, advisories.length))
    if (blockers.length > 0) lines.push("", "### Blockers", "", ...blockers.map((f) => findingItem(review, f)))
    if (advisories.length > 0) {
      lines.push("", details(count(advisories.length, "advisory", "advisories"), advisories.map((f) => findingItem(review, f))))
    }
    if (outcome.rulings.length > 0) {
      checks.push(
        "",
        "| By | Finding | Ruling | Reason |",
        "| --- | --- | --- | --- |",
        ...outcome.rulings.map((r) =>
          `| ${code(r.by)} | ${code(r.finding.id)} ${tableCell(r.finding.title)} | ${rulingText[r.ruling]} | ${tableCell(r.reason)} |`
        )
      )
    }
    if (rest.length > 0) checks.push("", "Summary, continued:", "", markdown(rest))
    if (review.dismissed.length > 0) {
      checks.push(
        "",
        "Dismissed in their threads, so the verdict leaves them out:",
        "",
        ...review.dismissed.map(({ dismissal, finding }) =>
          `- ${code(finding.gate)} ${inline(finding.title)} in ${code(finding.location.path)}, by ${code(dismissal.by)}: ${inline(dismissal.reason)}`
        )
      )
    }
    const limitations = [...new Set(outcome.limitations)]
    if (limitations.length > 0) checks.push("", "Not checked:", "", ...limitations.map((l) => `- ${inline(l)}`))
  }
  for (const session of sessions) {
    if (session.patchCoverage === undefined) continue
    checks.push("", `Patches omitted from the prompt for ${code(session.slot.id)} (profile ${code(session.slot.profile.name)}).`, "", ...patchCoverageLines(session.patchCoverage))
  }
  const matched = review.classification.matched
  checks.push(
    "",
    SCOPE_LINE,
    "",
    matched.length === 0
      ? `No classification rule matched; the default lane ${code(lane.name)} applied.`
      : `Rules matched: ${matched.map((m) => `${code(m.rule)} (${count(m.paths.length, "path", "paths")})`).join(", ")}.`,
    `Plan: ${review.plan.shape}, ${slotsOf(review.plan).length} sessions. Config digest ${code(review.configDigest.slice(0, 12))}.`,
    ...memoryLine(review.memory)
  )
  const costs = sessions.map((s) => s.usage.costUsd).filter((c) => c !== null)
  const cost = costs.length === 0
    ? "no vendor-reported cost"
    : `$${costs.reduce((a, c) => a + c, 0).toFixed(2)} vendor-reported cost${
      costs.length < sessions.length ? ` (${costs.length} of ${sessions.length} sessions reported one)` : ""
    }`
  lines.push(
    "",
    details("REVIEW CHECKS", checks),
    ...(review.skills.length === 0 ? [] : ["", details("PINNED SKILLS", [
      "| Unit | Skill | Source | SHA-256 | Sessions |",
      "| --- | --- | --- | --- | --- |",
      ...review.skills.map(({ unit, sessions }) => {
        const { source } = unit
        const range = source.lines === undefined ? null : /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(source.lines)
        const anchor = range === null || (range[2] !== undefined && BigInt(range[1]!) > BigInt(range[2]))
          ? ""
          : `#L${range[1]}${range[2] === undefined ? "" : `-L${range[2]}`}`
        const path = source.path.split("/").map((p) => encodeURIComponent(p)).join("/")
        const url = `${source.repository.replace(/\/+$/, "")}/blob/${source.commit}/${path}${anchor}`
          .replace(/[()<>\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
        const lines = source.lines === undefined || anchor !== "" ? "" : ` ${cell(source.lines)}`
        return `| ${code(unit.id)} | ${cell(unit.skill)} | [${cell(source.path)}](${url})${lines} | ${code(unit.sha256.slice(0, 12))} | ${sessions.map(code).join(", ")} |`
      })
    ])]),
    "",
    details("AGENT PROVENANCE", [
      "| Session | Profile | Model | Effort | Tokens in / out | Cost | Duration | Result |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...sessions.map((s) =>
        `| ${code(s.slot.id)} | ${code(s.slot.profile.name)} | ${cell(s.reportedModel ?? s.slot.profile.model)} (${cell(s.slot.profile.harness)}) | ${cell(s.slot.profile.effort)} | ${
          tokens(s.usage.inputTokens)
        } / ${tokens(s.usage.outputTokens)} | ${s.usage.costUsd === null ? "n/a" : `$${s.usage.costUsd.toFixed(4)}`} | ${(s.durationMs / 1000).toFixed(1)} s | ${s.failure === null ? "ok" : cell(s.failure)}${s.fallback === undefined ? "" : `; ${cell(`fell back from ${s.fallback.profile}: ${s.fallback.kind} ${s.fallback.detail}`)}`}${
          s.refusedTools === undefined ? "" : `; ${cell(`refused calls to tools never offered: ${s.refusedTools.join(", ")}`)}`
        } |`
      ),
      "",
      `Totals: ${tokens(total(sessions.map((s) => s.usage.inputTokens)))} / ${tokens(total(sessions.map((s) => s.usage.outputTokens)))} tokens in / out, ${
        tokens(total(sessions.map((s) => s.toolCalls)))
      } tool calls, ${cost}.`,
      ...[...subscriptionLines("Claude", review.subscription), ...subscriptionLines("Codex", review.codexSubscription)].flatMap((l) => ["", l])
    ])
  )
  if (outcome.kind === "complete") {
    const findings = outcome.findings.map(({ applied, body, gate, location, severity, suggestion, title }) => ({
      gate, severity, location, title, body, suggestion,
      ...(review.skills.length === 0 && applied.length === 0 ? {} : { applied })
    }))
    lines.push("", printPrior({ base: snapshot.revision.base, start: snapshot.revision.start, lane: lane.name, findings }))
  }
  return lines.join("\n") + "\n"
}

/*
 * A suggestion is code, so it never goes through the escaping above. Heron writes it as a fenced code block whose fence
 * is a backtick run longer than any in the text, so no line of the text can close it; CommonMark shows a code block's
 * content literally, GitLab's reference filters skip `pre` and `code`, and GitLab reads quick actions only from
 * paragraphs outside code blocks. Heron writes the info string, and the lines before and after the block are its own.
 */
const suggestionBlock = (f: LocatedFinding): ReadonlyArray<string> => {
  const { line } = f.location
  if (f.suggestion === null || line === null) return []
  const { lines, replacement } = f.suggestion
  const text = replacement.replace(/\r\n?/g, "\n").replace(/\n$/, "")
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  const range = lines === 1 ? `line ${line}` : `lines ${line} to ${line + lines - 1}`
  return [
    "",
    `Suggested fix for ${range}, confirmed by the review. Heron does not run tests: review it before you apply it.`,
    "",
    `${fence}suggestion:-0+${lines - 1}`,
    ...(text === "" ? [] : [text]),
    fence
  ]
}

/**
 * The first note of a blocker's thread: the fingerprint, the blocker as the note shows it, and what Heron does with the
 * thread. With `suggest`, a confirmed suggestion follows the blocker; only a thread on the finding's line may carry one.
 */
export const renderThread = (review: Review, f: LocatedFinding, suggest: boolean): string => {
  const body = markdown(blocksOf(f.body))
  return [
    printFingerprint(fingerprintOf(f)),
    `**Heron blocker** ${code(f.gate)} ${inline(f.title)}${location(review, f)}`,
    ...(body === "" ? [] : ["", body]),
    ...(review.skills.length === 0 ? [] : ["", appliedLine(f)]),
    ...(suggest ? suggestionBlock(f) : []),
    "",
    `Kept by the review of ${code(short(review.snapshot.revision.head))}. Heron updates this thread while a review keeps the blocker and resolves it when one no longer does.`
  ].join("\n") + "\n"
}

/** Heron's reply in a thread whose blocker the review at `head` no longer keeps. */
export const renderCleared = (head: Sha): string => `No longer a blocker at ${code(short(head))}.\n`

/** A GitLab username as a mention; a name outside GitLab's username characters is shown as code, which mentions no one. */
const mention = (username: string): string => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(username) ? `@${username}` : code(username)

/*
 * Heron's replies to commands end with a hidden record where a later poll or review needs one, as the report note ends with
 * its earlier findings: an HTML comment on the last line, read only from notes the bot wrote. Every reply starts and ends
 * with Heron's own text, and user or model text reaches it only through the renderer above, so no one else can write it.
 */
const printDismissal = (d: Dismissal): string => `<!-- heron:dismissed v1 ${Buffer.from(JSON.stringify(d)).toString("base64url")} -->`
const dismissalPattern = /\n<!-- heron:dismissed v1 ([A-Za-z0-9_-]+) -->\n$/
const decodeDismissal = Schema.decodeUnknownOption(Schema.fromJsonString(Dismissal), { onExcessProperty: "error" })

export const parseDismissal = (body: string): Dismissal | null => {
  const m = dismissalPattern.exec(body)
  if (m === null) return null
  const decoded = decodeDismissal(Buffer.from(m[1]!, "base64url").toString("utf8"))
  return decoded._tag === "Some" ? decoded.value : null
}

const deniedPattern = /\n<!-- heron:denied v1 user=(\d+) -->\n$/

/** The user a denial reply told that they may not command Heron; null for any other note. */
export const parseDenied = (body: string): number | null => {
  const m = deniedPattern.exec(body)
  return m === null ? null : Number(m[1])
}

/** Said once per user and merge request; the record lets later polls stay silent. */
export const renderDenied = (user: number): string => `Only maintainers can run Heron.\n\n<!-- heron:denied v1 user=${user} -->\n`

/** The reply in a blocker thread that a person dismissed; its record makes later reviews drop the finding. */
export const renderDismissed = (d: Dismissal): string =>
  `Dismissed by ${mention(d.by)}: ${inline(d.reason)}\n\nLater reviews leave this finding out and list it under REVIEW CHECKS.\n${printDismissal(d)}\n`

export const DISMISS_WHERE = "`@heron dismiss <reason>` works only as a reply in a Heron blocker thread, the discussion Heron opens on the diff for each blocker.\n"

export const DISMISS_REASON = "Give a reason: `@heron dismiss <reason>`, in the first line of the reply.\n"

export const HELP = [
  "Heron answers these commands in the first line of a comment on this merge request:",
  "",
  "- `@heron review`: review the merge request at its head, only the new commits when Heron safely can.",
  "- `@heron full review`: review the whole merge request again.",
  "- `@heron resolve`: resolve every open thread Heron started here.",
  "- `@heron dismiss <reason>`: in a Heron blocker thread, dismiss that blocker so later reviews leave it out. With a team memory, the reason is stored there too.",
  "- `@heron learn <rule>`: store a rule in the team memory, which later reviews of this project read.",
  "- `@heron configuration`: show the active configuration.",
  "- `@heron help`: show this list.",
  "",
  "Anything else after `@heron` is a question. Heron answers it in the same thread from the code at the head. Only the users in the allow list can run Heron; a poll picks commands up within minutes and marks each one it takes with :eyes:.",
  ""
].join("\n")

const limitText = (n: number | null, unit: string) => n === null ? `no ${unit} limit` : `${n} ${unit}${n === 1 ? "" : "s"}`

/** The config a poll runs with, from the resolved config only; nothing comes from the environment. */
export const renderConfiguration = (config: Config): string => {
  const profiles = new Map(
    config.lanes.flatMap((l) => {
      switch (l.shape) {
        case "single":
          return [l.reviewer]
        case "gated":
          return [l.branch.gate, l.branch.supervisor]
        case "dual":
          return [...l.branches.flatMap((b) => [b.gate, b.supervisor]), l.judge]
      }
    }).map((p) => [p.name, p])
  )
  const lanes = config.lanes.map((l) => `${code(l.name)} (${l.shape}: ${l.gates.map((g) => code(g.name)).join(", ")})`)
  const rules = config.rules.map((r) => `${code(r.id)} (${r.when} of ${r.paths.map(code).join(", ")}) selects ${code(r.lane.name)}`)
  return [
    `Heron's active configuration, digest ${code(config.digest.slice(0, 12))}:`,
    "",
    `- Lanes, least to most strict: ${lanes.join(", ")}. Default ${code(config.defaultLane.name)}.`,
    `- Rules: ${rules.length === 0 ? "none" : rules.join("; ")}.`,
    `- Profiles: ${[...profiles.values()].map((p) => `${code(p.name)} runs ${code(p.model)} on ${code(p.harness)} (${config.harnesses[p.harness]?.kind ?? "unknown"}) at effort ${code(p.effort)}`).join("; ")}.`,
    `- Limits per session: ${limitText(config.limits.maxTurns, "turn")}, ${config.limits.sessionTimeoutSeconds === null ? "no time limit" : `${config.limits.sessionTimeoutSeconds} s`}.`,
    `- Poll: ${config.poll.concurrency} merge requests at once.`,
    ...(config.skills.length === 0 ? [] : [`- Skills: ${config.skills.length} pinned units.`]),
    ...(config.memory === null ? [] : [`- Team memory: Hindsight bank ${code(config.memory.bank)}.`]),
    ""
  ].join("\n")
}

/** The answer to a question, as model text through the renderer, then Heron's own last line. */
export const renderAnswer = (head: Sha, answer: string, patchCoverage: ReadonlyArray<PatchCoverage> = []): string => {
  const body = markdown(blocksOf(answer))
  const coverage = patchCoverage.length === 0 ? "" : `\n\n${patchCoverageLines(patchCoverage).join("\n")}`
  return `${body === "" ? "Heron has no answer." : body}${coverage}\n\nHeron's answer from the code at ${code(short(head))}. Heron reads the code and runs nothing.\n`
}

export const renderReviewed = (verdict: Verdict, head: Sha, report: string | null): string =>
  `Review of ${code(short(head))} finished: ${verdict}.${report === null ? "" : ` [Report](${report})`}\n`

export const renderResolvedThread = (by: string): string => `Resolved at the request of ${mention(by)}.\n`

export const renderResolveDone = (resolved: number, failed: number): string =>
  `${resolved === 0 && failed === 0 ? "No open Heron thread to resolve." : `Resolved ${count(resolved, "Heron thread", "Heron threads")}.`}${
    failed === 0 ? "" : ` ${count(failed, "thread", "threads")} could not be resolved.`
  }\n`

export const renderFailed = (command: string, reason: string): string => `Heron could not run ${code(command)}: ${inline(reason)}\n`

export const LEARN_RULE = "Give a rule: `@heron learn <rule>`. The rule may go on over the next lines.\n"

export const NO_MEMORY = "Heron has no team memory configured, so it stored nothing.\n"

/** The reply to `@heron learn` and the extra reply to `@heron dismiss`: what went into the memory, or that nothing did. */
export const renderStored = (kind: "rule" | "reason", bank: string, text: string, failure: string | null): string =>
  failure === null
    ? `Stored this ${kind} in the team memory ${code(bank)}, which later reviews read:\n\n${markdown(blocksOf(text)).replace(/^/gm, "> ")}\n`
    : `Heron could not store the ${kind} in the team memory ${code(bank)}: ${inline(failure)}. Comment again to retry.\n`
