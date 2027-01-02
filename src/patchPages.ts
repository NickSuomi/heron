import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { PatchCoverage } from "./domain.ts"
import { tempDir } from "./harness/process.ts"
import type { SourceCheckout } from "./ports.ts"
import type { PreparedPrompt } from "./prompt.ts"

interface PatchPage {
  readonly path: string
  readonly oldPath: string | null
  readonly offset: number
  readonly end: number
  readonly total: number
}

/** Both in-process and Model Context Protocol tools record pages in the attempt's private directory. */
export const recordPatchPage = (journal: string, page: PatchPage): void => {
  appendFileSync(journal, `${JSON.stringify(page)}\n`, { mode: 0o600 })
}

const readPages = (journal: string): ReadonlyArray<PatchPage> => {
  try {
    return readFileSync(journal, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as PatchPage)
  } catch {
    // An absent or unreadable journal cannot prove that any patch was fetched.
    return []
  }
}

const complete = (pages: Array<PatchPage>): boolean => {
  const total = pages[0]?.total
  if (total === undefined || total === 0) return false
  let end = 0
  for (const page of pages.sort((a, b) => a.offset - b.offset)) {
    if (page.offset > end || page.total !== total) return false
    end = Math.max(end, page.end)
  }
  return end === total
}

/** Give each attempt its own journal, so retries and parallel sessions cannot share coverage. */
export const withPatchPages = <A, E, R>(
  source: SourceCheckout,
  prompt: Extract<PreparedPrompt, { ok: true }>,
  run: (source: SourceCheckout, coverage: () => ReadonlyArray<PatchCoverage>) => Effect.Effect<A, E, R>
) =>
  prompt.omitted.length === 0
    ? run(source, () => [])
    : Effect.scoped(Effect.flatMap(tempDir, (dir) => {
      const journal = join(dir, "patch-pages.jsonl")
      return run({ ...source, patchPages: { journal, previous: prompt.previous } }, () => {
        const pages = readPages(journal)
        const byPath = Map.groupBy(pages, ({ path, oldPath }) => JSON.stringify([path, oldPath]))
        return prompt.omitted.map(({ path, oldPath, characters }) => ({
          path,
          characters,
          fetched: complete(byPath.get(JSON.stringify([path, oldPath])) ?? [])
        }))
      })
    }))
