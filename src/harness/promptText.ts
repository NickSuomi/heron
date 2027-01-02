import type { HarnessConfig } from "../config.ts"
import { type HarnessRequest, TREE_REFS } from "../ports.ts"

type Instructions = Pick<HarnessRequest, "instructions" | "source">

export const claudeSystemPrompt = ({ instructions, source }: Instructions): string =>
  [
    instructions,
    "",
    "## Native file tools",
    "Read, Grep and Glob work on three read-only trees. Use these absolute paths with them:",
    ...TREE_REFS.map((r) => `- ${r}: \`${source.trees[r]}\``),
    "The Heron tools (`mcp__heron__*`) read the same commits; pass `ref` to them instead of a path.",
    "Heron tool names in the review instructions and tool descriptions are shorthand. Call their registered Claude names with the `mcp__heron__` prefix. For example, call `mcp__heron__read_file` when the text says `read_file`. Bare `read_file` is unavailable."
  ].join("\n")

export const codexStdin = ({ instructions, prompt }: Pick<HarnessRequest, "instructions" | "prompt">): string =>
  `${instructions}\n\n${prompt}`

/** Everything the adapter sends as prompt text apart from the packet. Claude and the SDK send separate fields. */
export const promptOverhead = (kind: HarnessConfig["kind"], request: Instructions): number => {
  switch (kind) {
    case "claude-cli": return claudeSystemPrompt(request).length
    case "codex-cli": return codexStdin({ instructions: request.instructions, prompt: "" }).length
    case "ai-sdk": return request.instructions.length
  }
}
