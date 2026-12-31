// What Yinz sends must arrive whole, be recognized, and be answered.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gate, hold, say, shell } from "./lib/model.mjs"
import { assert, sleep, suite, until } from "./lib/scenario.mjs"

const prompts = (pane) => pane.hooks().filter((hook) => hook.hook_event_name === "UserPromptSubmit").map((hook) => hook.prompt)

suite("prompts", {}, (scenario) => {
  scenario("a prompt is answered and archived", async ({ spawn, model }) => {
    const pane = await spawn()
    model.on("capital of France", say("Paris."))
    const result = await pane.prompt("What is the capital of France?")
    assert.equal(result.outcome, "completed")
    assert.equal(result.agents[0].agent.state, "Idle")
    await pane.agrees()
    assert.deepEqual(prompts(pane), ["What is the capital of France?"])
    assert.equal(pane.hooks().at(-1).last_assistant_message, "Paris.")
    const entries = await pane.archive()
    assert.deepEqual(entries.map(({ kind, text }) => [kind, text]), [["prompt", "What is the capital of France?"], ["message", "Paris."]])
    assert.equal(new Set(entries.map((entry) => entry.conversation_turn_id)).size, 1)
  })

  const TEXTS = {
    "several lines": "first line\nsecond line\n\nfourth line",
    "two hundred lines": Array.from({ length: 200 }, (_, i) => `line ${i} of a long prompt`).join("\n"),
    "100 KB on one line": "word ".repeat(20_000) + "end",
    "emoji and wide characters": "héllo 雪 👩‍👩‍👧 ñ e\u0301 — “quotes” \u200Bzero",
    "a leading dash": "- fix the list",
    "leading spaces": "   indented start",
    "tabs": "a\tb\n\tindented with a tab",
    "shell characters": `$HOME "double" 'single' \`back\` \\ && ; | > <`,
    "a trailing backslash": "ends with a backslash \\",
    "a file mention": "look at @README.md please",
    "an email address at the end": "write to bob@example.com",
    "text that looks like a collapsed paste": "[Pasted ~3 lines] is not a paste",
    "an agent mention": "ask @general about it",
    "a URL": "read https://example.com/a?b=c&d=e#f",
      "one character": "?",
  }
  for (const [what, text] of Object.entries(TEXTS)) {
    scenario(`a prompt with ${what} arrives whole`, async ({ spawn, model }) => {
      const pane = await spawn({ cwd: undefined })
      writeFileSync(join(pane.cwd, "README.md"), "read me\n")
        const result = await pane.prompt(text)
      assert.equal(result.outcome, "completed", `${result.message}\n${await pane.describe()}`)
      assert.equal(prompts(pane).length, 1)
      assert.equal(prompts(pane)[0].trim(), text.trim())
      assert.ok(model.requests.some((request) => request.tools && request.text.includes(text.trim())), "the model did not get it")
      await pane.agrees()
    })
  }

  for (const text of ["look at @READ", "ask @general"]) {
    scenario(`a prompt that ends in a mention is submitted: ${JSON.stringify(text)}`, async ({ spawn }) => {
      const pane = await spawn()
      writeFileSync(join(pane.cwd, "README.md"), "read me\n")
      const result = await pane.prompt(text, { timeout: "5s" })
      assert.equal(result.outcome, "completed", `${result.message}\n${await pane.describe()}`)
      assert.deepEqual(prompts(pane), [text])
    })
  }

  // OpenCode takes these words as commands, whoever sends them.
  for (const word of ["exit", "quit", ":q"]) {
    scenario(`the prompt ${JSON.stringify(word)} closes OpenCode, and Yinz notices`, async ({ spawn }) => {
      const pane = await spawn()
      const result = await pane.prompt(word)
      assert.notEqual(result.outcome, "completed")
      await until(async () => (await pane.status()).state !== "Idle", "the agent to be gone")
      assert.equal(pane.names().at(-1), "SessionEnd")
    })
  }

  // Yinz's own rule for a provider's command prefixes. A person can still type them.
  for (const text of ["/etc/hostname is a file", "!ls"]) {
    scenario(`Yinz refuses to send ${JSON.stringify(text)} rather than run a command`, async ({ spawn }) => {
      const pane = await spawn()
      assert.equal((await pane.prompt(text)).outcome, "rejected")
      assert.equal((await pane.prompt("hello")).outcome, "completed")
    })
  }

  const DRAFTS = {
    "a draft": async (pane) => { await pane.type("half a thought") },
    "a draft of several lines": async (pane) => { await pane.type("one"); await pane.keys("Shift Enter"); await pane.type("two") },
    "the command list": async (pane) => { await pane.type("/") },
    "the file list": async (pane) => { await pane.type("look at @") },
    "the command palette": async (pane) => { await pane.keys("Ctrl p") },
    "the session list": async (pane) => { await pane.type("/sessions"); await sleep(300); await pane.keys("Enter") },
    "shell mode": async (pane) => { await pane.type("!") },
    "shell mode with a command": async (pane) => { await pane.type("!"); await sleep(100); await pane.type("touch oops") },
  }
  for (const [what, open] of Object.entries(DRAFTS)) {
    scenario(`a prompt replaces ${what}`, async ({ spawn, model }) => {
      const pane = await spawn()
      assert.equal((await pane.prompt("hello")).outcome, "completed", await pane.describe())
      await open(pane)
      await sleep(500)
      const result = await pane.prompt("the real prompt")
      assert.equal(result.outcome, "completed", `${result.message}\n${await pane.describe()}`)
      assert.deepEqual(prompts(pane), ["hello", "the real prompt"])
      assert.ok(model.requests.some((request) => request.text.includes("the real prompt")))
      await pane.agrees()
    })
  }

  scenario("prompts sent one after another each get their own answer", async ({ spawn, model }) => {
    const pane = await spawn()
    const turns = new Set()
    for (let i = 0; i < 12; i++) {
      const text = model.on(`number ${i}!`, say(`answer ${i}`))
      const result = await pane.prompt(text)
      assert.equal(result.outcome, "completed", `${i}: ${result.message}\n${await pane.describe()}`)
      assert.equal(pane.hooks().at(-1).last_assistant_message, `answer ${i}`)
      turns.add(result.turn_id)
    }
    assert.equal(turns.size, 12)
  })

  scenario("Yinz refuses a prompt while OpenCode is busy or waiting", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("LONG", async (reply) => { reply.say("hm"); await g.wait(); await shell("echo hi")(reply) })
    const { submission_id } = await pane.prompt("LONG", { wait: false })
    await g.reached
    await pane.agrees()
    const busy = await pane.prompt("interrupting", { timeout: "2s" })
    assert.equal(busy.outcome, "rejected")
    g.open()
    await pane.state("Waiting")
    const waiting = await pane.prompt("interrupting", { timeout: "2s" })
    assert.equal(waiting.outcome, "rejected")
    assert.ok((await pane.screen()).includes("Permission required"))
    await pane.keys("Enter")
    await pane.state("Idle")
    assert.equal((await pane.wait(submission_id)).outcome, "completed")
    assert.deepEqual(prompts(pane), ["LONG"])
  })

  scenario("a prompt typed during a turn is archived with that turn", async ({ spawn, model }) => {
    const pane = await spawn()
    const g = gate()
    model.on("START", hold(g))
    await pane.prompt("START", { wait: false })
    await g.reached
    await pane.enter("and one more thing")
    await sleep(500)
    await pane.agrees()
    g.open()
    await pane.state("Idle")
    await pane.agrees()
    assert.deepEqual(prompts(pane), ["START", "and one more thing"])
    assert.deepEqual((await pane.archive()).filter((entry) => entry.kind === "prompt").map((entry) => entry.text), ["START", "and one more thing"])
  })

  scenario("a slash command that starts a turn is recognized", async ({ spawn, model, env }) => {
    const dir = join(env.XDG_CONFIG_HOME, "opencode/commands")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "greet.md"), "---\ndescription: Greet someone\n---\nPlease greet $ARGUMENTS warmly.\n")
    const pane = await spawn()
    model.on("greet Bob warmly", say("Hello Bob!"))
    await pane.enter("/greet Bob")
    await until(() => pane.names().includes("Stop"), "the turn to end", { explain: pane.describe })
    await pane.agrees()
    assert.equal(pane.hooks().at(-1).last_assistant_message, "Hello Bob!")
    assert.equal(prompts(pane).length, 1)
    assert.equal((await pane.prompt("next")).outcome, "completed")
  })

  scenario("a shell command typed with ! leaves the pane usable", async ({ spawn }) => {
    const pane = await spawn()
    await pane.prompt("hello")
    await pane.type("!")
    await sleep(150)
    await pane.enter("echo from-the-shell")
    await pane.shows("from-the-shell")
    await pane.agrees()
    const result = await pane.prompt("after the shell command")
    assert.equal(result.outcome, "completed", `${result.message}\n${await pane.describe()}`)
  })

  for (const text of ["hello from the start", "- fix the list", "two\nlines", "--help"]) {
    scenario(`an opening prompt of ${JSON.stringify(text)} is submitted once`, async ({ spawn }) => {
      const pane = await spawn({ args: [`--prompt=${text}`] })
      await until(() => prompts(pane).length, "the opening prompt", { explain: pane.describe })
      await pane.state("Idle")
      await pane.agrees()
      assert.deepEqual(prompts(pane), [text])
      assert.equal((await pane.prompt("next")).outcome, "completed")
    })
  }
})
