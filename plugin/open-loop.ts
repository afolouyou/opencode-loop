import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/** Append-only diagnostics, because plugin console output does not reach the server log. */
const debugLogPath = () =>
  join(
    process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? homedir(), ".local", "state"),
    "opencode",
    "openloop.log",
  )

const debugLog = async (event: string, data?: Record<string, unknown>) => {
  try {
    const path = debugLogPath()
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${JSON.stringify({ time: new Date().toISOString(), event, ...data })}\n`)
  } catch {
    // Diagnostics must never break the loop.
  }
}

/**
 * OpenLoop Plugin for OpenCode V2
 *
 * A self-referential loop plugin that keeps the AI working on a task
 * until completion. Inspired by the Ralph Wiggum technique.
 *
 * Usage:
 *   /loop "Your task description" --max-iterations 20 --completion-promise "DONE"
 *   /loop-status
 *   /loop-resume
 *   /cancel-loop
 */

interface LoopState {
  active: boolean
  paused: boolean
  sessionId: string
  prompt: string
  iteration: number
  maxIterations: number
  completionPromise: string
  startedAt: string
  updatedAt: string
  lastError?: string
  /** Hash of the working tree at the previous idle, used to detect stagnation. */
  lastFingerprint?: string
  stalledIterations: number
  /** Consecutive no-change iterations before pausing. 0 disables the check. */
  stallLimit: number
  /** Directory whose git state is fingerprinted (usually the worktree being edited). */
  workingDirectory: string
}

interface TextBuffer {
  /** Keyed by `${messageID}:${ordinal}`, in arrival order. */
  parts: Map<string, string>
}

const DEFAULT_COMPLETION_PROMISE = "DONE"
const DEFAULT_MAX_ITERATIONS = 0 // 0 = unlimited
const DEFAULT_STALL_LIMIT = 2 // 0 = disabled
const GIT_TIMEOUT_MS = 5_000

const storageKey = (sessionID: string) => `openloop.state.${sessionID}`

const truncate = (text: string, max: number) =>
  text.length > max ? `${text.substring(0, max)}...` : text

const promiseRegex = /<promise>\s*([\s\S]*?)\s*<\/promise>/gi

const containsPromise = (text: string, promise: string) => {
  for (const match of text.matchAll(promiseRegex)) {
    if (match[1].trim() === promise) return true
  }
  return false
}

const separator = "═══════════════════════════════════════════════════════════"

const header = (title: string) => ["", separator, title, separator, ""].join("\n")

const loopPrompt = (state: LoopState) =>
  [
    "",
    separator,
    `🔄 OpenLoop - Iteration ${state.iteration}${state.maxIterations > 0 ? ` / ${state.maxIterations}` : ""}`,
    separator,
    "",
    `COMPLETION: Output <promise>${state.completionPromise}</promise> when the task is TRULY complete.`,
    "",
    "RULES:",
    "  • Only output the promise when the statement is 100% true",
    "  • Do NOT lie to exit the loop",
    "  • Your previous work is in the files - build on it",
    "  • Check git status/diff to see what changed",
    "",
    separator,
    "",
    state.prompt,
  ].join("\n")

/**
 * Cheap fingerprint of the working tree plus HEAD, so committing an iteration
 * still counts as progress. Returns undefined outside a git repository (or
 * when git is unavailable), in which case stagnation checks are skipped.
 */
const gitFingerprint = async (directory: string): Promise<string | undefined> => {
  const options = { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }
  try {
    const status = await execFileAsync("git", ["-C", directory, "status", "--porcelain"], options)
    let head = ""
    let diff = ""
    try {
      head = (await execFileAsync("git", ["-C", directory, "rev-parse", "HEAD"], options)).stdout
      diff = (await execFileAsync("git", ["-C", directory, "diff", "HEAD"], options)).stdout
    } catch {
      // Repository without commits yet: status alone is enough.
    }
    return createHash("sha1")
      .update(head)
      .update("\0")
      .update(status.stdout)
      .update("\0")
      .update(diff)
      .digest("hex")
  } catch {
    return undefined
  }
}

export default Plugin.define({
  id: "open-loop",
  async setup(ctx) {
    const inFlight = new Set<string>()
    const lastIdleAt = new Map<string, number>()
    const textBuffers = new Map<string, TextBuffer>()

    type StorageValue = Parameters<typeof ctx.storage.set>[1]
    const asStorage = (state: LoopState) => state as unknown as StorageValue

    const readState = async (sessionID: string): Promise<LoopState | undefined> =>
      (await ctx.storage.get(storageKey(sessionID))) as unknown as LoopState | undefined

    const writeState = async (state: LoopState) => {
      state.updatedAt = new Date().toISOString()
      await ctx.storage.set(storageKey(state.sessionId), asStorage(state))
    }

    const clearState = async (sessionID: string) => {
      textBuffers.delete(sessionID)
      await ctx.storage.remove(storageKey(sessionID))
    }

    const recordText = (sessionID: string, messageID: string, ordinal: number, text: string) => {
      const buffer = textBuffers.get(sessionID) ?? { parts: new Map<string, string>() }
      buffer.parts.set(`${messageID}:${ordinal}`, text)
      textBuffers.set(sessionID, buffer)
    }

    // All assistant text of the current turn, across tool-call rounds.
    const latestText = (sessionID: string) => {
      const buffer = textBuffers.get(sessionID)
      if (!buffer) return ""
      return [...buffer.parts.values()].join("\n")
    }

    /**
     * Background subagents run in child sessions. While a child is busy, the
     * parent may be idle: re-sending the prompt then would duplicate work.
     */
    const hasBusyChildren = async (sessionID: string): Promise<boolean> => {
      let cursor: string | undefined
      for (let page = 0; page < 5; page++) {
        const result = await ctx.session.list({ parentID: sessionID, limit: 100, cursor })
        for (const child of result.data) {
          if (child.time.archived !== undefined) continue
          const busy = (child.time.busy ?? 0) > (child.time.idle ?? 0)
          if (busy && child.outcome === undefined) return true
        }
        cursor = result.cursor.next ?? undefined
        if (!cursor) break
      }
      return false
    }

    const ownsSession = async (sessionID: string): Promise<boolean | undefined> => {
      try {
        const info = await ctx.session.get({ sessionID })
        return String(info.location.directory) === String(ctx.location.directory)
      } catch (error) {
        await debugLog("owner.error", { sessionID, error: String(error) })
        return undefined
      }
    }

    const handleIdle = async (sessionID: string) => {
      // session.idle and session.status(idle) can describe the same transition.
      const now = Date.now()
      if (now - (lastIdleAt.get(sessionID) ?? 0) < 2_000) {
        await debugLog("idle.skip", { sessionID, reason: "cooldown" })
        return
      }
      lastIdleAt.set(sessionID, now)

      // Events are broadcast to every plugin instance (one per location):
      // only the instance owning the session's location may act.
      const owns = await ownsSession(sessionID)
      if (owns !== true) {
        await debugLog("idle.skip", { sessionID, reason: owns === false ? "not-owner" : "owner-unknown" })
        return
      }

      if (inFlight.has(sessionID)) {
        await debugLog("idle.skip", { sessionID, reason: "already-in-flight" })
        return
      }
      inFlight.add(sessionID)
      try {
        const state = await readState(sessionID)
        const text = latestText(sessionID)
        textBuffers.delete(sessionID)
        await debugLog("idle.begin", {
          sessionID,
          hasState: !!state,
          active: state?.active,
          paused: state?.paused,
          iteration: state?.iteration,
          textLength: text.length,
        })
        if (!state?.active || state.paused) return

        // Completion detection: only assistant text of this session is buffered.
        if (containsPromise(text, state.completionPromise)) {
          await debugLog("idle.complete", { sessionID, iteration: state.iteration })
          console.log(
            `\n✅ OpenLoop: Completion detected! <promise>${state.completionPromise}</promise> ` +
              `after ${state.iteration} iteration(s).`,
          )
          await clearState(sessionID)
          return
        }

        if (state.maxIterations > 0 && state.iteration >= state.maxIterations) {
          state.paused = true
          state.lastError = `Max iterations (${state.maxIterations}) reached`
          await writeState(state)
          await debugLog("idle.pause", { sessionID, reason: "max-iterations", iteration: state.iteration })
          console.log(`\n🛑 OpenLoop: max iterations (${state.maxIterations}) reached. Loop paused.`)
          return
        }

        // Wait for background subagents instead of re-sending the prompt.
        try {
          if (await hasBusyChildren(sessionID)) {
            await debugLog("idle.wait", { sessionID, reason: "busy-subagent" })
            console.log(`\n⏳ OpenLoop: subagent still running in ${sessionID}; waiting.`)
            return
          }
        } catch (error) {
          await debugLog("children.error", { sessionID, error: String(error) })
          console.error(`\n⚠️ OpenLoop: could not check child sessions:`, error)
        }

        // Stagnation detection: pause when the working tree stops changing.
        const stallLimit = state.stallLimit ?? DEFAULT_STALL_LIMIT
        const workingDirectory = state.workingDirectory ?? String(ctx.location.directory)
        if (stallLimit > 0) {
          const fingerprint = await gitFingerprint(workingDirectory)
          await debugLog("idle.fingerprint", {
            sessionID,
            workingDirectory,
            hasFingerprint: !!fingerprint,
            same: fingerprint !== undefined && state.lastFingerprint === fingerprint,
            stalled: state.stalledIterations,
            stallLimit,
          })
          if (fingerprint) {
            if (state.lastFingerprint === fingerprint) {
              state.stalledIterations++
            } else {
              state.stalledIterations = 0
              state.lastFingerprint = fingerprint
            }
            if (state.stalledIterations >= stallLimit) {
              state.paused = true
              state.lastError = `No changes detected in ${workingDirectory} for ${state.stalledIterations} consecutive iterations`
              await writeState(state)
              await debugLog("idle.pause", { sessionID, reason: "stalled", iteration: state.iteration })
              console.log(`\n🛑 OpenLoop: no progress detected. Loop paused in ${sessionID}.`)
              return
            }
          }
        }

        state.iteration++
        state.lastError = undefined
        await writeState(state)
        await debugLog("idle.resend", { sessionID, iteration: state.iteration })
        console.log(`\n🔄 OpenLoop: starting iteration ${state.iteration} in ${sessionID}...`)

        try {
          await ctx.session.prompt({ sessionID, text: loopPrompt(state) })
        } catch (error) {
          state.lastError = error instanceof Error ? error.message : String(error)
          await writeState(state)
          await debugLog("prompt.error", { sessionID, error: state.lastError })
          console.error(`\n❌ OpenLoop: failed to send prompt:`, error)
        }
      } catch (error) {
        await debugLog("idle.error", { sessionID, error: String(error) })
        console.error(`\n❌ OpenLoop: error while handling idle for ${sessionID}:`, error)
      } finally {
        inFlight.delete(sessionID)
      }
    }

    // Subscribe to the public event stream.
    const controller = new AbortController()
    await debugLog("setup.loaded", {
      directory: String(ctx.location.directory),
      plugin: "open-loop",
      version: ctx.app.version,
    })
    void (async () => {
      await debugLog("stream.open")
      const seenTypes = new Set<string>()
      for await (const event of ctx.event.subscribe({
        types: [
          "session.text.ended",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.idle",
          "session.status",
        ],
        signal: controller.signal,
      })) {
        if (!seenTypes.has(event.type)) {
          seenTypes.add(event.type)
          await debugLog("event.type", { type: event.type })
        }
        if (event.type === "session.text.ended") {
          const { sessionID, assistantMessageID, ordinal, text } = event.data
          recordText(sessionID, assistantMessageID, ordinal, text)
          await debugLog("event.text.ended", { sessionID, assistantMessageID, ordinal, length: text.length })
        } else if (event.type === "session.execution.succeeded") {
          await debugLog("event.execution.succeeded", { sessionID: event.data.sessionID })
          await handleIdle(event.data.sessionID)
        } else if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
          await debugLog("event.execution.ended", { sessionID: event.data.sessionID, type: event.type })
        } else if (event.type === "session.idle") {
          await debugLog("event.idle", { sessionID: event.data.sessionID })
          await handleIdle(event.data.sessionID)
        } else if (event.type === "session.status" && event.data.status.type === "idle") {
          await debugLog("event.status.idle", { sessionID: event.data.sessionID })
          await handleIdle(event.data.sessionID)
        }
      }
      await debugLog("stream.closed")
    })().catch(async (error) => {
      if (!controller.signal.aborted) {
        await debugLog("stream.error", { error: String(error) })
        console.error(`\n❌ OpenLoop: event stream failed:`, error)
      }
    })

    // Tools
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "openloop-start",
        description:
          `Start an OpenLoop - a self-referential loop that re-sends the same prompt each time the session goes idle. ` +
          `The loop continues until you output <promise>COMPLETION_TEXT</promise>, max iterations is reached, or no progress is detected. ` +
          `Use it for iterative tasks like "fix all errors", "make tests pass", etc.`,
        input: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "The task prompt to iterate on" },
            maxIterations: {
              type: "number",
              description: "Maximum number of re-sends (0 = unlimited, default: 0)",
            },
            completionPromise: {
              type: "string",
              description: "Text that signals completion when wrapped in <promise> tags (default: DONE)",
            },
            stallLimit: {
              type: "number",
              description:
                "Pause after N consecutive iterations without git changes (0 disables the check, default: 2)",
            },
            workingDirectory: {
              type: "string",
              description:
                "Directory whose git state is checked for progress. Use the worktree where the work happens (default: session directory)",
            },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        async execute(input, context) {
          const args = input as {
            prompt: string
            maxIterations?: number
            completionPromise?: string
            stallLimit?: number
            workingDirectory?: string
          }
          const sessionID = String(context.sessionID)

          const existing = await readState(sessionID)
          if (existing?.active && !existing.paused) {
            return {
              content: `❌ OpenLoop already active (iteration ${existing.iteration}). Use openloop-cancel to stop it first.`,
            }
          }

          const now = new Date().toISOString()
          const state: LoopState = {
            active: true,
            paused: false,
            sessionId: sessionID,
            prompt: args.prompt,
            iteration: 0,
            maxIterations: args.maxIterations ?? DEFAULT_MAX_ITERATIONS,
            completionPromise: args.completionPromise ?? DEFAULT_COMPLETION_PROMISE,
            startedAt: now,
            updatedAt: now,
            stalledIterations: 0,
            stallLimit: args.stallLimit ?? DEFAULT_STALL_LIMIT,
            workingDirectory: args.workingDirectory ?? String(ctx.location.directory),
          }
          await writeState(state)

          return {
            content: [
              header("🔄 OpenLoop Started!"),
              `Prompt: "${truncate(args.prompt, 100)}"`,
              "",
              `Max re-sends: ${state.maxIterations === 0 ? "Unlimited" : state.maxIterations}`,
              `Completion: <promise>${state.completionPromise}</promise>`,
              `Progress check: ${state.stallLimit === 0 ? "disabled" : `${state.stallLimit} stalled iterations`} in ${state.workingDirectory}`,
              "",
              "The loop will continue on your next idle. Work on the task now!",
              `When complete, output: <promise>${state.completionPromise}</promise>`,
              separator,
            ].join("\n"),
          }
        },
      })

      editor.add({
        name: "openloop-cancel",
        description: "Cancel the active OpenLoop in this session",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          const sessionID = String(context.sessionID)
          const state = await readState(sessionID)
          if (!state?.active) {
            return { content: "ℹ️ No active OpenLoop to cancel." }
          }
          await clearState(sessionID)
          return {
            content: [
              header("🛑 OpenLoop Cancelled"),
              `Completed iterations: ${state.iteration}`,
              `Original prompt: "${truncate(state.prompt, 50)}"`,
              separator,
            ].join("\n"),
          }
        },
      })

      editor.add({
        name: "openloop-resume",
        description: "Resume a paused OpenLoop in this session (after max iterations or stagnation)",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          const sessionID = String(context.sessionID)
          const state = await readState(sessionID)
          if (!state?.active) {
            return { content: "ℹ️ No active OpenLoop to resume." }
          }
          if (!state.paused) {
            return { content: "ℹ️ OpenLoop is not paused." }
          }
          state.paused = false
          state.stalledIterations = 0
          state.lastFingerprint = undefined
          state.lastError = undefined
          await writeState(state)
          return {
            content: [
              header("▶️ OpenLoop Resumed"),
              `Iteration: ${state.iteration}${state.maxIterations > 0 ? ` / ${state.maxIterations}` : ""}`,
              `Completion: <promise>${state.completionPromise}</promise>`,
              separator,
            ].join("\n"),
          }
        },
      })

      editor.add({
        name: "openloop-status",
        description: "Check the status of the OpenLoop in this session",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          const sessionID = String(context.sessionID)
          const state = await readState(sessionID)
          if (!state?.active) {
            return { content: "ℹ️ No active OpenLoop." }
          }
          const elapsedMin = Math.floor((Date.now() - new Date(state.startedAt).getTime()) / 60_000)
          return {
            content: [
              header("📊 OpenLoop Status"),
              `Active: Yes${state.paused ? " (paused)" : ""}`,
              `Iteration: ${state.iteration}${state.maxIterations > 0 ? ` / ${state.maxIterations}` : ""}`,
              `Running for: ${elapsedMin} minutes`,
              `Completion: <promise>${state.completionPromise}</promise>`,
              `Working directory: ${state.workingDirectory}`,
              `Progress check: ${state.stallLimit === 0 ? "disabled" : `pauses after ${state.stallLimit} stalled iterations`}`,
              ...(state.lastError ? [`Last error: ${state.lastError}`] : []),
              "",
              `Prompt: "${truncate(state.prompt, 80)}"`,
              separator,
            ].join("\n"),
          }
        },
      })
    })

    return () => {
      controller.abort()
      return debugLog("setup.unloaded")
    }
  },
})
