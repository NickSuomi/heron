import { Clock, Duration, Effect, type Semaphore } from "effect"
import type { Config } from "./config.ts"
import type { FallbackCause } from "./domain.ts"
import { HarnessError, type HarnessRequest } from "./ports.ts"

export const sharesFallbackDeadline = (kind: HarnessError["kind"]) => kind === "incomplete-turn" || kind === "input-too-large"

/** The attempt builds its prompt after it learns which backend and profile it will use. */
type SessionRequest = Omit<HarnessRequest, "prompt">

export const runSession = <A, E, R>(
  request: SessionRequest,
  attempt: (actual: SessionRequest, fallback?: FallbackCause) => Effect.Effect<A, E, R>,
  harnesses: Config["harnesses"],
  permits?: ReadonlyMap<string, Semaphore.Semaphore>
): Effect.Effect<A, E | HarnessError, R> => {
  const { fallback, name, harness } = request.slot.profile
  const { timeout } = request
  const withPermit = <B, X, Y>(actual: SessionRequest, effect: Effect.Effect<B, X, Y>) =>
    permits === undefined ? effect : permits.get(actual.slot.profile.harness)!.withPermit(effect)
  if (fallback === undefined) return withPermit(request, attempt(request))

  const first = withPermit(request, Effect.gen(function*() {
    const started = timeout === null ? 0n : yield* Clock.monotonicTimeNanos
    return yield* attempt(request).pipe(Effect.mapError((error) => ({ error, started })))
  }))
  return first.pipe(Effect.catch(({ error, started }): Effect.Effect<A, E | HarnessError, R> => {
    if (!(error instanceof HarnessError)) return Effect.fail(error)
    if (error.kind === "input-too-large") {
      // Codex checks the prompt length before selecting a model or contacting a provider.
      if (harnesses[fallback.harness]?.kind === "codex-cli") return Effect.fail(error)
    } else if (error.kind !== "auth" && error.kind !== "quota" && error.kind !== "vendor" && error.kind !== "incomplete-turn") {
      return Effect.fail(error)
    }
    const cause = { profile: name, kind: error.kind, detail: error.detail }
    const backup = { ...request, slot: { ...request.slot, profile: fallback } }
    return Effect.gen(function*() {
      if (!sharesFallbackDeadline(error.kind) || timeout === null) return yield* withPermit(backup, attempt(backup, cause))

      const elapsed = Duration.nanos((yield* Clock.monotonicTimeNanos) - started)
      const remaining = Duration.subtract(timeout, elapsed)
      let processSignal: NodeJS.Signals | undefined
      const expire = () => Effect.fail(new HarnessError({
        kind: "timeout",
        detail: `no result within the shared ${Duration.format(timeout)} session limit${processSignal === undefined ? "" : ` (process ended with ${processSignal})`}`
      }))
      if (!Duration.isPositive(remaining)) return yield* expire()
      // The fallback spends its remaining budget while waiting for the permit and while running.
      return yield* withPermit(backup, attempt({
        ...backup,
        timeout: null,
        onProcessSignal: (signal) => {
          processSignal = signal
          backup.onProcessSignal?.(signal)
        }
      }, cause)).pipe(Effect.timeoutOrElse({ duration: remaining, orElse: expire }))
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
  }))
}
