// Starting, resuming, sharing and closing OpenCode.
import { gate, hold, say, shell } from "./lib/model.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

const gone = (pane) => until(async () => !["Idle", "Busy", "Waiting"].includes((await pane.status()).state), "Yinz to drop the agent", { explain: pane.describe })
const exists = (api, id) => api("GET", `/session/${id}`).then(() => true, () => false)

suite("lifetime", { mcp: true }, (scenario) => {
  const EXITS = {
    "/exit": async (pane) => { await pane.enter("/exit") },
    "Ctrl+C": async (pane) => { await pane.keys("Ctrl c"); await sleep(200); await pane.keys("Ctrl c") },
    "closing the pane": (pane) => pane.close(),
  }
  for (const [how, leave] of Object.entries(EXITS)) {
    scenario(`${how} removes a conversation that was not used`, async ({ spawn, api }) => {
      const pane = await spawn()
      const { session } = await pane.status()
      assert.ok(await exists(api, session))
      await leave(pane)
      await until(async () => !await exists(api, session), "the empty conversation to be removed", { timeout: 5_000 })
    })

    scenario(`${how} keeps a conversation that was used`, async ({ spawn, api }) => {
      const pane = await spawn()
      await pane.prompt("hello")
      const { session } = await pane.status()
      await leave(pane)
      if (how !== "closing the pane") await gone(pane)
      await sleep(1_500)
      assert.ok(await exists(api, session))
    })
  }

  scenario("a conversation used after /new keeps both conversations", async ({ spawn, api }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    const { session } = await pane.status()
    await pane.enter("/new")
    await until(async () => (await pane.status()).session !== session, "the home screen")
    await pane.keys("Ctrl c")
    await pane.keys("Ctrl c")
    await sleep(1_000)
    assert.ok(await exists(api, session))
  })

  scenario("leaving during a turn ends the agent in Yinz", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("LEAVE", hold(g))
    await pane.prompt("LEAVE", { wait: false })
    await g.reached
    await pane.keys("Ctrl c")
    await sleep(200)
    await pane.keys("Ctrl c")
    await gone(pane)
    g.open()
  })

  scenario("a conversation is resumed by ID and with last", async ({ spawn, model }) => {
    const first = await spawn()
    model.on("REMEMBER", say("I will"))
    await first.prompt("REMEMBER")
    const { session } = await first.status()
    await first.close()
    for (const which of [session, "last"]) {
      const pane = await spawn({ cwd: first.cwd, flags: ["--resume", which] })
      assert.equal((await pane.status()).session, session)
      await pane.shows("I will")
      assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
      await pane.agrees(session)
      await pane.close()
    }
  })

  scenario("resuming a conversation that is running elsewhere shows it as busy", async ({ spawn, model }) => {
    const first = await spawn()
    const g = gate()
    model.on("ELSEWHERE", hold(g, shell("echo both")), say("done in both"))
    await first.prompt("ELSEWHERE", { wait: false })
    await g.reached
    const { session } = await first.status()
    const second = await spawn({ cwd: first.cwd, flags: ["--resume", session], ready: false })
    await second.state("Busy")
    await second.agrees(session)
    g.open()
    for (const pane of [first, second]) {
      await pane.state("Waiting")
      await pane.agrees(session)
    }
    await second.keys("Enter")
    for (const pane of [first, second]) {
      await pane.state("Idle")
      await pane.agrees(session)
    }
  })

  scenario("resuming a conversation that is waiting shows it as waiting", async ({ spawn, model }) => {
    const first = await spawn()
    model.on("STUCK", shell("echo stuck"), say("unstuck"))
    await first.prompt("STUCK", { wait: false })
    await first.state("Waiting")
    const { session } = await first.status()
    await first.close()
    const second = await spawn({ cwd: first.cwd, flags: ["--resume", session], ready: false })
    await second.state("Waiting")
    await second.agrees(session)
    await second.keys("Enter")
    await second.state("Idle")
    await second.agrees(session)
  })

  scenario("panes in one directory do not affect each other", async ({ spawn, model }) => {
    const one = await spawn()
    const two = await spawn({ cwd: one.cwd })
    const g = gate()
    model.on("NEIGHBOR-A", shell("echo a"), say("a"))
    model.on("NEIGHBOR-B", hold(g), say("b"))
    await one.prompt("NEIGHBOR-A", { wait: false })
    await two.prompt("NEIGHBOR-B", { wait: false })
    await one.state("Waiting")
    await g.reached
    assert.equal((await one.agrees()).state, "Waiting")
    assert.equal((await two.agrees()).state, "Busy")
    g.open()
    await two.state("Idle")
    assert.equal((await one.agrees()).state, "Waiting")
    await one.keys("Enter")
    await one.state("Idle")
    assert.deepEqual(two.hooks().filter((hook) => hook.prompt).map((hook) => hook.prompt), ["NEIGHBOR-B"])
    assert.notEqual((await one.status()).session, (await two.status()).session)
  })

  scenario("an exited agent restarts with an opening prompt", async ({ spawn, model, json }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    const { session } = await pane.status()
    pane.kill()
    await pane.state("Exited")
    const text = model.on("- continue after the restart", say("continued"))
    const result = await json(["agent", "restart", pane.id, "--session", "resume", "--file", "-", "--json"], { input: text })
    assert.ok(["ok", "restarted"].includes(result.outcome), JSON.stringify(result).slice(0, 500))
    await until(() => pane.hooks().at(-1).last_assistant_message === "continued", "the answer", { explain: pane.describe })
    await pane.agrees(session)
  })

  scenario("OpenCode started from a shell is reported too", async ({ spawn, json, env }) => {
    const pane = await spawn({ env: { YINZ_OPENCODE_EAGER_SESSION: "0" }, ready: false })
    await until(() => pane.names().includes("SessionStart"), "the home screen", { explain: pane.describe })
    assert.equal((await pane.status()).session, undefined)
    await pane.enter("typed on the home screen")
    await until(() => pane.names().includes("Stop"), "the answer", { explain: pane.describe })
    await pane.agrees()
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })
})
