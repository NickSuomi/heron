import { Duration, Effect, Layer } from "effect"
import type { Config, Env, HarnessConfig } from "../config.ts"
import type { HarnessAccounting } from "../domain.ts"
import { Harness, HarnessError, type HarnessRequest, type HarnessResult, type HarnessShape } from "../ports.ts"
import { aiSdk, OPENROUTER_CREDENTIALS, openRouterBinding } from "./aiSdk.ts"
import { CLAUDE_CREDENTIALS, claudeCli } from "./claudeCli.ts"
import { CODEX_CREDENTIALS, codexCli } from "./codexCli.ts"
import { defaultMcpLauncher, type Launcher } from "./mcpSource.ts"
import { readSubscription } from "./subscription.ts"

export { runMcpSource } from "./mcpSource.ts"

/** The variables each harness kind accepts as its credential; any one of them is enough. */
export const harnessCredentials: Readonly<Record<HarnessConfig["kind"], ReadonlyArray<string>>> = {
  "claude-cli": CLAUDE_CREDENTIALS,
  "codex-cli": CODEX_CREDENTIALS,
  "ai-sdk": OPENROUTER_CREDENTIALS
}

export interface HarnessOptions {
  readonly env: Env
  /** How a CLI harness starts `heron mcp-source`; defaults to this Node binary running the Heron CLI entry. */
  readonly mcpLauncher?: Launcher
}

type Run = (request: HarnessRequest) => Effect.Effect<HarnessResult, HarnessError>

const adapter = (config: HarnessConfig, options: HarnessOptions): Run => {
  const mcp = options.mcpLauncher ?? defaultMcpLauncher()
  switch (config.kind) {
    case "claude-cli":
      return claudeCli({ command: config.command ?? "claude", env: options.env, mcp })
    case "codex-cli":
      return codexCli({ command: config.command ?? "codex", env: options.env, mcp })
    case "ai-sdk": {
      const binding = openRouterBinding(options.env, config.baseUrl)
      return binding instanceof HarnessError ? () => Effect.fail(binding) : aiSdk(binding)
    }
  }
}

/**
 * Dispatches each request to the adapter of its profile's harness key. This is the one owner of the optional session
 * timeout: adapters do not time themselves out, and interruption makes each one stop its vendor work.
 */
export const makeHarness = (harnesses: Config["harnesses"], options: HarnessOptions): HarnessShape => {
  const adapters = new Map(Object.entries(harnesses).map(([key, config]) => [key, adapter(config, options)]))
  // Only a Claude subscription token has usage windows to read; an API key is billed per token instead.
  const token = options.env["CLAUDE_CODE_OAUTH_TOKEN"] ?? ""
  const onSubscription = token !== "" && Object.values(harnesses).some((h) => h.kind === "claude-cli")
  return {
    ...(onSubscription ? { limits: readSubscription(token) } : {}),
    run: (request) => {
      const run = adapters.get(request.slot.profile.harness)
      if (run === undefined) return Effect.fail(new HarnessError({ kind: "vendor", detail: `no harness configured under "${request.slot.profile.harness}"` }))
      let accounting: HarnessAccounting | undefined
      let processSignal: NodeJS.Signals | undefined
      const invoked = run({
        ...request,
        onAccounting: (current) => {
          accounting = current
          request.onAccounting?.(current)
        },
        onProcessSignal: (signal) => {
          processSignal = signal
          request.onProcessSignal?.(signal)
        }
      })
      const timeout = request.timeout
      return timeout === null
        ? invoked
        : invoked.pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => Effect.fail(new HarnessError({
              kind: "timeout",
              detail: `no result within ${Duration.format(timeout)}${processSignal === undefined ? "" : ` (process ended with ${processSignal})`}`,
              ...(accounting === undefined ? {} : { accounting })
            }))
          })
        )
    }
  }
}

export const HarnessLive = (config: Pick<Config, "harnesses">, options: HarnessOptions) =>
  Layer.succeed(Harness)(makeHarness(config.harnesses, options))
