// Work that goes on after a turn: OpenCode ends the parent's turn while its subagents still run.
import { call, gate, hold, say, subagent } from "./lib/model.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

const allow = [{ action: "*", resource: "*", effect: "allow" }]
const background = async (pane) => (await pane.status()).entry
/** What each report said about background work. */
const works = (pane) => pane.hooks().filter((hook) => hook.background_work).map((hook) => [hook.hook_event_name, hook.background_work.state])

suite("background work", { permissions: allow }, (scenario) => {
  scenario("an idle wait lasts until the answer that uses the subagent's result", async ({ spawn, model, cli }) => {
    const pane = await spawn()
    const g = gate()
    model.on("B1-KID", hold(g, (reply) => reply.say(" and found it")))
    model.on("B1-TOP", subagent("B1-KID"), say("waiting for the worker"))
    model.on("<background-result", say("the worker found it"))
    // As with Claude, the prompt completes with its turn and says that work goes on.
    const done = await pane.prompt("B1-TOP")
    assert.equal(done.outcome, "completed", JSON.stringify(done))
    assert.equal(done.agents[0].background, true, JSON.stringify(done))
    await g.reached
    let waited = false
    const result = pane.idle().finally(() => { waited = true })
    await sleep(1_500)
    assert.equal(waited, false)
    const status = await background(pane)
    assert.equal(status.background, true, JSON.stringify(status))
    assert.equal(status.background_tasks.length, 1)
    const close = await cli(["agent", "close-completed", pane.id, "--json"])
    assert.notEqual(close.code, 0, close.stdout)
    g.open()
    const idle = await result
    assert.equal(idle.outcome, "ok", JSON.stringify(idle))
    assert.match(JSON.stringify(idle), /the worker found it/)
    await pane.agrees()
    assert.ok(!(await background(pane)).background)
    assert.equal(pane.hooks().findLast((hook) => hook.hook_event_name === "Stop").last_assistant_message, "the worker found it")
    // The end may be reported only by the turn that uses the result.
    const end = pane.hooks().findIndex((hook) => hook.background_work?.state === "ended")
    assert.ok(["PreInvocation", "UserPromptSubmit"].includes(pane.hooks()[end].hook_event_name), JSON.stringify(works(pane)))
  })

  scenario("a subagent's own subagent counts until everything is done", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("B2-LEAF", hold(g))
    model.on("B2-MID", subagent("B2-LEAF"), say("mid waits"))
    model.on("B2-TOP", subagent("B2-MID"), say("top waits"))
    const { submission_id } = await pane.prompt("B2-TOP", { wait: false })
    await g.reached
    await pane.state("Idle")
    await until(async () => (await background(pane)).background_tasks?.length === 2, "both workers", { explain: pane.describe })
    g.open()
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
    await until(async () => !(await background(pane)).background, "the work to end", { explain: pane.describe })
    await pane.agrees()
  })

  scenario("a background command counts, one that is meant to stay does not", async ({ spawn, model }) => {
    const [pane, server] = await Promise.all([spawn(), spawn()])
    model.on("B3-JOB", call("shell", { command: "sleep 2; echo built", background: true }), say("building"))
    model.on("B3-SERVE", call("shell", { command: "sleep 60", persistent: true }), say("serving"))
    model.on("<background-result kind=\"shell\"", say("it is built"))
    const [job, serve] = await Promise.all([pane.prompt("B3-JOB"), server.prompt("B3-SERVE")])
    assert.deepEqual([job, serve].map((result) => [result.outcome, !!result.agents[0].background]), [["completed", true], ["completed", false]])
    const [built, serving] = await Promise.all([pane.idle(), server.idle()])
    assert.deepEqual([built.outcome, serving.outcome], ["ok", "ok"])
    assert.match(JSON.stringify(built), /it is built/)
    assert.deepEqual(works(server), [])
    await pane.agrees()
  })

  scenario("work ends in Yinz when a person stops the subagent", async ({ spawn, model, api }) => {
    const pane = await spawn()
    const g = gate()
    model.on("B4-KID", hold(g))
    model.on("B4-TOP", subagent("B4-KID"), say("waiting"))
    await pane.prompt("B4-TOP", { wait: false })
    await g.reached
    await pane.state("Idle")
    await until(async () => (await background(pane)).background, "the work", { explain: pane.describe })
    const { family } = await pane.truth()
    await api("POST", `/session/${family[1]}/interrupt`)
    await until(async () => !(await background(pane)).background, "the work to end", { timeout: 14_000, explain: pane.describe })
    g.open()
    await pane.agrees()
  })

  scenario("a result that waits in an interrupted conversation soon stops to count", async ({ spawn, model, api }) => {
    const pane = await spawn()
    const g = gate()
    model.on("B5-KID", say("kid is done"))
    model.on("B5-TOP", subagent("B5-KID", { background: true }), hold(g))
    await pane.prompt("B5-TOP", { wait: false })
    await g.reached
    const { session } = await pane.status()
    await until(async () => (await api("GET", `/session/${session}/inbox`)).length, "the result", { explain: pane.describe })
    await api("POST", `/session/${session}/interrupt`)
    await pane.agrees(session, { timeout: 6_000 })
    g.open()
  })

  scenario("leaving a conversation leaves its work behind, and returning finds it", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("B6-KID", hold(g))
    model.on("B6-TOP", subagent("B6-KID"), say("waiting"))
    await pane.prompt("B6-TOP", { wait: false })
    await g.reached
    await until(async () => (await background(pane)).background, "the work", { explain: pane.describe })
    const first = (await pane.status()).session
    await pane.enter("/new")
    await until(async () => ![first, undefined].includes((await pane.status()).session), "a new conversation", { explain: pane.describe })
    assert.ok(!(await background(pane)).background)
    await pane.switchConversation()
    await until(async () => (await pane.status()).session === first, "the first conversation", { explain: pane.describe })
    await until(async () => (await background(pane)).background, "the work again", { explain: pane.describe })
    g.open()
    await until(async () => !(await background(pane)).background, "the work to end", { explain: pane.describe })
  })
})
