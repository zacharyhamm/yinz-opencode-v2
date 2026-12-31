// The terminal UI loses its server and comes back: nothing may be missed or invented.
import { gate, hold, say, shell, subagent } from "./lib/model.mjs"
import { startProxy } from "./lib/proxy.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

suite("lost connections", {}, (scenario) => {
  async function remote({ spawn, port, password, cleanup }) {
    const proxy = await startProxy(port)
    cleanup(() => proxy.close())
    const pane = await spawn({ args: ["--server", proxy.url], env: { OPENCODE_PASSWORD: password } })
    // Work can end unseen, and then idle is the only thing left to report.
    pane.restarted = true
    return { proxy, pane }
  }
  const start = (pane, text) => pane.prompt(text, { wait: false })

  scenario("an idle pane stays idle and usable", async (box) => {
    const { proxy, pane } = await remote(box)
    await pane.prompt("hello")
    const { session } = await pane.status()
    proxy.cut()
    await sleep(1_500)
    proxy.restore()
    await pane.agrees(session, { stable: 2_500, timeout: 12_000 })
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })

  scenario("an unused conversation survives", async (box) => {
    const { proxy, pane } = await remote(box)
    const { session } = await pane.status()
    proxy.cut()
    await sleep(1_500)
    proxy.restore()
    await pane.agrees(session, { stable: 2_500, timeout: 12_000 })
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })

  scenario("a turn that ends meanwhile becomes idle", async (box) => {
    const { proxy, pane } = await remote(box)
    const g = gate()
    box.model.on("K-END", hold(g))
    await start(pane, "K-END")
    await g.reached
    const { session } = await pane.agrees()
    proxy.cut()
    g.open()
    await sleep(1_500)
    proxy.restore()
    await pane.agrees(session, { timeout: 15_000 })
    assert.equal((await pane.prompt("next")).outcome, "completed", await pane.describe())
  })

  scenario("a turn that goes on stays busy and ends once", async (box) => {
    const { proxy, pane } = await remote(box)
    const g = gate()
    box.model.on("K-GOES", hold(g))
    await start(pane, "K-GOES")
    await g.reached
    proxy.cut()
    await sleep(1_500)
    proxy.restore()
    assert.equal((await pane.agrees(undefined, { timeout: 15_000, stable: 2_000 })).state, "Busy")
    g.open()
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a request made meanwhile is shown", async (box) => {
    const { proxy, pane } = await remote(box)
    const g = gate()
    box.model.on("K-ASK", async (reply) => { await g.wait(); shell("echo offline")(reply) }, say("ok then"))
    await start(pane, "K-ASK")
    await g.reached
    const { session } = await pane.status()
    proxy.cut()
    g.open()
    await until(async () => (await pane.truth(session)).permissions.length, "the request")
    proxy.restore()
    await pane.state("Waiting", { timeout: 15_000 })
    await pane.agrees(session)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees(session)
  })

  scenario("a request answered meanwhile is dropped", async (box) => {
    const { proxy, pane } = await remote(box)
    box.model.on("K-ANSWERED", shell("echo answered"), say("answered elsewhere"))
    await start(pane, "K-ANSWERED")
    await pane.state("Waiting")
    const { session, permissions } = await pane.truth()
    proxy.cut()
    await sleep(300)
    await box.api("POST", `/session/${session}/permission/${permissions[0].id}/reply`, { decision: "once" })
    await sleep(1_000)
    proxy.restore()
    await pane.agrees(session, { timeout: 15_000 })
  })

  scenario("a nested subagent's request made meanwhile is shown", async (box) => {
    const { proxy, pane } = await remote(box)
    const g = gate()
    box.model.on("K-LEAF", shell("echo leaf"), say("leaf"))
    box.model.on("K-MID", async (reply) => { await g.wait(); subagent("K-LEAF")(reply) }, say("mid"))
    box.model.on("K-TOP", subagent("K-MID"), say("top"))
    await start(pane, "K-TOP")
    await g.reached
    const { session } = await pane.status()
    proxy.cut()
    g.open()
    await until(async () => (await pane.truth(session)).permissions.length, "the request")
    proxy.restore()
    await pane.state("Waiting", { timeout: 15_000 })
    await pane.agrees(session)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees(session)
  })

  scenario("a waiting subagent deleted meanwhile does not block the pane", async (box) => {
    const { proxy, pane } = await remote(box)
    box.model.on("K-KID", shell("echo kid"))
    box.model.on("K-OWNER", subagent("K-KID", { background: true }), say("running it"))
    await start(pane, "K-OWNER")
    await pane.state("Waiting")
    const { session, permissions } = await pane.truth()
    proxy.cut()
    await sleep(300)
    await box.api("DELETE", `/session/${permissions[0].sessionID}`)
    await sleep(800)
    proxy.restore()
    await pane.agrees(session, { timeout: 15_000 })
  })

  scenario("a connection that keeps dropping settles in the end", async (box) => {
    const { proxy, pane } = await remote(box)
    const g = gate()
    box.model.on("K-FLAP", hold(g, shell("echo flap")), say("made it"))
    await start(pane, "K-FLAP")
    await g.reached
    const { session } = await pane.status()
    for (let i = 0; i < 6; i++) {
      proxy.cut()
      await sleep(150 + 90 * i)
      if (i === 3) g.open()
      proxy.restore()
      await sleep(500 - 70 * i)
    }
    await pane.agrees(session, { timeout: 20_000, stable: 1_500 })
  })
})
