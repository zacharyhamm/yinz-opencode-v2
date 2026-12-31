// Yinz must show that a person is needed exactly when OpenCode is asking for one.
import { call, fail, gate, hold, question, say, shell, subagent } from "./lib/model.mjs"
import { assert, sleep, statesOf, suite, until } from "./lib/scenario.mjs"

const start = (pane, text) => pane.prompt(text, { wait: false })
const waiting = async (pane) => {
  await pane.state("Waiting")
  return pane.agrees()
}

suite("requests", { mcp: true }, (scenario) => {
  scenario("a permission request waits until it is approved", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("P-ONCE", shell("echo approved"), say("ran it"))
    const { outcome, submission_id } = await pane.prompt("P-ONCE")
    assert.equal(outcome, "needs_input")
    const { status } = await waiting(pane)
    assert.equal(status.reason, "permission")
    assert.match(status.waitingOn, /Bash echo/)
    await pane.keys("Enter")
    await pane.state("Idle")
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
    await pane.agrees()
    assert.deepEqual(statesOf(pane.hooks()), ["Idle", "Busy", "Waiting", "Busy", "Idle"])
  })

  scenario("a rejected permission ends the wait", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("P-REJECT", shell("echo rejected"), say("too bad"))
    await start(pane, "P-REJECT")
    await waiting(pane)
    await pane.keys("Esc")
    await sleep(300)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  for (const decision of ["once", "reject"]) {
    scenario(`a permission that another client answers with ${decision} ends the wait`, async ({ spawn, model, api }) => {
      const pane = await spawn()
      const key = model.on(`P-API-${decision}`, shell(`echo ${decision}`), say("ok"))
      await start(pane, key)
      const { session, permissions } = await waiting(pane)
      await api("POST", `/session/${session}/permission/${permissions[0].id}/reply`, { decision })
      await pane.state("Idle")
      await pane.agrees()
    })
  }

  scenario("several requests at once wait until the last one is answered", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("P-MANY", (reply) => { for (const n of [1, 2, 3]) shell(`echo many-${n}`)(reply) }, say("all ran"))
    await start(pane, "P-MANY")
    for (let left = 3; left > 0; left--) {
      const { permissions } = await waiting(pane)
      assert.equal(permissions.length, left)
      await pane.keys("Enter")
      await until(async () => (await pane.truth()).permissions.length < left, "the approval to count", { explain: pane.describe })
      await sleep(250)
    }
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a request that is interrupted ends the turn", async ({ spawn, model, api }) => {
    const pane = await spawn()
    model.on("P-INT", shell("echo never"))
    const { submission_id } = await pane.prompt("P-INT", { wait: false })
    const { session } = await waiting(pane)
    await api("POST", `/session/${session}/interrupt`)
    await pane.state("Idle")
    await pane.agrees()
    assert.equal((await pane.wait(submission_id)).outcome, "interrupted")
  })

  scenario("questions wait until all are answered", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("Q-TWO", question("Which color?", "Which size?"), say("thanks"))
    await start(pane, "Q-TWO")
    const { status } = await waiting(pane)
    assert.equal(status.reason, "question")
    for (let i = 0; i < 2; i++) {
      await pane.keys("Enter")
      await sleep(300)
      await pane.agrees()
    }
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
    const [asked] = pane.hooks().filter((hook) => hook.tool_name === "AskUserQuestion")
    assert.equal(asked.tool_input.questions.length, 2)
  })

  scenario("a dismissed question ends the wait", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("Q-ESC", question("Which color?"), say("fine"))
    await start(pane, "Q-ESC")
    await waiting(pane)
    await pane.keys("Esc")
    await until(async () => !(await pane.truth()).forms.length, "the question to close", { explain: pane.describe })
    await pane.agrees()
  })

  scenario("an MCP server's question waits until it is answered", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("M-ASK", call("execute", { code: "return await tools.helper.ask({})" }), say("noted"))
    await start(pane, "M-ASK")
    const { status, shared } = await waiting(pane)
    assert.equal(shared.length, 1)
    assert.equal(status.reason, "question")
    await pane.type("Zed")
    await pane.keys("Enter")
    await sleep(300)
    await pane.agrees()
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  // Yinz presses these keys around a prompt to a busy agent, which can ask something just then.
  scenario("Yinz's keys do not dismiss an MCP server's question or run its answer", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("M-KEYS", call("execute", { code: "return await tools.helper.ask({})" }), say("noted"))
    await start(pane, "M-KEYS")
    const { session } = await waiting(pane)
    await sleep(300)
    await pane.keys("Ctrl Alt Shift F11")
    await sleep(500)
    await pane.type("/new")
    await sleep(200)
    await pane.keys("Ctrl Alt Shift F12")
    await sleep(500)
    const { status, shared } = await waiting(pane)
    assert.deepEqual([status.session, shared.length], [session, 1], await pane.describe())
  })

  scenario("Yinz's clear key does not reject a permission request over shell mode", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("P-KEYS", hold(g, shell("true")), say("ran"))
    await start(pane, "P-KEYS")
    await g.reached
    await pane.type("!")
    await sleep(400)
    g.open()
    await waiting(pane)
    await sleep(300)
    await pane.keys("Ctrl Alt Shift F11")
    await sleep(500)
    assert.equal((await waiting(pane)).permissions.length, 1, await pane.describe())
  })

  scenario("an interrupted MCP question ends the wait", async ({ spawn, model, api }) => {
    const pane = await spawn()
    model.on("M-INT", call("execute", { code: "return await tools.helper.ask({})" }))
    await start(pane, "M-INT")
    const { session } = await waiting(pane)
    await api("POST", `/session/${session}/interrupt`)
    await sleep(500)
    await pane.agrees()
  })

  scenario("a subagent's request waits in its parent", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("S-CHILD", shell("echo child"), say("child is done"))
    model.on("S-PARENT", subagent("S-CHILD"), say("started it"))
    model.on("child is done", say("all done"))
    await start(pane, "S-PARENT")
    const { permissions, session } = await waiting(pane)
    assert.notEqual(permissions[0].sessionID, session)
    await pane.keys("Enter")
    // OpenCode starts the parent again with the subagent's result.
    await until(() => pane.hooks().at(-1).last_assistant_message === "all done", "the parent's answer", { explain: pane.describe })
    await pane.agrees()
  })

  scenario("a nested subagent's request waits in the conversation", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("N-LEAF", shell("echo leaf"), say("leaf is done"))
    model.on("N-MIDDLE", subagent("N-LEAF"), say("middle is done"))
    model.on("N-TOP", subagent("N-MIDDLE"), say("top is done"))
    await start(pane, "N-TOP")
    const { family } = await waiting(pane)
    assert.equal(family.length, 3)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("two subagents that ask at once are both answered", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("T-ONE", shell("echo one"), say("one"))
    model.on("T-TWO", shell("echo two"), say("two"))
    model.on("T-BOTH", (reply) => { subagent("T-ONE")(reply); subagent("T-TWO")(reply) }, say("both"))
    await start(pane, "T-BOTH")
    await until(async () => (await pane.truth()).permissions.length === 2, "both requests")
    await waiting(pane)
    await pane.keys("Enter")
    await until(async () => (await pane.truth()).permissions.length === 1, "one request")
    await waiting(pane)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a background subagent that asks after its parent stopped shows as waiting", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("B-CHILD", async (reply) => { await g.wait(); shell("echo late")(reply) }, say("late work is done"))
    model.on("B-PARENT", subagent("B-CHILD", { background: true }), say("started it"))
    assert.equal((await pane.prompt("B-PARENT")).outcome, "completed")
    await g.reached
    await pane.agrees()
    g.open()
    await waiting(pane)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees(undefined, { stable: 1_500 })
  })

  scenario("a turn that ends while its subagent waits still counts as completed", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("W-CHILD", shell("echo worker"), say("worker is done"))
    model.on("W-PARENT", subagent("W-CHILD"), hold(g))
    const { submission_id } = await pane.prompt("W-PARENT", { wait: false })
    await g.reached
    await waiting(pane)
    g.open()
    // The ending must not make the pane idle while the request is on screen.
    await sleep(1_500)
    await waiting(pane)
    assert.ok(!pane.names().includes("Stop"), await pane.describe())
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
  })

  scenario("a subagent that fails leaves its parent in charge", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("F-CHILD", fail(400))
    model.on("F-PARENT", subagent("F-CHILD"), say("it failed"))
    assert.equal((await pane.prompt("F-PARENT")).outcome, "completed", await pane.describe())
    await pane.agrees()
  })

  scenario("an interrupted subagent's request does not block the next prompt", async ({ spawn, model, api }) => {
    const pane = await spawn()
    const g = gate()
    model.on("D-CHILD", shell("echo dead"), say("child"))
    model.on("D-PARENT", subagent("D-CHILD"), hold(g))
    await start(pane, "D-PARENT")
    const { permissions } = await waiting(pane)
    await api("POST", `/session/${permissions[0].sessionID}/interrupt`)
    g.open()
    await pane.state("Idle")
    await pane.agrees(undefined, { stable: 1_000 })
    assert.doesNotMatch(await pane.screen(), /Permission required/)
    assert.equal((await pane.prompt("next", { timeout: "8s" })).outcome, "completed", await pane.describe())
    await pane.agrees()
  })

  scenario("looking at a subagent keeps the pane's state", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("L-CHILD", hold(g, shell("echo watched")), say("child"))
    model.on("L-PARENT", subagent("L-CHILD"), say("parent"))
    await start(pane, "L-PARENT")
    await g.reached
    const { session } = await pane.agrees()
    await pane.keys("Ctrl x", "Down")
    await sleep(800)
    await pane.agrees(session)
    g.open()
    await waiting(pane)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees(session)
  })

  scenario("with --auto nobody is asked", async ({ spawn, model }) => {
    const pane = await spawn({ flags: ["--permission-mode", "auto"] })
    model.on("A-RUN", (reply) => { for (const n of [1, 2, 3, 4]) shell(`echo auto-${n}`)(reply) }, say("all approved"))
    assert.equal((await pane.prompt("A-RUN")).outcome, "completed", await pane.describe())
    await pane.agrees()
    assert.deepEqual(statesOf(pane.hooks()), ["Idle", "Busy", "Idle"])
  })
})

suite("permission rules", { permissions: [{ action: "*", resource: "*", effect: "ask" }], mcp: true }, (scenario) => {
  scenario("an MCP tool's request names the tool", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("R-MCP", call("execute", { code: "return await tools.helper.echo({})" }), say("said hello"))
    await start(pane, "R-MCP")
    for (let i = 0; i < 3 && (await pane.state("Waiting")) && !/echo/.test((await pane.status()).waitingOn); i++) {
      await pane.keys("Enter")
      await sleep(500)
    }
    const { status } = await waiting(pane)
    assert.match(status.waitingOn, /helper.*echo/)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("a request to write an enormous file still waits for a person", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("R-HUGE", call("write", { path: "huge.txt", content: "0123456789abcde\n".repeat(200_000) }), say("wrote it"))
    await start(pane, "R-HUGE")
    await pane.shows("Permission required", { timeout: 15_000 })
    await waiting(pane)
    await pane.keys("Enter")
    await pane.state("Idle")
    await pane.agrees()
  })

  scenario("file tools name the file", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("R-FILE", call("write", { path: "made.txt", content: "one\n" }),
      call("edit", { path: "made.txt", oldString: "one", newString: "two" }), call("read", { path: "made.txt" }), say("files done"))
    await start(pane, "R-FILE")
    const seen = []
    await until(async () => {
      const status = await pane.status()
      if (status.state === "Waiting") {
        if (seen.at(-1) !== status.waitingOn) seen.push(status.waitingOn)
        await pane.keys("Enter")
        await sleep(400)
      }
      return pane.names().includes("Stop")
    }, "the turn to end", { timeout: 15_000, explain: pane.describe })
    await pane.agrees()
    const calls = pane.hooks().filter((hook) => hook.hook_event_name === "PreToolUse")
    assert.deepEqual(calls.map((hook) => [hook.tool_name, hook.tool_input.file_path]), [["Write", "made.txt"], ["Edit", "made.txt"], ["Read", "made.txt"]])
    assert.ok(seen.every((text) => text.includes("made.txt")), seen.join())
  })
})
