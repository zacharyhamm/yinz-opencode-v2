// Turns that end badly, are interrupted, move elsewhere or carry a lot of data.
import { call, fail, gate, hold, say, shell } from "./lib/model.mjs"
import { assert, sleep, statesOf, suite, until } from "./lib/scenario.mjs"

const slash = async (pane, command) => {
  await pane.type(command)
  await sleep(400)
  await pane.keys("Enter")
}
const last = (pane) => pane.hooks().at(-1)

suite("turns", { permissions: [{ action: "*", resource: "*", effect: "allow" }] }, (scenario) => {
  scenario("a model error ends the turn as a failure", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("E-400", fail(400, "bad request from the mock"))
    const result = await pane.prompt("E-400")
    assert.equal(result.outcome, "failed", await pane.describe())
    assert.equal(last(pane).hook_event_name, "StopFailure")
    assert.ok(last(pane).error)
    await pane.agrees()
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("a retried model error stays busy until it works", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("E-RETRY", (reply) => reply.attempt < 2 ? reply.fail(503, "overloaded") : reply.say("recovered"))
    const result = await pane.prompt("E-RETRY", { timeout: "25s" })
    assert.equal(result.outcome, "completed", await pane.describe())
    assert.equal(last(pane).last_assistant_message, "recovered")
    assert.deepEqual(statesOf(pane.hooks()), ["Idle", "Busy", "Idle"])
  })

  scenario("a reply that is cut off does not leave the pane busy", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("E-CUT", (reply) => { if (reply.attempt > 1) return reply.say("whole"); reply.say("half a rep"); reply.cut() })
    await pane.prompt("E-CUT", { timeout: "25s" })
    await pane.agrees()
  })

  scenario("an interrupted turn becomes idle and stays usable", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("I-ESC", hold(g))
    const { submission_id } = await pane.prompt("I-ESC", { wait: false })
    await g.reached
    await pane.keys("Esc")
    await sleep(200)
    await pane.keys("Esc")
    await pane.state("Idle")
    assert.equal((await pane.wait(submission_id)).outcome, "interrupted")
    await pane.agrees()
    g.open()
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("an interrupted tool ends with its turn", async ({ spawn, model, api }) => {
    const pane = await spawn()
    model.on("I-TOOL", shell("sleep 30"))
    await pane.prompt("I-TOOL", { wait: false })
    await until(() => pane.names().includes("PreToolUse"), "the tool to start")
    const { session } = await pane.agrees()
    await api("POST", `/session/${session}/interrupt`)
    await pane.state("Idle")
    await pane.agrees()
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("a new conversation gets its own identity", async ({ spawn, model }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    const first = (await pane.status()).session
    await slash(pane, "/new")
    await until(async () => (await pane.status()).session !== first, "the pane to leave the conversation", { explain: pane.describe })
    model.on("C-FRESH", say("hi again"))
    await pane.enter("C-FRESH")
    await until(() => last(pane).last_assistant_message === "hi again", "the answer", { explain: pane.describe })
    const { session } = await pane.agrees()
    assert.ok(session && session !== first)
    assert.deepEqual((await pane.archive(session)).map((entry) => entry.text), ["C-FRESH", "hi again"])
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("leaving a busy conversation and returning shows its state", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("V-BUSY", hold(g))
    await pane.prompt("V-BUSY", { wait: false })
    await g.reached
    const first = (await pane.status()).session
    await slash(pane, "/new")
    await pane.state("Idle")
    await slash(pane, "/sessions")
    await sleep(500)
    await pane.keys("Enter")
    await until(async () => (await pane.status()).session === first, "the first conversation", { explain: pane.describe })
    assert.equal((await pane.agrees(first)).state, "Busy")
    g.open()
    await pane.state("Idle")
    await pane.agrees(first)
  })

  scenario("compaction shows as busy and then idle", async ({ spawn }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    await pane.prompt("hello again")
    await slash(pane, "/compact")
    await until(() => pane.names().includes("PreCompact"), "compaction", { explain: pane.describe })
    await pane.state("Idle")
    await pane.agrees(undefined, { stable: 1_000 })
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("undoing a message leaves the pane usable", async ({ spawn }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    await pane.prompt("take this back")
    await slash(pane, "/undo")
    await sleep(500)
    await pane.agrees()
    assert.equal((await pane.prompt("instead do this")).outcome, "completed", await pane.describe())
    await pane.agrees()
  })

  scenario("a conversation that another client drives is followed", async ({ spawn, model, api }) => {
    const pane = await spawn()
    const { session } = await pane.status()
    model.on("O-REMOTE", say("from elsewhere"))
    await api("POST", `/session/${session}/prompt`, { text: "O-REMOTE" })
    await until(() => last(pane).last_assistant_message === "from elsewhere", "the answer", { explain: pane.describe })
    await pane.agrees()
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("a conversation deleted elsewhere does not leave the pane stuck", async ({ spawn, model, api }) => {
    const pane = await spawn()
    const g = gate()
    model.on("D-GONE", hold(g))
    await pane.prompt("D-GONE", { wait: false })
    await g.reached
    const { session } = await pane.status()
    await api("DELETE", `/session/${session}`)
    await until(async () => {
      const status = await pane.status()
      return status.session !== session && status.state === "Idle"
    }, "the pane to leave the deleted conversation", { explain: pane.describe })
    g.open()
  })

  scenario("sixty tool calls in one step are all recorded", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("X-MANY", (reply) => { for (let i = 0; i < 60; i++) call("glob", { pattern: `x${i}*` })(reply) }, say("sixty"))
    assert.equal((await pane.prompt("X-MANY", { timeout: "20s" })).outcome, "completed", await pane.describe())
    await pane.agrees()
    const names = pane.names()
    assert.equal(names.filter((name) => name === "PreToolUse").length, 60)
    assert.equal(names.filter((name) => name === "PostToolUse").length, 60)
  })

  scenario("a reply of 600 KB is archived", async ({ spawn, model }) => {
    const pane = await spawn()
    const text = "a long line of text\n".repeat(30_000)
    model.on("X-REPLY", say(text))
    assert.equal((await pane.prompt("X-REPLY", { timeout: "20s" })).outcome, "completed", (await pane.describe()).slice(0, 2_000))
    await pane.agrees()
  })

  scenario("a tool call with 3 MB of input does not lose the turn", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("X-WRITE", call("write", { path: "big.txt", content: "0123456789abcde\n".repeat(200_000) }), say("wrote it"))
    assert.equal((await pane.prompt("X-WRITE", { timeout: "25s" })).outcome, "completed", (await pane.describe()).slice(0, 2_000))
    await pane.agrees()
  })

  // Yinz refuses reports of more than 2 MB. Losing one of these leaves the pane in the wrong state.
  scenario("an enormous reply still ends the turn", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("X-HUGE", say("a long line of text\n".repeat(130_000)))
    const { submission_id } = await pane.prompt("X-HUGE", { wait: false })
    await until(() => pane.names().includes("Stop"), "the turn to end", { timeout: 20_000 })
    await pane.agrees()
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
  })

  scenario("a lost report of the ending does not leave the pane busy", async ({ spawn }) => {
    const pane = await spawn()
    pane.drop("Stop")
    await pane.prompt("hello", { wait: false })
    await pane.agrees()
  })

  scenario("an enormous prompt is still recognized", async ({ spawn }) => {
    const pane = await spawn()
    // Quotes double in size as JSON, so this is within Yinz's limit of 1 MB for a prompt.
    assert.equal((await pane.prompt('"'.repeat(1_000_000), { timeout: "25s" })).outcome, "completed")
    await pane.agrees()
  })

  scenario("a tool with a lot of output does not lose the turn", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("X-OUTPUT", shell("yes 0123456789 | head -c 4000000"), say("printed it"))
    assert.equal((await pane.prompt("X-OUTPUT", { timeout: "25s" })).outcome, "completed", (await pane.describe()).slice(0, 2_000))
    await pane.agrees()
  })

  scenario("a reply without text still ends the turn", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("X-EMPTY", say(""))
    await pane.prompt("X-EMPTY", { timeout: "15s" })
    await pane.agrees()
  })

  scenario("an unknown tool and bad arguments end the turn normally", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("X-BAD", call("no_such_tool", { a: 1 }), call("read", { nope: true }), say("gave up"))
    assert.equal((await pane.prompt("X-BAD")).outcome, "completed", await pane.describe())
    await pane.agrees()
  })
})
