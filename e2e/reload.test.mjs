// The hook, the plugin or the server restarts while OpenCode is open. These disturb every pane in
// the sandbox, so they run one at a time.
import { readFileSync, writeFileSync } from "node:fs"
import { gate, hold, question, say, shell, subagent } from "./lib/model.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

const start = (pane, text) => pane.prompt(text, { wait: false })
/** Reload the hook and give the new instance the time to catch up. */
async function reload(pane, reloadHook) {
  const { loadedBy } = reloadHook()
  await until(() => loadedBy(pane), "the hook to be loaded again", { explain: pane.describe })
  await sleep(400)
}

suite("hook reloads", { concurrency: 1 }, (scenario) => {
  scenario("an unused conversation stays on screen and is still removed on exit", async ({ spawn, reloadHook, api }) => {
    const pane = await spawn()
    const { session } = await pane.status()
    for (let i = 0; i < 2; i++) await reload(pane, reloadHook)
    await pane.agrees(session)
    await pane.ready()
    await pane.enter("/exit")
    await until(() => api("GET", `/session/${session}`).then(() => false, () => true), "the empty conversation to be removed")
  })

  scenario("a used conversation stays usable", async ({ spawn, reloadHook }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    const { session } = await pane.status()
    await reload(pane, reloadHook)
    await pane.agrees(session)
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })

  scenario("a running turn stays busy and ends", async ({ spawn, model, reloadHook }) => {
    const pane = await spawn()
    const g = gate()
    model.on("H-BUSY", hold(g))
    await start(pane, "H-BUSY")
    await g.reached
    await reload(pane, reloadHook)
    assert.equal((await pane.agrees()).state, "Busy")
    g.open()
    await pane.state("Idle")
    await pane.agrees()
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })

  scenario("a prompt is still awaited after a reload in its turn", async ({ spawn, model, reloadHook }) => {
    const pane = await spawn()
    const g = gate()
    model.on("H-WAIT", hold(g))
    const { submission_id } = await start(pane, "H-WAIT")
    await g.reached
    await reload(pane, reloadHook)
    g.open()
    await pane.state("Idle")
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
  })

  scenario("a subagent that still runs stays known", async ({ spawn, model, reloadHook }) => {
    const pane = await spawn()
    const g = gate()
    const work = async () => !!(await pane.status()).entry.background
    model.on("BG-KID", hold(g))
    model.on("BG-TOP", subagent("BG-KID"), say("waiting"))
    await start(pane, "BG-TOP")
    await g.reached
    await pane.state("Idle")
    await until(work, "the work", { explain: pane.describe })
    await reload(pane, reloadHook)
    assert.equal(await work(), true)
    g.open()
    await until(async () => !await work(), "the work to end", { explain: pane.describe })
    await pane.agrees()
  })

  scenario("removing the hook ends the agent in Yinz", async ({ spawn, box }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    const text = readFileSync(box.hookFile, "utf8")
    try {
      writeFileSync(box.hookFile, 'export default { id: "yinz.tui", setup() {} }\n')
      await until(() => pane.names().at(-1) === "SessionEnd", "the session to end", { explain: pane.describe })
    } finally {
      writeFileSync(box.hookFile, text)
    }
  })

  scenario("a waiting permission is reported again", async ({ spawn, model, reloadHook }) => {
    const pane = await spawn()
    model.on("H-PERM", shell("echo reloaded"), say("ok"))
    await start(pane, "H-PERM")
    await pane.state("Waiting")
    await reload(pane, reloadHook)
    await pane.state("Waiting")
    assert.equal((await pane.agrees()).status.reason, "permission")
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a waiting question is reported again", async ({ spawn, model, reloadHook }) => {
    const pane = await spawn()
    model.on("H-QUEST", question("Which color?"), say("ok"))
    await start(pane, "H-QUEST")
    await pane.state("Waiting")
    await reload(pane, reloadHook)
    await pane.state("Waiting")
    await pane.agrees()
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a queued prompt is still archived", async ({ spawn, model, reloadHook }) => {
    const pane = await spawn()
    const g = gate()
    model.on("H-FIRST", hold(g))
    await start(pane, "H-FIRST")
    await g.reached
    await pane.enter("queued before the reload")
    await sleep(500)
    await reload(pane, reloadHook)
    g.open()
    await pane.state("Idle")
    await pane.agrees()
    assert.ok(pane.hooks().some((hook) => hook.prompt === "queued before the reload"), await pane.describe())
  })

  scenario("Yinz's own plugin reload keeps the agent", async ({ spawn, model, cli }) => {
    const pane = await spawn()
    const g = gate()
    model.on("H-PLUGIN", hold(g))
    const { submission_id } = await start(pane, "H-PLUGIN")
    await g.reached
    const result = await cli(["plugins", "reload", "opencode"])
    assert.equal(result.code, 0, result.stderr)
    await sleep(800)
    assert.equal((await pane.agrees()).state, "Busy")
    g.open()
    await pane.state("Idle")
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })
})

suite("server restarts", { concurrency: 1 }, (scenario) => {
  const restart = async (box) => {
    const result = await box.opencode(["service", "restart"])
    assert.equal(result.code, 0, result.stderr)
  }

  scenario("an idle pane stays usable", async (box) => {
    const pane = await box.spawn()
    await pane.prompt("hello")
    const { session } = await pane.status()
    await restart(box)
    await pane.agrees(session, { timeout: 20_000, stable: 2_500 })
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })

  for (const [what, step, state] of [["busy", hold(gate()), "Busy"], ["waiting", shell("echo restarted"), "Waiting"]]) {
    scenario(`a ${what} pane matches the server afterwards`, async (box) => {
      const pane = await box.spawn()
      const key = box.model.on(`R-${what}`, step, say("after the restart"))
      await start(pane, key)
      await pane.state(state)
      const { session } = await pane.status()
      // OpenCode interrupts the turn and starts another one to continue it.
      pane.restarted = true
      await restart(box)
      await pane.agrees(session, { timeout: 20_000, stable: 2_500 })
      assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
    })
  }
})
