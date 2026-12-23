import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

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
}

interface TextBuffer {
  /** Keyed by `${messageID}:${ordinal}`, in arrival order. */
  parts: Map<string, string>
}

const DEFAULT_COMPLETION_PROMISE = "DONE"
const DEFAULT_MAX_ITERATIONS = 0 // 0 = unlimited
const STALL_LIMIT = 2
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
 * Cheap fingerprint of the working tree. Returns undefined outside a git
 * repository (or when git is unavailable), in which case stagnation checks
 * are skipped.
 */
const gitFingerprint = async (directory: string): Promise<string | undefined> => {
  const options = { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }
  try {
    const status = await execFileAsync("git", ["-C", directory, "status", "--porcelain"], options)
    let diff = ""
    try {
      const result = await execFileAsync("git", ["-C", directory, "diff", "HEAD"], options)
      diff = result.stdout
    } catch {
      // Repository without commits yet: status alone is enough.
    }
    return createHash("sha1").update(status.stdout).update("\0").update(diff).digest("hex")
  } catch {
    return undefined
  }
}

export default Plugin.define({
  id: "open-loop",
  async setup(ctx) {
    const inFlight = new Set<string>()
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

    const handleIdle = async (sessionID: string) => {
      if (inFlight.has(sessionID)) return
      inFlight.add(sessionID)
      try {
        const state = await readState(sessionID)
        const text = latestText(sessionID)
        textBuffers.delete(sessionID)
        if (!state?.active || state.paused) return

        // Completion detection: only assistant text of this session is buffered.
        if (containsPromise(text, state.completionPromise)) {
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
          console.log(`\n🛑 OpenLoop: max iterations (${state.maxIterations}) reached. Loop paused.`)
          return
        }

        // Stagnation detection: pause when the working tree stops changing.
        const fingerprint = await gitFingerprint(ctx.location.directory)
        if (fingerprint) {
          if (state.lastFingerprint === fingerprint) {
            state.stalledIterations++
          } else {
            state.stalledIterations = 0
            state.lastFingerprint = fingerprint
          }
          if (state.stalledIterations >= STALL_LIMIT) {
            state.paused = true
            state.lastError = `No file changes detected for ${state.stalledIterations} consecutive iterations`
            await writeState(state)
            console.log(`\n🛑 OpenLoop: no progress detected. Loop paused in ${sessionID}.`)
            return
          }
        }

        state.iteration++
        state.lastError = undefined
        await writeState(state)
        console.log(`\n🔄 OpenLoop: starting iteration ${state.iteration} in ${sessionID}...`)

        try {
          await ctx.session.prompt({ sessionID, text: loopPrompt(state) })
        } catch (error) {
          state.lastError = error instanceof Error ? error.message : String(error)
          await writeState(state)
          console.error(`\n❌ OpenLoop: failed to send prompt:`, error)
        }
      } catch (error) {
        console.error(`\n❌ OpenLoop: error while handling idle for ${sessionID}:`, error)
      } finally {
        inFlight.delete(sessionID)
      }
    }

    // Subscribe to the public event stream.
    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.idle", "session.text.ended"],
        signal: controller.signal,
      })) {
        if (event.type === "session.text.ended") {
          const { sessionID, assistantMessageID, ordinal, text } = event.data
          recordText(sessionID, assistantMessageID, ordinal, text)
        } else if (event.type === "session.idle") {
          await handleIdle(event.data.sessionID)
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.error(`\n❌ OpenLoop: event stream failed:`, error)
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
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        async execute(input, context) {
          const args = input as { prompt: string; maxIterations?: number; completionPromise?: string }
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
          }
          await writeState(state)

          return {
            content: [
              header("🔄 OpenLoop Started!"),
              `Prompt: "${truncate(args.prompt, 100)}"`,
              "",
              `Max re-sends: ${state.maxIterations === 0 ? "Unlimited" : state.maxIterations}`,
              `Completion: <promise>${state.completionPromise}</promise>`,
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
              ...(state.lastError ? [`Last error: ${state.lastError}`] : []),
              "",
              `Prompt: "${truncate(state.prompt, 80)}"`,
              separator,
            ].join("\n"),
          }
        },
      })
    })

    return () => controller.abort()
  },
})
