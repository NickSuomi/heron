import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import type { Env } from "../config.ts"
import { HarnessError, type HarnessRequest } from "../ports.ts"

/** Proxy and TLS variables a vendor CLI needs behind a corporate proxy; nothing else is inherited. */
const NETWORK_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]

/** Builds a child environment from an explicit allowlist; `GITLAB_TOKEN` can never appear because it is never listed. */
export const childEnv = (env: Env, names: ReadonlyArray<string>): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const name of [...names, ...NETWORK_VARS]) {
    const value = env[name]
    if (value !== undefined && value !== "") out[name] = value
  }
  return out
}

/** Every secret value in the allowlisted env, for scrubbing vendor text before it lands in a HarnessError. */
export const redactor = (env: Env, secretNames: ReadonlyArray<string>, minLength = 8): ((text: string) => string) => {
  const values = [...new Set(secretNames.map((name) => env[name]).filter((value): value is string =>
    value !== undefined && value.length >= minLength))]
  if (values.length === 0) return (text) => text
  const pattern = new RegExp(values.sort((a, b) => b.length - a.length).map((value) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
  return (text) => text.replace(pattern, "[redacted]")
}

export const clip = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max)}...` : text)

/** A private temporary directory, removed when the scope closes. */
export const tempDir = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "heron-"))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }))
)

export interface ProcessOutput {
  readonly stdout: string
  readonly stderr: string
  /** Trailing stderr, when requested. A line cut by the capture limit is discarded. */
  readonly stderrTail?: string
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

export interface ProcessRun extends ProcessOutput {
  readonly events: ReadonlyArray<unknown>
  /** Non-JSON stdout lines, in order. */
  readonly text: ReadonlyArray<string>
}

export interface ProcessSpec {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env: Record<string, string>
  readonly cwd: string
  readonly stdin: string
  readonly keepStderrTail?: boolean
  readonly onProcessSignal?: HarnessRequest["onProcessSignal"]
}

const STDERR_CAP = 16 * 1024

/**
 * Runs a vendor CLI to completion. The child leads its own process group, so interruption (the session timeout in
 * `makeHarness`) kills it together with the MCP server it started.
 */
export const runProcess = (spec: ProcessSpec, onStdout?: (chunk: string, stop: () => void) => void) =>
  Effect.callback<ProcessOutput, HarnessError>((resume, signal) => {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true
    })
    const killGroup = () => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        // The group is already gone.
      }
    }
    signal.addEventListener("abort", killGroup)
    let stdout = ""
    let stderr = ""
    let tail = ""
    let tailTruncated = false
    let closed = false
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk
      onStdout?.(chunk, killGroup)
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < STDERR_CAP) stderr += chunk
      if (spec.keepStderrTail) {
        tailTruncated ||= tail.length + chunk.length > STDERR_CAP
        tail = (tail + chunk).slice(-STDERR_CAP)
      }
    })
    child.stdin.on("error", () => {})
    child.stdin.end(spec.stdin)
    child.on("error", (e: NodeJS.ErrnoException) =>
      resume(Effect.fail(new HarnessError({ kind: "vendor", detail: e.code === "ENOENT" ? `${spec.command} not found on PATH` : `cannot start ${spec.command}` }))))
    child.on("close", (code, signalName) => {
      closed = true
      if (signalName !== null) spec.onProcessSignal?.(signalName)
      signal.removeEventListener("abort", killGroup)
      killGroup()
      if (tailTruncated) {
        // The first retained line may start in the middle of a secret.
        const newline = tail.indexOf("\n")
        tail = (newline === -1 ? "" : tail.slice(newline + 1)) || "[error output truncated]"
      }
      resume(Effect.succeed({ stdout, stderr, code, signal: signalName, ...(spec.keepStderrTail ? { stderrTail: tail } : {}) }))
    })
    return Effect.promise(() => new Promise<void>((resolve) => {
      if (closed) resolve()
      else child.once("close", () => resolve())
    }))
  })

/** Runs a vendor CLI that prints JSON lines on stdout. */
export const runJsonLines = (spec: ProcessSpec, stopOnEvent?: (event: unknown) => boolean) =>
  Effect.suspend(() => {
    const events: Array<unknown> = []
    const text: Array<string> = []
    let pending = ""
    const accept = (line: string, stop?: () => void) => {
      if (line.trim() === "") return
      let event: unknown
      try {
        event = JSON.parse(line)
      } catch {
        text.push(line)
        return
      }
      events.push(event)
      if (stopOnEvent?.(event)) stop?.()
    }
    return runProcess(spec, (chunk, stop) => {
      const lines = (pending + chunk).split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) accept(line, stop)
    }).pipe(
      Effect.ensuring(Effect.sync(() => accept(pending))),
      Effect.map((out): ProcessRun => ({ ...out, events, text }))
    )
  })

export const isRecord = (u: unknown): u is Record<string, unknown> => typeof u === "object" && u !== null && !Array.isArray(u)
export const num = (u: unknown): number | null => (typeof u === "number" && Number.isFinite(u) ? u : null)
export const str = (u: unknown): string | null => (typeof u === "string" ? u : null)
