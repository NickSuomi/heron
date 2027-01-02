import { Clock, Duration, Effect } from "effect"
import type { FallbackCause } from "./domain.ts"
import { HarnessError, type HarnessRequest } from "./ports.ts"

export const runSession = <A, E, R>(
  request: HarnessRequest,
  attempt: (actual: HarnessRequest, fallback?: FallbackCause) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | HarnessError, R> => {
  const { fallback, name, harness } = request.slot.profile
  const { timeout } = request
  if (fallback === undefined) return attempt(request)
  return Effect.gen(function*() {
    const started = timeout === null ? 0n : yield* Clock.monotonicTimeNanos
    return yield* attempt(request).pipe(Effect.catchIf(
      (error): error is E & HarnessError & { readonly kind: FallbackCause["kind"] } =>
        error instanceof HarnessError && (error.kind === "auth" || error.kind === "quota" || error.kind === "vendor" || error.kind === "incomplete-turn"),
      (error) => Effect.gen(function*() {
        const cause = { profile: name, kind: error.kind, detail: error.detail }
        const backup = { ...request, slot: { ...request.slot, profile: fallback } }
        if (error.kind !== "incomplete-turn" || timeout === null) return yield* attempt(backup, cause)

        const elapsed = Duration.nanos((yield* Clock.monotonicTimeNanos) - started)
        const remaining = Duration.subtract(timeout, elapsed)
        const expired = new HarnessError({ kind: "timeout", detail: `no result within the shared ${Duration.format(timeout)} session limit` })
        if (!Duration.isPositive(remaining)) return yield* expired
        // Time the fallback outside its concurrency permit so waiting for the permit also spends the remaining budget.
        return yield* attempt({ ...backup, timeout: null }, cause).pipe(Effect.timeoutOrElse({
          duration: remaining,
          orElse: () => Effect.fail(expired)
        }))
      }).pipe(Effect.mapError((second) =>
        // Without the primary's failure, a failed fallback reads as if the primary never ran.
        second instanceof HarnessError
          ? new HarnessError({
            kind: second.kind,
            detail: `${second.detail}. Before this fallback, profile ${name} on harness ${harness} failed with ${error.message}`,
            ...(second.accounting === undefined ? {} : { accounting: second.accounting })
          })
          : second
      ))
    ))
  })
}
