# OpenLoop for OpenCode

A self-referential loop plugin for [OpenCode](https://opencode.ai) that keeps the AI working on a task until completion. Inspired by the "Ralph Wiggum" agentic loop technique.

> **OpenCode V2 only.** V1 plugin implementations do not run on V2; this plugin targets the V2 plugin API (`@opencode/plugin`).

## What is OpenLoop?

OpenLoop lets you give OpenCode a task and have it keep working on it automatically until it's done. When the AI goes idle, the same prompt is sent again, so it can continue working. The loop stops when:

1. The AI outputs a completion signal (`<promise>DONE</promise>`)
2. Maximum iterations are reached (if set) — the loop is paused, not deleted
3. No progress is detected (two consecutive iterations with no file changes) — the loop is paused
4. You cancel it

This is useful for iterative tasks like:

- "Fix all TypeScript errors"
- "Make all tests pass"
- "Refactor this codebase to use async/await"
- "Build a REST API with all CRUD operations"

## Installation

### One-liner (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/square-key-labs/opencode-loop/main/setup.sh | bash
```

### Manual Installation

```bash
git clone https://github.com/square-key-labs/opencode-loop.git
cd opencode-loop
./setup.sh
```

### Requirements

- [OpenCode](https://opencode.ai) V2
- [Bun](https://bun.sh) (will be installed automatically if missing)

## Usage

### Start a Loop

```
/loop Fix all TypeScript errors in this project
```

### With Options

```
/loop "Build a REST API" --max-iterations 20
/loop "Make tests pass" --completion-promise TESTS_GREEN
```

### Check Status

```
/loop-status
```

### Resume a Paused Loop

```
/loop-resume
```

### Cancel a Loop

```
/cancel-loop
```

## Options

| Option                      | Description                                                    | Default |
| --------------------------- | -------------------------------------------------------------- | ------- |
| `--max-iterations N`        | Maximum number of re-sends (0 = unlimited)                      | `0`     |
| `--completion-promise TEXT` | Custom completion signal text                                  | `DONE`  |
| `--stall-limit N`           | Pause after N iterations without git changes (0 disables)       | `2`     |
| `--workdir PATH`            | Directory whose git state is checked (use the actual worktree)  | session dir |

## How It Works

1. You start a loop with `/loop <your task>`; the `openloop-start` tool saves the loop state (via the plugin storage API, keyed by session).
2. OpenCode works on the task.
3. When the session goes idle, the plugin checks the assistant's output.
4. If the completion promise is present, the loop ends. Otherwise the prompt is sent again with an iteration header.
5. The AI sees its previous work in the files and continues.
6. When the task is truly complete, the AI outputs `<promise>DONE</promise>`.

Only the idle of the session that owns the loop triggers a re-send, and assistant text is tracked per session, so multiple open sessions don't interfere with each other.

### Completion Detection

The AI signals completion by outputting:

```
<promise>DONE</promise>
```

Or with a custom promise:

```
<promise>YOUR_CUSTOM_TEXT</promise>
```

### Stagnation Detection

Between iterations the plugin fingerprints `HEAD` plus the git working tree (`git status` + `git diff HEAD`) of the configured directory (`--workdir`, default: the session directory). Committing an iteration still counts as progress. If nothing changes for `--stall-limit` consecutive iterations, the loop pauses instead of burning tokens. Pass `--stall-limit 0` to disable it. Use `/loop-resume` after fixing the cause.

### Subagents

Background subagents run in child sessions. While a child session is busy, the plugin does not re-send the prompt, so the parent waits for the subagent result instead of duplicating work. The completion promise must be output by the parent session, not only by a subagent.

## Files Installed

| File             | Location                     | Description            |
| ---------------- | ---------------------------- | ---------------------- |
| `open-loop.ts`   | `~/.opencode/plugins/open-loop/index.ts` | Main plugin |
| `loop.md`        | `~/.opencode/command/`       | `/loop` command        |
| `cancel-loop.md` | `~/.opencode/command/`       | `/cancel-loop` command |
| `loop-status.md` | `~/.opencode/command/`       | `/loop-status` command |
| `loop-resume.md` | `~/.opencode/command/`       | `/loop-resume` command |

Loop state is stored by OpenCode's plugin storage, not in the project directory.

## Uninstallation

### Using the uninstall script

```bash
curl -fsSL https://raw.githubusercontent.com/square-key-labs/opencode-loop/main/uninstall.sh | bash
```

Or if you cloned the repo:

```bash
./uninstall.sh
```

### Manual Uninstallation

```bash
rm -rf ~/.opencode/plugins/open-loop
rm ~/.opencode/command/loop.md
rm ~/.opencode/command/cancel-loop.md
rm ~/.opencode/command/loop-status.md
rm ~/.opencode/command/loop-resume.md
```

## Example Session

```
You: /loop Fix all TypeScript errors and make the build pass

OpenCode: I'll start working on fixing the TypeScript errors...
[Works on fixing errors]

═══════════════════════════════════════════════════════════
🔄 OpenLoop - Iteration 1
═══════════════════════════════════════════════════════════

[Continues working...]

═══════════════════════════════════════════════════════════
🔄 OpenLoop - Iteration 2
═══════════════════════════════════════════════════════════

[Finds and fixes remaining errors...]

All TypeScript errors have been fixed and the build passes successfully!

<promise>DONE</promise>

✅ OpenLoop: Completion detected! <promise>DONE</promise> after 2 iteration(s).
```

## Troubleshooting

### Loop not starting?

1. Make sure the plugin file exists: `ls ~/.opencode/plugins/open-loop/index.ts`
2. Verify dependencies are installed: `cd ~/.opencode && bun install`
3. Check the diagnostics log: `$XDG_STATE_HOME/opencode/openloop.log` (defaults to `~/.local/state/opencode/openloop.log`). It records plugin load, received events, and every idle decision.

### Loop not stopping?

The AI must output `<promise>DONE</promise>` (or your custom promise) for the loop to end. You can always use `/cancel-loop` to force stop.

### Loop paused?

`/loop-status` shows the reason (max iterations or no progress). Use `/loop-resume` to continue.

## Contributing

Issues and PRs welcome at [github.com/square-key-labs/opencode-loop](https://github.com/square-key-labs/opencode-loop)

## License

MIT
