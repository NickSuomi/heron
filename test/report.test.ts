import { describe, expect, it } from "@effect/vitest"
import { type Gate, type GateName, outputJsonSchema, reviewOutput, type SessionId, synthesisOutput } from "../src/domain.ts"
import { parseMarker, parsePrior, printMarker, renderReport } from "../src/report.ts"
import { sha } from "./fakes.ts"
import { sampleOutcome, sampleReview } from "./report-sample.ts"

it("renders an omitted path distinctly from a literal filename that spells its escaped representation", () => {
  const patchCoverage = [
    { path: "one word", characters: 10, fetched: false },
    { path: '"one\\u0020word"', characters: 10, fetched: false }
  ]
  const body = renderReport({ ...sampleReview, sessions: [{ ...sampleReview.sessions[0]!, patchCoverage }] })
  const paths = body.split("\n").filter((line) => line.startsWith("- Missing diff pages for "))
  expect(paths).toHaveLength(2)
  expect(new Set(paths).size).toBe(2)
})

describe("marker", () => {
  it("round-trips through a note body", () => {
    const marker = { iid: 42, head: sha("a"), configDigest: "f".repeat(64), verdict: "CHANGES REQUESTED" as const }
    const body = `${printMarker(marker)}\n## Heron review: CHANGES REQUESTED\n`
    expect(printMarker(marker)).toBe(`<!-- heron:v1 mr=42 head=${"a".repeat(40)} config=${"f".repeat(64)} verdict=changes-requested -->`)
    expect(parseMarker(body)).toEqual(marker)
  })

  it("ignores notes without a well-formed marker", () => {
    expect(parseMarker("plain comment")).toBe(null)
    expect(parseMarker(`<!-- heron:v1 mr=1 head=${"a".repeat(40)} config=${"f".repeat(64)} verdict=maybe -->`)).toBe(null)
  })
})

describe("earlier findings in the note", () => {
  const body = renderReport(sampleReview)
  const kept = sampleOutcome.findings.map(({ body, gate, location, severity, suggestion, title }) => ({ gate, severity, location, title, body, suggestion }))

  it("round-trips the kept findings, the merge base, the target tip and the lane", () => {
    expect(parsePrior(body)).toEqual({ base: sha("b"), start: sha("b"), lane: "standard", findings: kept })
  })

  it("is written only for a review that finished", () => {
    const blocked = renderReport({ ...sampleReview, verdict: "BLOCKED", outcome: { kind: "incomplete", session: "supervisor" as SessionId, reason: "quota" } })
    expect([parseMarker(blocked)?.verdict, parsePrior(blocked)]).toEqual(["BLOCKED", null])
  })

  it("is read only from the note's last line", () => {
    const last = body.trimEnd().split("\n").at(-1)!
    expect([parsePrior(`${body}a later line\n`), parsePrior(`${last}\n${body.replace(last, "")}`)]).toEqual([null, null])
  })

  it("ignores a damaged or foreign payload", () => {
    const payload = (json: string) => `${body.replace(/<!-- heron:prior [^\n]*\n$/, "")}<!-- heron:prior v1 ${Buffer.from(json).toString("base64url")} -->\n`
    expect([
      parsePrior(body.replace(/(<!-- heron:prior v1 )(.)/, "$1*")),
      parsePrior(payload("not json")),
      parsePrior(payload(JSON.stringify({ base: sha("b"), start: sha("b"), lane: "standard", findings: [{ gate: "design" }] }))),
      parsePrior(payload(JSON.stringify({ base: "b", start: sha("b"), lane: "standard", findings: [] }))),
      parsePrior(payload(JSON.stringify({ base: sha("b"), start: sha("b"), lane: "standard", findings: [], extra: 1 })))
    ]).toEqual([null, null, null, null, null])
  })
})

const gates: readonly [Gate, ...Array<Gate>] = [
  { name: "design" as GateName, instructions: "" },
  { name: "correctness" as GateName, instructions: "" }
]

const allowed = new Set([
  "type", "properties", "required", "additionalProperties", "items", "enum", "anyOf", "const", "description", "title",
  "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems", "$ref", "$defs"
])

/** OpenAI strict structured output: every key required, no optional keys, closed objects, no lookaround patterns. */
const strictViolations = (node: unknown, at = "$"): Array<string> => {
  if (typeof node !== "object" || node === null) return []
  if (Array.isArray(node)) return node.flatMap((n, i) => strictViolations(n, `${at}[${i}]`))
  const o = node as Record<string, unknown>
  const out = Object.keys(o).filter((k) => !allowed.has(k) && !at.endsWith(".properties")).map((k) => `${at}: keyword ${k}`)
  if (o["type"] === "object") {
    const keys = Object.keys((o["properties"] ?? {}) as object).sort()
    if (o["additionalProperties"] !== false) out.push(`${at}: additionalProperties must be false`)
    if (JSON.stringify([...(o["required"] as Array<string> ?? [])].sort()) !== JSON.stringify(keys)) out.push(`${at}: not every key required`)
  }
  if (typeof o["pattern"] === "string" && /\(\?<?[=!]/.test(o["pattern"])) out.push(`${at}: lookaround in pattern`)
  return [...out, ...Object.entries(o).flatMap(([k, v]) => strictViolations(v, `${at}.${k}`))]
}

describe("model output schemas", () => {
  it("obey strict structured-output rules", () => {
    const emitted = {
      reviewer: outputJsonSchema(reviewOutput(gates, false)),
      gate: outputJsonSchema(reviewOutput(gates, true)),
      supervisor: outputJsonSchema(synthesisOutput(gates, "supervisor")),
      judge: outputJsonSchema(synthesisOutput(gates, "judge"))
    }
    expect(Object.entries(emitted).flatMap(([role, s]) => strictViolations(s, role))).toEqual([])
    expect(Object.keys((emitted.judge["properties"] ?? {}) as object)).toEqual(["summary", "decisions", "limitations"])
    expect(Object.keys((emitted.supervisor["properties"] ?? {}) as object)).toEqual(["summary", "decisions", "added", "limitations"])
  })

  it("let only a gate propose a suggestion of a few lines, and every ruling session confirm one", () => {
    const text = (schema: Parameters<typeof outputJsonSchema>[0]) => JSON.stringify(outputJsonSchema(schema))
    expect([
      text(reviewOutput(gates, true)).includes(`"suggestion":{"anyOf":[{"type":"object","properties":{"lines":{"type":"integer","minimum":1,"maximum":5,`),
      text(reviewOutput(gates, false)).includes("suggestion"),
      text(synthesisOutput(gates, "supervisor")).includes(`"suggestion"`),
      text(synthesisOutput(gates, "supervisor")).includes(`"confirmSuggestion":{"type":"boolean"`),
      text(synthesisOutput(gates, "judge")).includes(`"confirmSuggestion":{"type":"boolean"`)
    ]).toEqual([true, false, false, true, true])
  })

  it("let a ruling session keep, downgrade or drop a finding, but never raise one to blocker", () => {
    const supervisor = outputJsonSchema(synthesisOutput(gates, "supervisor"))
    expect(JSON.stringify(supervisor)).toContain(`"enum":["keep","keep as advisory","drop"]`)
    expect(JSON.stringify(supervisor)).not.toContain("keep as blocker")
  })

  it("detects a violation when a key is optional", () => {
    expect(strictViolations({ type: "object", properties: { a: { type: "string" } }, required: [], additionalProperties: false })).toEqual([
      "$: not every key required"
    ])
  })
})
