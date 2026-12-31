// Runs scenarios against one sandbox for each file, and checks what must hold in all of them.
import assert from "node:assert/strict"
import { after, before, describe, test } from "node:test"
import { createSandbox, sleep, until } from "./sandbox.mjs"

const ENDINGS = new Set(["Stop", "StopFailure", "Interrupt"])
const BUSY = new Set(["UserPromptSubmit", "PreInvocation", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PermissionDenied", "ElicitationResult", "PreCompact", "PostCompact"])

/** The state that Yinz gives a pane for a report, as in its `AgentHook::state`. */
export function stateOf(hook) {
  if (hook.archive_only) return undefined
  const name = hook.hook_event_name
  if (name === "SessionStart" || ENDINGS.has(name)) return "Idle"
  if (name === "Elicitation" || name === "PermissionRequest") return "Waiting"
  if (name === "PreToolUse" && hook.tool_name === "AskUserQuestion") return "Waiting"
  if (name === "SessionEnd") return "Gone"
  return BUSY.has(name) ? "Busy" : undefined
}

/** The states a pane went through, without repeats. */
export const statesOf = (hooks) => hooks.map(stateOf).filter((state, i, all) => state && state !== all.slice(0, i).findLast(Boolean))

/** What must be true of any sequence of reports. */
export function checkReports(reports, { closed = false, restarted = false } = {}) {
  const problems = []
  const ended = new Set()
  const calls = new Set()
  let turn
  for (const [at, { code, hook }] of reports.entries()) {
    const name = hook.hook_event_name
    const where = `report ${at} (${name})`
    // A pane that was closed is gone before its last report.
    if (code !== 0 && !(closed && name === "SessionEnd")) problems.push(`${where}: yinz refused it with exit code ${code}`)
    const id = hook.turn_id
    if (id && ended.has(id) && !hook.agent_id && !(ENDINGS.has(name) && hook.archive_only)) {
      if (stateOf(hook) === "Busy") problems.push(`${where}: busy again in turn ${id}, which had ended`)
    }
    if (name === "UserPromptSubmit") {
      if (!id) problems.push(`${where}: a prompt without a turn`)
      turn = id
    }
    if (ENDINGS.has(name)) {
      if (!id) problems.push(`${where}: an ending without a turn`)
      if (ended.has(id)) problems.push(`${where}: turn ${id} ended twice`)
      ended.add(id)
      turn = undefined
    }
    if (name === "SessionEnd" || name === "SessionStart") {
      if (name === "SessionStart" && turn && !restarted && hook.session_id === reports[at - 1]?.hook.session_id && !hook.archive_only) {
        problems.push(`${where}: idle in the middle of turn ${turn}`)
      }
      turn = undefined
    }
    if (name === "PreToolUse") calls.add(hook.tool_use_id)
    if (name.startsWith("PostToolUse") && !calls.has(hook.tool_use_id)) problems.push(`${where}: a result without its call`)
  }
  return problems
}

/**
 * One sandbox and its scenarios. They run side by side, each in tabs of its own, unless they
 * disturb what the others share: then use `concurrency: 1`.
 */
export function suite(name, { concurrency = 5, ...options }, define) {
  describe(name, { concurrency }, () => {
    let box
    before(async () => { box = await createSandbox(options) }, { timeout: 60_000 })
    after(() => box?.close())

    define((name, body, { timeout = 60_000, ...rest } = {}) => test(name, { timeout, ...rest }, async (t) => {
      const panes = []
      const cleanups = []
      const spawn = async (...args) => {
        const pane = await box.spawn(...args)
        panes.push(pane)
        return pane
      }
      try {
        await body({ ...box, box, spawn, t, cleanup: (action) => cleanups.push(action) })
        const problems = panes.flatMap((pane) => checkReports(pane.reports(), pane).map((problem) => `${pane.id}: ${problem}`))
        assert.deepEqual(problems, [], (await Promise.all(panes.map((pane) => pane.describe()))).join("\n\n"))
      } finally {
        await Promise.all(panes.map((pane) => pane.close()))
        for (const action of cleanups) await action()
      }
    }))
  })
}

export { assert, sleep, until }
