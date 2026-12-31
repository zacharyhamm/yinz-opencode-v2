import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const source = readFileSync(new URL("tui.js", import.meta.url), "utf8")
  .replace("__YINZ_BIN__", '"yinz"')
  .replace("__TOKEN_ENV__", '"YINZ_REMOTE_PANE_TOKEN"')
const load = (text) => import("data:text/javascript," + encodeURIComponent(text))
const { bindKeys, createTracker, openConversation, opensConversation, serialize, default: plugin } = await load(source)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const permission = (sessionID, id) => ({ sessionID, id, action: "shell", resources: [id] })

function fixture(route = { type: "home" }) {
  const sessions = new Map()
  const statuses = new Map()
  const permissions = new Map()
  const forms = new Map()
  const sent = []
  const state = { route, active: {}, model: { providerID: "mock", modelID: "m1" } }
  const ctx = {
    client: { session: { active: async () => state.active } },
    location: { directory: "/work" },
    ui: { router: { current: () => state.route }, model: { current: () => state.model } },
    data: {
      location: { default: () => ({ directory: "/work" }) },
      session: {
        get: (id) => sessions.get(id),
        status: (id) => statuses.get(id) ?? "idle",
        sync: async () => {},
        family: (id) => [...sessions.values()].filter((s) => s.id === id || s.parentID === id).map((s) => s.id),
        permission: { sync: async () => {}, list: (id) => permissions.get(id) },
        form: { sync: async () => {}, list: (id) => forms.get(id) },
      },
    },
  }
  const tracker = createTracker({
    ctx, send: (hook) => sent.push(JSON.parse(JSON.stringify(hook))),
    permissionDelay: 20, busyDelay: 20, opening: () => state.opening,
  })
  let serial = 0
  const event = (type, data, location) => tracker.handle({ id: `evt_${++serial}`, type, data, location })
  const f = {
    ctx, tracker, sent, state, sessions, statuses, permissions, forms, event, session: ctx.data.session, client: ctx.client,
    show(id) { state.route = { type: "session", sessionID: id } },
    create(id, parentID) {
      sessions.set(id, { id, parentID, location: { directory: "/work" }, model: { providerID: "mock", id: "m1", variant: "high" } })
      event("session.created", { sessionID: id, parentID })
    },
    prompt(id, text, message = `msg_${++serial}`) {
      event("session.inbox.enqueued", { sessionID: id, inboxID: message, item: { type: "user", payload: { text } } })
      event("session.execution.started", { sessionID: id })
      event("session.inbox.delivered", { sessionID: id, inboxID: message })
      return message
    },
    call(sessionID, id, name, input, assistantMessageID) {
      event("session.tool.input.started", { sessionID, assistantMessageID, id, name })
      event("session.tool.called", { sessionID, assistantMessageID, id, input })
    },
    ask(sessionID, id) { event("permission.asked", permission(sessionID, id)) },
    reply(sessionID, requestID, reply = "once") { event("permission.replied", { sessionID, requestID, reply }) },
    text(sessionID, assistantMessageID, ordinal, text) {
      event("session.text.ended", { sessionID, assistantMessageID, ordinal, text })
    },
    names: () => sent.map((hook) => hook.hook_event_name),
    take: () => sent.splice(0),
  }
  return f
}

async function conversation() {
  const f = fixture()
  f.tracker.sync()
  f.show("ses_a")
  f.create("ses_a")
  await sleep(0)
  f.take()
  return f
}

test("a turn keeps one turn ID from the prompt to the reply", async () => {
  const f = fixture()
  f.tracker.sync()
  f.show("ses_a")
  f.create("ses_a")
  await sleep(0)
  const message = f.prompt("ses_a", "hello")
  f.event("session.text.ended", { sessionID: "ses_a", assistantMessageID: "msg_r", ordinal: 0, text: "hi" })
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["SessionStart", "SessionStart", "UserPromptSubmit", "MessageDisplay", "Stop"])
  const [home, start, prompt, reply, stop] = f.sent
  assert.equal(home.session_id, "")
  assert.deepEqual([start.session_id, start.source, start.cwd, start.model, start.effort], ["ses_a", "resume", "/work", "mock/m1", "high"])
  assert.equal(prompt.prompt, "hello")
  assert.equal("prompt_id" in prompt, false)
  assert.ok(prompt.turn_id)
  assert.notEqual(prompt.turn_id, message)
  assert.deepEqual([reply.turn_id, stop.turn_id], [prompt.turn_id, prompt.turn_id])
  assert.deepEqual([reply.delta, reply.message_id, stop.last_assistant_message], ["hi", "msg_r:0", "hi"])
})

test("each completed text part matches the serialized batches read by the Yinz SDK", async () => {
  const f = await conversation()
  f.tracker.handle({ id: "exec_1", type: "session.execution.started", data: { sessionID: "ses_a" } })
  f.text("ses_a", "msg_progress", 0, "Checking the files.")
  f.event("form.created", { form: { id: "f", sessionID: "ses_a", title: "Continue?" } })
  f.text("ses_a", "msg_reply", 0, "First part.")
  f.text("ses_a", "msg_reply", 1, "Second part.")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  const batches = JSON.parse(readFileSync(new URL("fixtures/message-display.json", import.meta.url), "utf8"))
  assert.deepEqual(f.sent.filter((hook) => hook.hook_event_name === "MessageDisplay"), batches)
  assert.equal(f.sent.at(-1).last_assistant_message, "First part.\nSecond part.")
})

test("all execution endings assemble only the latest reply in numeric part order", async () => {
  for (const [ending, report] of [["succeeded", "Stop"], ["failed", "StopFailure"], ["interrupted", "Interrupt"]]) {
    const f = await conversation()
    f.create("ses_kid", "ses_a")
    f.prompt("ses_a", "go")
    f.text("ses_a", "earlier", 1, "Progress")
    f.text("ses_a", "reply", 10, "  last\n")
    f.text("ses_a", "reply", 2, "old")
    f.event("session.text.started", { sessionID: "ses_a", assistantMessageID: "reply", ordinal: 0 })
    f.text("ses_a", "reply", 0, " first ")
    f.text("ses_a", "reply", 2, "replacement")
    f.text("ses_kid", "worker", 0, "internal")
    f.event(`session.execution.${ending}`, { sessionID: "ses_a" })
    const terminal = f.sent.at(-1)
    assert.equal(terminal.hook_event_name, report)
    assert.equal(terminal.last_assistant_message, " first \nreplacement\n  last\n")
  }
})

test("an unfinished new assistant message cannot reuse an earlier reply", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.text("ses_a", "earlier", 0, "Progress")
  f.event("session.step.started", { sessionID: "ses_a", assistantMessageID: "new" })
  f.event("session.execution.interrupted", { sessionID: "ses_a" })
  assert.equal("last_assistant_message" in f.sent.at(-1), false)
})

test("a new turn or a switch away and back discards accumulated text", async () => {
  const f = await conversation()
  f.create("ses_b")
  f.prompt("ses_a", "one")
  f.text("ses_a", "m", 0, "before the new turn")
  f.prompt("ses_a", "two")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.equal("last_assistant_message" in f.sent.at(-1), false)
  f.prompt("ses_a", "three")
  f.text("ses_a", "m", 0, "before leaving")
  f.show("ses_b")
  f.tracker.sync()
  f.show("ses_a")
  f.tracker.sync()
  f.text("ses_a", "m", 1, "after returning")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  await sleep(0)
  assert.equal(f.sent.at(-1).last_assistant_message, "after returning")
})

test("a prompt queued before the plugin was reloaded is still reported", async () => {
  const f = await conversation()
  const messages = { i1: { type: "user", text: "queued" }, i2: { type: "synthetic", text: "internal" } }
  f.session.message = { get: (id, message) => id === "ses_a" ? messages[message] : undefined }
  f.event("session.execution.started", { sessionID: "ses_a" })
  for (const inboxID of ["i1", "i2", "i3"]) f.event("session.inbox.delivered", { sessionID: "ses_a", inboxID })
  assert.deepEqual(f.sent.map((h) => [h.hook_event_name, h.prompt]), [["UserPromptSubmit", "queued"]])
})

test("a prompt that steers a running turn shares its turn ID", async () => {
  const f = await conversation()
  f.prompt("ses_a", "one")
  f.event("session.inbox.enqueued", { sessionID: "ses_a", inboxID: "m2", item: { type: "user", payload: { text: "two" } } })
  f.event("session.inbox.delivered", { sessionID: "ses_a", inboxID: "m2" })
  const [one, two] = f.sent
  assert.deepEqual([one.prompt, two.prompt], ["one", "two"])
  assert.ok(f.sent.every((h) => !("prompt_id" in h)))
  assert.equal(one.turn_id, two.turn_id)
})

test("the serialized archive turn keeps prompts, tool lifecycles and the reply together", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  const sessionID = "ses_a"
  for (const [inboxID, text] of [["i1", "inspect"], ["i2", "also check cwd"]]) {
    f.event("session.inbox.enqueued", { sessionID, inboxID, item: { type: "user", payload: { text } } })
    if (inboxID === "i1") f.tracker.handle({ id: "exec_1", type: "session.execution.started", data: { sessionID } })
    f.event("session.inbox.delivered", { sessionID, inboxID })
  }
  const id = "c1"
  f.call(sessionID, id, "read", { path: "a" }, "m1")
  f.call(sessionID, id, "shell", { command: "pwd" }, "m2")
  f.call("ses_kid", id, "shell", { command: "ls" }, "m1")
  f.event("permission.asked", { ...permission(sessionID, "p"), source: { type: "tool", messageID: "m2", id } })
  await sleep(40)
  f.reply(sessionID, "p")
  f.event("session.tool.failed", { sessionID, assistantMessageID: "m2", id, error: { message: "exit 1" } })
  f.event("session.tool.success", { sessionID, assistantMessageID: "m1", id, content: [{ type: "text", text: "body" }] })
  f.event("session.tool.success", { sessionID: "ses_kid", assistantMessageID: "m1", id, content: [{ type: "text", text: "a" }] })
  f.text(sessionID, "m3", 0, "done")
  f.state.route = { type: "plugin", name: "stats" }
  f.tracker.sync()
  f.event("session.execution.succeeded", { sessionID })
  f.show(sessionID)
  f.tracker.sync()
  await sleep(0)
  const turn = JSON.parse(readFileSync(new URL("fixtures/turn.json", import.meta.url), "utf8"))
  assert.deepEqual(f.sent, turn)
})

test("a delivered prompt with a missed execution start never exports its inbox ID", async () => {
  const f = await conversation()
  const item = { sessionID: "ses_a", inboxID: "inbox" }
  f.event("session.inbox.enqueued", { ...item, item: { type: "user", payload: { text: "go" } } })
  f.event("session.inbox.delivered", item)
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["UserPromptSubmit", "Stop"])
  assert.ok(f.sent[0].turn_id)
  assert.notEqual(f.sent[0].turn_id, item.inboxID)
  assert.equal(f.sent[1].turn_id, f.sent[0].turn_id)
  assert.equal("prompt_id" in f.sent[0], false)
})

test("message-scoped questions match the right form even when answered in reverse order", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  const sessionID = "ses_a"
  const id = "same"
  const input = (question) => ({ questions: [{ question }] })
  f.call(sessionID, id, "question", input("First?"), "m1")
  f.call(sessionID, id, "question", input("Second?"), "m2")
  for (const messageID of ["m2", "m1"]) {
    const form = { id: messageID, sessionID, metadata: { kind: "question", tool: { id, messageID } } }
    f.event("form.created", { form })
    f.event("form.replied", { id: form.id, sessionID })
    f.event("session.tool.success", { sessionID, assistantMessageID: messageID, id })
  }
  const questions = f.sent.filter((h) => h.tool_use_id)
  assert.deepEqual(questions.map((h) => h.tool_input), [input("Second?"), input("Second?"), input("First?"), input("First?")])
  assert.equal(questions[0].tool_use_id, questions[1].tool_use_id)
  assert.equal(questions[2].tool_use_id, questions[3].tool_use_id)
  assert.notEqual(questions[0].tool_use_id, questions[2].tool_use_id)
})

test("missing message IDs match only one unambiguous call in the requesting session", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.prompt("ses_a", "go")
  f.take()
  const sessionID = "ses_a"
  const id = "same"
  f.call(sessionID, id, "shell", { command: "one" }, "m1")
  f.call(sessionID, id, "shell", { command: "two" }, "m2")
  f.call("ses_kid", id, "shell", { command: "worker" }, "m2")
  const [first, second, worker] = f.take()
  assert.equal(new Set([first, second, worker].map((h) => h.tool_use_id)).size, 3)
  f.event("session.tool.success", { sessionID, id })
  f.event("session.tool.failed", { sessionID, assistantMessageID: "unknown", id })
  assert.deepEqual(f.sent, [])
  f.event("permission.asked", { ...permission(sessionID, "fallback"), source: { id } })
  await sleep(40)
  assert.deepEqual(f.sent[0].tool_input, { command: "fallback" })
  assert.equal(f.sent[0].tool_use_id, undefined)
  f.reply(sessionID, "fallback")
  f.event("form.created", { form: { sessionID, id: "q", title: "Fallback?", metadata: { kind: "question", tool: { id } } } })
  assert.equal(f.sent.at(-1).hook_event_name, "Elicitation")
  assert.equal(f.sent.at(-1).message, "Fallback?")
  f.event("form.replied", { sessionID, id: "q" })
  f.event("session.tool.success", { sessionID, assistantMessageID: "m1", id })
  assert.equal(f.sent.at(-1).tool_use_id, first.tool_use_id)
  f.event("permission.asked", { ...permission(sessionID, "missing"), source: { id, messageID: "unknown" } })
  await sleep(40)
  assert.deepEqual(f.sent.at(-1).tool_input, { command: "missing" })
  assert.notEqual(f.sent.at(-1).tool_use_id, second.tool_use_id)
  f.reply(sessionID, "missing")
  f.event("permission.asked", { ...permission(sessionID, "p"), source: { id } })
  await sleep(40)
  assert.deepEqual(f.sent.at(-1).tool_input, second.tool_input)
  assert.equal(f.sent.at(-1).tool_use_id, second.tool_use_id)
  f.reply(sessionID, "p")
  f.event("session.tool.success", { sessionID, id })
  assert.equal(f.sent.at(-1).tool_use_id, second.tool_use_id)
})

test("other conversations on the shared server are ignored", async () => {
  const f = await conversation()
  f.create("ses_other")
  f.prompt("ses_other", "not here")
  f.call("ses_other", "c1", "shell", { command: "ls" })
  f.event("permission.asked", { id: "p1", sessionID: "ses_other", action: "shell", resources: ["ls"] })
  f.event("session.execution.succeeded", { sessionID: "ses_other" })
  assert.deepEqual(f.sent, [])
})

test("tools use the names and fields Yinz knows", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  f.call("ses_a", "c1", "read", { path: "/work/a.txt", limit: 3 })
  f.event("session.tool.success", { sessionID: "ses_a", id: "c1", content: [{ type: "text", text: "body" }, { type: "file" }] })
  f.call("ses_a", "c2", "shell", { command: "false" })
  f.event("session.tool.failed", { sessionID: "ses_a", id: "c2", error: { message: "exit 1" } })
  assert.deepEqual(f.names(), ["PreToolUse", "PostToolUse", "PreToolUse", "PostToolUseFailure"])
  assert.deepEqual([f.sent[0].tool_name, f.sent[0].tool_input], ["Read", { file_path: "/work/a.txt", limit: 3 }])
  assert.equal(f.sent[1].tool_response, "body")
  assert.deepEqual([f.sent[3].tool_name, f.sent[3].error], ["Bash", "exit 1"])
})

test("a permission request waits for a person and then resumes", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.call("ses_a", "c1", "shell", { command: "ls" })
  f.take()
  f.event("permission.asked", { id: "p1", sessionID: "ses_a", action: "shell", resources: ["ls"], source: { type: "tool", id: "c1" } })
  assert.deepEqual(f.sent, [])
  await sleep(40)
  // Another tool finishing must not hide the request.
  f.call("ses_a", "c2", "read", { path: "b" })
  f.event("permission.replied", { sessionID: "ses_a", requestID: "p1", reply: "once" })
  assert.deepEqual(f.names(), ["PermissionRequest", "PreToolUse", "ElicitationResult"])
  assert.deepEqual([f.sent[0].tool_name, f.sent[0].tool_input], ["Bash", { command: "ls" }])
  assert.equal(f.sent[1].archive_only, true)
})

test("a request from inside a program names the tool that is being approved", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.call("ses_a", "c1", "execute", { code: "await tools.github.delete_repo({})" }, "m1")
  f.take()
  const source = { type: "tool", messageID: "m1", id: "c1" }
  f.event("permission.asked", { id: "p1", sessionID: "ses_a", action: "github_delete_repo", resources: ["*"], source })
  f.event("permission.asked", { id: "p2", sessionID: "ses_a", action: "shell", resources: ["rm -r build"], source })
  await sleep(40)
  f.reply("ses_a", "p1")
  assert.deepEqual(f.sent.map((h) => [h.tool_name, h.tool_input]),
    [["github_delete_repo", { resource: "*" }], ["Bash", { command: "rm -r build" }]])
})

test("automatic approval never asks for a person", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  f.event("permission.asked", { id: "p1", sessionID: "ses_a", action: "shell", resources: ["ls"] })
  f.event("permission.replied", { sessionID: "ses_a", requestID: "p1", reply: "once" })
  await sleep(40)
  assert.deepEqual(f.sent, [])
})

test("a second approval stays in the background until the first is answered", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  f.ask("ses_a", "first")
  f.ask("ses_a", "second")
  await sleep(40)
  assert.deepEqual(f.names(), ["PermissionRequest"])
  assert.equal(f.sent[0].tool_input.command, "first")
  f.reply("ses_a", "first")
  assert.equal(f.sent[1].tool_input.command, "second")
  f.reply("ses_a", "second", "reject")
  assert.deepEqual(f.names(), ["PermissionRequest", "PermissionRequest", "PermissionDenied"])
})

test("submitting a prompt restores the foreground approval and a background reply is silent", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.ask("ses_a", "first")
  f.ask("ses_a", "second")
  await sleep(40)
  f.take()
  f.prompt("ses_a", "go on")
  f.reply("ses_a", "second", "reject")
  assert.deepEqual(f.names(), ["UserPromptSubmit", "PermissionRequest"])
  assert.equal(f.sent[1].tool_input.command, "first")
  assert.equal(f.sent[1].turn_id, f.sent[0].turn_id)
  f.reply("ses_a", "first")
  assert.equal(f.sent.at(-1).hook_event_name, "ElicitationResult")
})

test("a worker approval stays visible, then replacements follow parent, family and request order", async () => {
  const f = await conversation()
  f.create("ses_first", "ses_a")
  f.create("ses_second", "ses_a")
  f.prompt("ses_a", "go")
  f.take()
  f.ask("ses_second", "visible")
  f.ask("ses_second", "last")
  f.ask("ses_first", "b")
  f.ask("ses_first", "a")
  f.ask("ses_a", "parent")
  await sleep(40)
  assert.deepEqual(f.sent.map((h) => h.tool_input.command), ["visible"])
  f.permissions.set("ses_first", [permission("ses_first", "a"), permission("ses_first", "b")])
  f.reply("ses_second", "visible")
  assert.equal(f.sent.at(-1).tool_input.command, "parent")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["PermissionRequest", "PermissionRequest", "PermissionRequest"])
  assert.equal(f.sent[2].turn_id, undefined)
  assert.equal(f.sent[2].tool_input.command, "a")
  f.reply("ses_first", "a")
  assert.equal(f.sent.at(-1).tool_input.command, "b")
  f.event("session.execution.succeeded", { sessionID: "ses_first" })
  assert.equal(f.sent.at(-1).tool_input.command, "last")
  f.reply("ses_second", "last")
  assert.equal(f.sent.at(-1).hook_event_name, "Stop")
})

test("eligible permissions take precedence over the first pending form", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  f.event("form.created", { form: { id: "one", sessionID: "ses_a", title: "First" } })
  f.ask("ses_a", "automatic")
  f.reply("ses_a", "automatic")
  f.ask("ses_a", "manual")
  assert.deepEqual(f.names(), ["Elicitation"])
  await sleep(40)
  f.event("form.created", { form: { id: "two", sessionID: "ses_a", title: "Second" } })
  assert.deepEqual(f.names(), ["Elicitation", "PermissionRequest"])
  assert.equal(f.sent[1].tool_input.command, "manual")
  f.reply("ses_a", "manual")
  f.event("form.replied", { sessionID: "ses_a", id: "one" })
  assert.deepEqual(f.sent.slice(2).map((h) => h.message), ["First", "Second"])
})

test("questions and other forms carry their text", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  const input = { questions: [{ question: "Which color?" }] }
  f.call("ses_a", "c1", "question", input)
  assert.deepEqual(f.sent, [])
  f.event("form.created", { form: { id: "f1", sessionID: "ses_a", title: "Questions", metadata: { kind: "question", tool: { id: "c1" } }, fields: [] } })
  f.event("form.replied", { id: "f1", sessionID: "ses_a", answer: {} })
  f.event("form.created", { form: { id: "f2", sessionID: "ses_a", title: "Sign in", fields: [{ title: "Token" }] } })
  assert.deepEqual(f.names(), ["PreToolUse", "ElicitationResult", "Elicitation"])
  assert.deepEqual([f.sent[0].tool_name, f.sent[0].tool_input], ["AskUserQuestion", input])
  assert.equal(f.sent[2].message, "Token")
})

test("an MCP server's form waits in every conversation of its location", async () => {
  const f = await conversation()
  const form = { id: "m", sessionID: "global", title: "elicit is requesting input", fields: [{ description: "Your name" }] }
  const here = { directory: "/work" }
  f.prompt("ses_a", "go")
  f.take()
  for (const elsewhere of [undefined, { directory: "/other" }, { ...here, workspaceID: "wrk_1" }]) {
    f.event("form.created", { form }, elsewhere)
  }
  assert.deepEqual(f.sent, [])
  f.event("form.created", { form }, here)
  f.event("form.replied", { id: "m", sessionID: "global", answer: {} }, here)
  assert.deepEqual(f.names(), ["Elicitation", "ElicitationResult"])
  assert.deepEqual([f.sent[0].session_id, f.sent[0].message], ["ses_a", "Your name"])
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  f.take()

  const places = []
  f.session.form.sync = async (id, place) => { if (id === "global") places.push(place) }
  f.forms.set("global", [form])
  f.create("ses_b")
  f.show("ses_b")
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.sent.map((h) => [h.hook_event_name, h.session_id]), [["Elicitation", "ses_b"]])
  f.state.route = { type: "home" }
  f.tracker.sync()
  await sleep(0)
  f.event("form.cancelled", { id: "m", sessionID: "global" }, here)
  assert.deepEqual(f.sent.slice(1).map((h) => [h.hook_event_name, h.session_id]),
    [["SessionStart", ""], ["Elicitation", ""], ["SessionStart", ""]])
  assert.deepEqual(places, [here, here])
})

test("an OpenCode without location forms still becomes idle", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.session.form.sync = async (id) => { if (id === "global") throw new Error("not supported") }
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionStart"])
})

test("a subagent's tools are archived and its requests wait in the parent", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.prompt("ses_kid", "internal")
  f.call("ses_kid", "c1", "shell", { command: "ls" })
  f.event("session.text.ended", { sessionID: "ses_kid", assistantMessageID: "m", ordinal: 0, text: "internal" })
  assert.deepEqual(f.names(), ["PreToolUse"])
  assert.deepEqual([f.sent[0].session_id, f.sent[0].agent_id, f.sent[0].archive_only], ["ses_a", "ses_kid", true])
  f.take()
  f.event("permission.asked", { id: "p1", sessionID: "ses_kid", action: "shell", resources: ["ls"] })
  await sleep(40)
  f.event("session.execution.succeeded", { sessionID: "ses_kid" })
  f.event("permission.replied", { sessionID: "ses_kid", requestID: "p1", reply: "once" })
  // The parent's turn had already ended, so it goes back to idle.
  assert.deepEqual(f.names(), ["PermissionRequest", "SessionStart"])
  assert.equal(f.sent[0].session_id, "ses_a")
})

test("a parent's stop preserves a delayed worker approval and its tool through completion", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  const turn = f.sent[0].turn_id
  f.create("ses_kid", "ses_a")
  f.prompt("ses_kid", "internal")
  f.call("ses_kid", "c1", "shell", { command: "ls", cwd: "/tmp" })
  f.call("ses_a", "c1", "read", { path: "a" })
  f.event("permission.asked", { id: "p", sessionID: "ses_kid", action: "shell", source: { id: "c1" } })
  f.event("session.text.ended", { sessionID: "ses_a", text: "done" })
  f.take()
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.sent, [], "idle would invite a prompt while the request may appear")
  await sleep(40)
  f.event("permission.replied", { sessionID: "ses_kid", requestID: "p", reply: "once" })
  f.event("session.tool.success", { sessionID: "ses_a", id: "c1" })
  f.event("session.tool.success", { sessionID: "ses_kid", id: "c1", content: [{ type: "text", text: "ok" }] })
  assert.deepEqual(f.names(), ["PermissionRequest", "Stop", "PostToolUse"])
  const [wait, stop, tool] = f.sent
  assert.deepEqual([wait.session_id, wait.turn_id, wait.tool_input], ["ses_a", undefined, { command: "ls", cwd: "/tmp" }])
  assert.deepEqual([stop.turn_id, stop.last_assistant_message, stop.archive_only], [turn, "done", undefined])
  assert.deepEqual([tool.agent_id, tool.archive_only, tool.tool_name, tool.tool_response], ["ses_kid", true, "Bash", "ok"])
})

test("parent failure and interruption keep visible worker requests and clear only the parent's", async () => {
  for (const [ending, report] of [["failed", "StopFailure"], ["interrupted", "Interrupt"]]) {
    const f = await conversation()
    f.prompt("ses_a", "go")
    f.create("ses_kid", "ses_a")
    f.create("ses_sibling", "ses_a")
    f.event("form.created", { form: { id: "f1", sessionID: "ses_sibling", title: "Sibling" } })
    f.event("permission.asked", { id: "p", sessionID: "ses_kid", action: "shell", resources: ["ls"] })
    await sleep(40)
    assert.equal(f.names().at(-1), "PermissionRequest")
    assert.deepEqual(f.sent.at(-1).tool_input, { command: "ls" })
    f.take()
    f.event("form.created", { form: { id: "f2", sessionID: "ses_a", title: "Parent" } })
    f.event(`session.execution.${ending}`, { sessionID: "ses_a", error: { message: "failed" } })
    assert.deepEqual(f.names(), [])
    f.event("session.execution.interrupted", { sessionID: "ses_kid" })
    assert.equal(f.sent.at(-1).message, "Sibling")
    f.event("form.cancelled", { sessionID: "ses_sibling", id: "f1" })
    assert.deepEqual(f.names(), ["Elicitation", report])
    assert.equal(f.sent[1].archive_only, undefined)
  }
})

test("an automatic reply after a parent stop restores idle unless a new turn has started", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.prompt("ses_a", "one")
  f.take()
  f.event("permission.asked", { id: "p1", sessionID: "ses_kid", action: "shell" })
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  f.event("permission.replied", { sessionID: "ses_kid", requestID: "p1", reply: "once" })
  assert.deepEqual(f.names(), ["Stop"])
  assert.equal(f.sent[0].archive_only, undefined)
  f.prompt("ses_a", "two")
  const two = f.sent.at(-1).turn_id
  f.event("permission.asked", { id: "p2", sessionID: "ses_kid", action: "shell" })
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  f.prompt("ses_a", "three")
  f.take()
  f.event("permission.replied", { sessionID: "ses_kid", requestID: "p2", reply: "once" })
  await sleep(40)
  assert.deepEqual(f.sent, [])
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["Stop", "Stop"])
  assert.equal(f.sent[0].turn_id, two, "the held ending comes first")
})

test("opening a subagent's session stays in the conversation", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.show("ses_kid")
  f.tracker.sync()
  assert.deepEqual(f.sent, [])
})

test("a turn without a prompt is still busy", async () => {
  const f = await conversation()
  f.event("session.execution.started", { sessionID: "ses_a" })
  assert.deepEqual(f.sent, [])
  await sleep(40)
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["PreInvocation", "Stop"])
  assert.equal(f.sent[0].turn_id, f.sent[1].turn_id)
})

test("failed and interrupted turns say so and drop their requests", async () => {
  const f = await conversation()
  f.prompt("ses_a", "one")
  f.event("permission.asked", { id: "p1", sessionID: "ses_a", action: "shell", resources: ["ls"] })
  f.event("session.execution.interrupted", { sessionID: "ses_a", reason: "user" })
  f.prompt("ses_a", "two")
  f.event("session.execution.failed", { sessionID: "ses_a", error: { message: "no route" } })
  await sleep(40)
  assert.deepEqual(f.names(), ["UserPromptSubmit", "Interrupt", "UserPromptSubmit", "StopFailure"])
  assert.equal(f.sent[3].error, "no route")
  assert.notEqual(f.sent[0].turn_id, f.sent[2].turn_id)
})

test("moving between conversations follows the screen", async () => {
  const f = await conversation()
  f.create("ses_b")
  f.prompt("ses_b", "elsewhere")
  assert.deepEqual(f.sent, [])
  f.show("ses_b")
  f.tracker.sync()
  await sleep(40)
  f.event("session.execution.succeeded", { sessionID: "ses_b" })
  f.state.route = { type: "home" }
  f.tracker.sync()
  assert.deepEqual(f.sent.map((h) => [h.hook_event_name, h.session_id]), [
    ["PreInvocation", "ses_b"], ["Stop", "ses_b"], ["SessionStart", ""],
  ])
})

test("a conversation that is already waiting is reported when it opens", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.statuses.set("ses_a", "running")
  f.permissions.set("ses_a", [{ id: "p1", sessionID: "ses_a", action: "shell", resources: ["ls"] }])
  f.tracker.sync()
  assert.deepEqual(f.names(), ["PreInvocation"])
  await sleep(60)
  assert.deepEqual(f.names(), ["PreInvocation", "PermissionRequest"])
  assert.ok(f.sent[0].turn_id)
  assert.equal(f.sent[1].turn_id, f.sent[0].turn_id)
})

test("attachment holds idle through the last request read and the automatic approval delay", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  const gate = Promise.withResolvers()
  f.session.permission.sync = () => gate.promise
  f.permissions.set("ses_a", [permission("ses_a", "auto")])
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.sent, [])
  gate.resolve()
  await sleep(0)
  assert.deepEqual(f.sent, [])
  f.reply("ses_a", "auto")
  assert.deepEqual(f.names(), ["SessionStart"])
  assert.equal(f.sent[0].source, "startup")
})

test("returning to a conversation restores its questions, forms and discovered workers' requests", async () => {
  const f = await conversation()
  f.create("ses_b")
  f.show("ses_b")
  f.tracker.sync()
  f.take()
  const synced = []
  f.session.sync = async (id, options) => {
    if (id === "ses_a" && options?.children) f.sessions.set("ses_kid", { id: "ses_kid", parentID: id })
  }
  f.session.form.sync = async (id) => synced.push(`form ${id}`)
  f.session.permission.sync = async (id) => synced.push(`permission ${id}`)
  f.statuses.set("ses_a", "running")
  f.forms.set("ses_a", [
    { id: "q", sessionID: "ses_a", metadata: { kind: "question", tool: { id: "c1" } }, fields: [{ description: "Which color?" }] },
    { id: "f", sessionID: "ses_a", title: "Sign in" },
  ])
  f.forms.set("ses_kid", [{ id: "f2", sessionID: "ses_kid", title: "Worker" }])
  f.permissions.set("ses_kid", [{ id: "p", sessionID: "ses_kid", action: "read", resources: ["a.txt"] }])
  f.forms.set("ses_b", [{ id: "other", sessionID: "ses_b", title: "Elsewhere" }])
  f.show("ses_a")
  f.tracker.sync()
  await sleep(40)
  assert.deepEqual(synced.sort(), ["form global", "form ses_a", "form ses_kid", "permission ses_a", "permission ses_kid"])
  assert.deepEqual(f.names(), ["PreInvocation", "Elicitation", "PermissionRequest"])
  assert.equal(f.sent[1].message, "Which color?")
  assert.ok(f.sent.every((h) => h.session_id === "ses_a"))
  assert.deepEqual(f.sent.at(-1).tool_input, { file_path: "a.txt" })
  f.event("permission.replied", { sessionID: "ses_kid", requestID: "p", reply: "once" })
  f.event("form.replied", { sessionID: "ses_a", id: "q" })
  f.event("form.cancelled", { sessionID: "ses_a", id: "f" })
  assert.deepEqual(f.sent.slice(3).map((h) => h.message), ["Which color?", "Sign in", "Worker"])
})

test("out-of-order permission reads restore the parent first and skip closed worker requests", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.sessions.set("ses_first", { id: "ses_first", parentID: "ses_a" })
  f.sessions.set("ses_second", { id: "ses_second", parentID: "ses_a" })
  f.session.family = () => ["ses_first", "ses_a", "ses_second"]
  f.permissions.set("ses_a", [permission("ses_a", "parent")])
  f.permissions.set("ses_first", [permission("ses_first", "first")])
  f.permissions.set("ses_second", [permission("ses_second", "closed"), permission("ses_second", "second")])
  const parent = Promise.withResolvers()
  const first = Promise.withResolvers()
  f.session.permission.sync = async (id) => {
    if (id === "ses_a") await parent.promise
    if (id === "ses_first") await first.promise
  }
  f.tracker.sync()
  await sleep(40)
  f.reply("ses_second", "closed")
  first.resolve()
  await sleep(40)
  assert.deepEqual(f.names(), [])
  parent.resolve()
  await sleep(40)
  assert.deepEqual(f.names(), ["PermissionRequest"])
  f.reply("ses_a", "parent")
  f.reply("ses_first", "first")
  assert.deepEqual(f.sent.map((h) => h.tool_input.command), ["parent", "first", "second"])
  f.reply("ses_second", "second")
  assert.equal(f.sent.at(-1).hook_event_name, "SessionStart")
})

test("a restored worker request defers idle while the parent's permission list is still loading", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.sessions.set("ses_kid", { id: "ses_kid", parentID: "ses_a" })
  const parent = Promise.withResolvers()
  f.session.permission.sync = (id) => id === "ses_a" ? parent.promise : Promise.resolve()
  f.permissions.set("ses_kid", [permission("ses_kid", "worker")])
  f.tracker.sync()
  f.prompt("ses_a", "go")
  await sleep(0)
  f.take()
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  f.reply("ses_kid", "worker")
  parent.resolve()
  await sleep(40)
  assert.deepEqual(f.names(), ["Stop"])
  assert.equal(f.sent[0].archive_only, undefined)
})

test("one failed sync does not suppress other pending requests on initial attachment", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.sessions.set("ses_kid", { id: "ses_kid", parentID: "ses_a" })
  f.session.sync = async () => { throw new Error("family refresh failed") }
  f.session.permission.sync = async () => { throw new Error("permission refresh failed") }
  f.forms.set("ses_kid", [{ id: "f", sessionID: "ses_kid", title: "Sign in" }])
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["Elicitation"])
  assert.equal(f.sent[0].message, "Sign in")
})

test("live events take precedence over pending request snapshots", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.sessions.set("ses_kid", { id: "ses_kid", parentID: "ses_a" })
  const gate = Promise.withResolvers()
  f.session.form.sync = f.session.permission.sync = () => gate.promise
  const live = { id: "live", sessionID: "ses_a", title: "Open" }
  f.forms.set("ses_a", [live, { ...live, id: "answered" }, { ...live, id: "cancelled" }])
  f.forms.set("ses_kid", [{ id: "stale", sessionID: "ses_kid", title: "Already stopped" }])
  f.permissions.set("ses_a", [{ id: "p", sessionID: "ses_a", action: "shell" }])
  f.tracker.sync()
  f.event("form.created", { form: live })
  f.event("form.replied", { sessionID: "ses_a", id: "answered" })
  f.event("form.cancelled", { sessionID: "ses_a", id: "cancelled" })
  f.event("permission.replied", { sessionID: "ses_a", requestID: "p", reply: "once" })
  f.event("session.execution.succeeded", { sessionID: "ses_kid" })
  gate.resolve()
  await sleep(40)
  assert.deepEqual(f.names(), ["Elicitation"])
  assert.equal(f.sent[0].message, "Open")
})

test("a live form that triggers the initial attachment survives an empty cached list", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  f.event("form.created", { form: { sessionID: "ses_a", id: "q", title: "Continue?" } })
  await sleep(0)
  assert.deepEqual(f.names(), ["Elicitation"])
  f.event("form.replied", { sessionID: "ses_a", id: "q" })
  assert.deepEqual(f.names(), ["Elicitation", "SessionStart"])
})

test("stale reads cannot restore requests after switching away and back or stopping", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  f.session.form.sync = () => first.promise
  f.forms.set("ses_a", [{ id: "f", sessionID: "ses_a", title: "Old" }])
  f.tracker.sync()
  f.state.route = { type: "home" }
  f.tracker.sync()
  f.session.form.sync = () => second.promise
  f.show("ses_a")
  f.tracker.sync()
  f.take()
  first.resolve()
  await sleep(0)
  assert.deepEqual(f.sent, [])
  f.tracker.stop()
  second.resolve()
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionEnd"])
})

test("nothing is reported until OpenCode can take a prompt", async () => {
  const f = fixture()
  const model = f.state.model
  f.state.model = undefined
  f.create("ses_a")
  f.show("ses_a")
  f.tracker.sync()
  assert.deepEqual(f.names(), [])
  f.state.model = model
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionStart"])
  assert.equal(f.sent[0].session_id, "ses_a")
})

test("connection and creation events cannot announce home while eager setup is opening a session", async () => {
  const f = fixture()
  f.state.opening = true
  f.event("server.connected")
  f.create("ses_a")
  await sleep(0)
  assert.deepEqual(f.sent, [])
  f.show("ses_a")
  f.state.opening = false
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionStart"])
  assert.equal(f.sent[0].session_id, "ses_a")
})

test("a running conversation is reported even without a model", () => {
  const f = fixture()
  f.state.model = undefined
  f.create("ses_a")
  f.show("ses_a")
  f.prompt("ses_a", "hello")
  assert.deepEqual(f.names(), ["PreInvocation", "UserPromptSubmit"])
})

test("a reconnect forgets offline endings, stale tools and waits without inventing a Stop", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.create("ses_b")
  f.prompt("ses_a", "go")
  f.prompt("ses_b", "elsewhere")
  f.call("ses_a", "c", "shell", { command: "pwd" })
  f.call("ses_kid", "c", "read", { path: "old" })
  f.text("ses_a", "m", 0, "progress")
  f.event("form.created", { form: { id: "q", sessionID: "ses_a", title: "Old" } })
  f.ask("ses_kid", "vanished")
  f.take()
  // The TUI cache has not caught up yet.
  f.statuses.set("ses_a", "running")
  const gate = Promise.withResolvers()
  f.session.form.sync = () => gate.promise
  f.event("server.connected")
  await sleep(0)
  assert.deepEqual(f.sent, [])
  gate.resolve()
  await sleep(40)
  f.event("session.tool.success", { sessionID: "ses_a", id: "c" })
  f.event("session.tool.success", { sessionID: "ses_kid", id: "c" })
  assert.deepEqual(f.names(), ["SessionStart"])
  assert.equal(f.sent[0].source, "resume")
  assert.equal(f.sent[0].turn_id, undefined)
  f.show("ses_b")
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionStart", "SessionStart"])
})

test("reconnection preserves continuing turns, message parts and active workers' tools", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.prompt("ses_a", "go")
  const turn = f.sent[0].turn_id
  f.call("ses_a", "c", "shell", { command: "pwd" })
  f.call("ses_kid", "c", "read", { path: "a" })
  f.text("ses_a", "m", 0, "before")
  f.event("form.created", { form: { id: "q", sessionID: "ses_a", title: "Old" } })
  f.take()
  f.state.active = { ses_a: { type: "running" }, ses_kid: { type: "running" } }
  f.event("server.connected")
  await sleep(0)
  f.event("session.tool.success", { sessionID: "ses_a", id: "c" })
  f.event("session.tool.success", { sessionID: "ses_kid", id: "c" })
  f.text("ses_a", "m", 1, "after")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["PreInvocation", "PostToolUse", "PostToolUse", "MessageDisplay", "Stop"])
  assert.ok(f.sent.filter((h) => !h.agent_id).every((h) => h.turn_id === turn))
  assert.deepEqual([f.sent[2].agent_id, f.sent[2].archive_only], ["ses_kid", true])
  assert.equal(f.sent.at(-1).last_assistant_message, "before\nafter")
})

test("a reconnect discovers a new execution and restores its worker's requests", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.state.active = { ses_a: { type: "running" }, ses_kid: { type: "running" } }
  f.forms.set("ses_kid", [{ id: "q", sessionID: "ses_kid", title: "Which one?" }])
  f.permissions.set("ses_kid", [permission("ses_kid", "ls")])
  f.event("server.connected")
  await sleep(40)
  assert.deepEqual(f.names(), ["PreInvocation", "Elicitation", "PermissionRequest"])
  f.forms.clear()
  f.permissions.clear()
  f.event("server.connected")
  await sleep(0)
  f.text("ses_a", "m", 0, "done")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names().slice(3), ["PreInvocation", "MessageDisplay", "Stop"])
  assert.ok(f.sent[0].turn_id)
  assert.ok(f.sent.every((h) => h.turn_id === f.sent[0].turn_id))
})

test("a reconnect finds the request of a nested worker that started offline", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  // OpenCode's family read lists direct children, so the nested worker is only an active ID.
  const offline = { ses_deep: { id: "ses_deep", parentID: "ses_mid" }, ses_mid: { id: "ses_mid", parentID: "ses_kid" } }
  f.session.sync = async (id) => {
    if (id === "ses_gone") throw new Error("not found")
    if (offline[id]) f.sessions.set(id, offline[id])
  }
  f.state.active = { ses_deep: { type: "running" }, ses_gone: { type: "running" } }
  f.permissions.set("ses_deep", [permission("ses_deep", "ls")])
  f.event("server.connected")
  await sleep(40)
  assert.deepEqual(f.names(), ["PermissionRequest"])
  f.reply("ses_deep", "ls")
  assert.deepEqual(f.names(), ["PermissionRequest", "SessionStart"])
})

test("progress from an offline start can arrive before the active snapshot", async () => {
  const f = await conversation()
  const read = Promise.withResolvers()
  f.state.active = read.promise
  f.event("server.connected")
  f.text("ses_a", "m", 0, "before")
  f.call("ses_a", "c", "read", { path: "file" }, "m")
  read.resolve({ ses_a: { type: "running" } })
  await sleep(0)
  f.event("session.tool.success", { sessionID: "ses_a", id: "c", assistantMessageID: "m" })
  f.text("ses_a", "m", 1, "after")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["PreInvocation", "MessageDisplay", "PreToolUse", "PostToolUse", "MessageDisplay", "Stop"])
  assert.ok(f.sent[0].turn_id)
  assert.ok(f.sent.every((h) => h.turn_id === f.sent[0].turn_id))
  assert.equal(f.sent.at(-1).last_assistant_message, "before\nafter")
})

test("an offline parent ending cannot expose idle while a worker awaits permission", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.prompt("ses_a", "go")
  f.take()
  f.state.active = { ses_kid: { type: "running" } }
  f.permissions.set("ses_kid", [permission("ses_kid", "ls")])
  f.event("server.connected")
  await sleep(40)
  assert.deepEqual(f.names(), ["PermissionRequest"])
  assert.equal(f.sent[0].turn_id, undefined)
  f.reply("ses_kid", "ls")
  assert.deepEqual(f.names(), ["PermissionRequest", "SessionStart"])
})

test("live execution changes and new requests win over late reconnect snapshots", async () => {
  const f = await conversation()
  const read = Promise.withResolvers()
  f.state.active = read.promise
  f.event("server.connected")
  f.prompt("ses_a", "new")
  f.call("ses_a", "c", "read", { path: "a" })
  f.event("form.created", { form: { id: "q", sessionID: "ses_a", title: "New" } })
  read.resolve({})
  await sleep(0)
  f.event("session.tool.success", { sessionID: "ses_a", id: "c" })
  assert.deepEqual(f.names(), ["UserPromptSubmit", "PreToolUse", "Elicitation", "PostToolUse"])
  assert.equal(f.sent.at(-1).archive_only, true)
  assert.ok(f.sent.every((h) => h.turn_id === f.sent[0].turn_id))
  const older = Promise.withResolvers()
  f.state.active = older.promise
  f.event("server.connected")
  f.forms.set("ses_a", [{ id: "q", sessionID: "ses_a", title: "Old" }])
  f.event("session.execution.interrupted", { sessionID: "ses_a" })
  older.resolve({ ses_a: { type: "running" } })
  await sleep(40)
  assert.deepEqual(f.names().slice(4), ["Interrupt"])
})

test("switching, shutdown or a newer reconnect invalidates the outstanding active read", async () => {
  for (const action of ["switch", "stop", "reconnect"]) {
    const f = await conversation()
    f.create("ses_b")
    const old = Promise.withResolvers()
    f.state.active = old.promise
    f.event("server.connected")
    f.state.active = {}
    if (action === "switch") {
      f.show("ses_b")
      f.tracker.sync()
    } else if (action === "stop") f.tracker.stop()
    else f.event("server.connected")
    await sleep(0)
    f.take()
    old.resolve({ ses_a: { type: "running" }, ses_b: { type: "running" } })
    await sleep(40)
    f.tracker.sync()
    assert.deepEqual(f.sent, [], action)
  }
})

test("failed and malformed reconnect reads preserve state and retry on a later poll", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.call("ses_a", "c", "shell", { command: "pwd" })
  const turn = f.sent[0].turn_id
  f.take()
  let reads = 0
  const gate = Promise.withResolvers()
  f.client.session.active = async () => {
    if (++reads === 1) throw new Error("disconnected")
    if (reads === 2) return { error: "missing snapshot" }
    return gate.promise
  }
  f.event("server.connected")
  await sleep(0)
  f.event("session.text.delta", { sessionID: "ses_a" })
  await sleep(0)
  assert.equal(reads, 1, "events do not trigger a retry")
  f.tracker.sync()
  await sleep(0)
  f.tracker.sync()
  f.tracker.sync()
  gate.resolve({ ses_a: { type: "running" } })
  await sleep(0)
  f.tracker.sync()
  assert.equal(reads, 3)
  f.event("session.tool.success", { sessionID: "ses_a", id: "c" })
  assert.deepEqual(f.names(), ["PostToolUse"])
  assert.equal(f.sent[0].turn_id, turn)
})

test("a failed request refresh keeps the old foreground through retry", async () => {
  const f = await conversation()
  f.event("form.created", { form: { id: "q", sessionID: "ses_a", title: "Waiting" } })
  f.session.form.sync = async () => { throw new Error("not connected") }
  f.event("server.connected")
  await sleep(0)
  assert.deepEqual(f.names(), ["Elicitation"])
  f.session.form.sync = async () => {}
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["Elicitation", "SessionStart"])
})

test("a waiting worker that was deleted while disconnected does not hold back idle", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.ask("ses_kid", "ls")
  await sleep(40)
  f.take()
  f.session.permission.sync = f.session.form.sync = async (id) => { if (id === "ses_kid") throw new Error("not found") }
  f.session.missing = (id) => id === "ses_kid"
  f.event("server.connected")
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionStart"])
})

test("a plugin page blocks prompts once, archives activity and rechecks the composer on return", async () => {
  const f = await conversation()
  f.state.route = { type: "plugin", name: "stats" }
  f.tracker.sync()
  f.tracker.sync()
  assert.deepEqual(f.names(), ["PreInvocation"])
  f.take()
  f.prompt("ses_a", "hidden")
  f.call("ses_a", "c", "shell", { command: "pwd" })
  f.event("session.tool.success", { sessionID: "ses_a", id: "c" })
  f.text("ses_a", "m", 0, "done")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  f.tracker.sync()
  assert.deepEqual(f.names(), ["UserPromptSubmit", "PreToolUse", "PostToolUse", "MessageDisplay", "Stop"])
  assert.ok(f.sent.every((h) => h.archive_only && h.turn_id === f.sent[0].turn_id))
  assert.equal(f.sent.at(-1).last_assistant_message, "done")
  f.take()
  const gate = Promise.withResolvers()
  f.session.form.sync = () => gate.promise
  f.show("ses_a")
  f.tracker.sync()
  assert.deepEqual(f.sent, [])
  gate.resolve()
  await sleep(0)
  f.tracker.sync()
  assert.deepEqual(f.names(), ["SessionStart"])
  assert.equal(f.sent[0].session_id, "ses_a")
})

test("attachment finishing between route polls cannot announce idle over a plugin page", async () => {
  const f = fixture({ type: "session", sessionID: "ses_a" })
  f.sessions.set("ses_a", { id: "ses_a" })
  const gate = Promise.withResolvers()
  f.session.form.sync = () => gate.promise
  f.tracker.sync()
  f.state.route = { type: "plugin", name: "stats" }
  gate.resolve()
  await sleep(0)
  f.tracker.sync()
  assert.deepEqual(f.names(), ["PreInvocation"])
  f.statuses.set("ses_a", "running")
  f.show("ses_a")
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["PreInvocation", "PreInvocation"])
  assert.ok(f.sent[1].turn_id)
})

test("returning from a plugin page restores a running turn and its foreground wait", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  const turn = f.sent[0].turn_id
  f.state.route = { type: "plugin", name: "stats" }
  f.tracker.sync()
  f.take()
  f.ask("ses_a", "ls")
  await sleep(40)
  assert.ok(f.sent.every((h) => h.archive_only))
  f.permissions.set("ses_a", [permission("ses_a", "ls")])
  f.take()
  f.show("ses_a")
  f.tracker.sync()
  await sleep(40)
  f.tracker.sync()
  f.reply("ses_a", "ls")
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["PermissionRequest", "ElicitationResult", "Stop"])
  assert.ok(f.sent.every((h) => !h.archive_only && h.turn_id === turn))
})

test("returning after a hidden reconnect cannot resurrect an offline ending from stale TUI status", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.statuses.set("ses_a", "running")
  f.state.route = { type: "plugin", name: "stats" }
  f.tracker.sync()
  f.take()
  f.event("server.connected")
  await sleep(0)
  assert.deepEqual(f.sent, [])
  f.show("ses_a")
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["SessionStart"])
  assert.equal(f.sent[0].turn_id, undefined)
})

test("leaving a plugin page for home or another session reports only that composer", async () => {
  const f = fixture({ type: "plugin", name: "stats" })
  f.tracker.sync()
  f.tracker.sync()
  f.state.route = { type: "home" }
  f.tracker.sync()
  f.tracker.sync()
  f.state.route = { type: "plugin", name: "stats" }
  f.tracker.sync()
  f.create("ses_b")
  f.show("ses_b")
  f.tracker.sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["PreInvocation", "SessionStart", "PreInvocation", "SessionStart"])
  assert.deepEqual(f.sent.map((h) => h.session_id), ["", "", "", "ses_b"])
})

test("stopping ends the session", async () => {
  const f = await conversation()
  f.tracker.stop()
  assert.deepEqual(f.names(), ["SessionEnd"])
})

test("a held ending is reported before the pane shows another conversation or closes", async () => {
  for (const leave of ["switch", "stop"]) {
    const f = await conversation()
    f.create("ses_b")
    f.create("ses_kid", "ses_a")
    f.prompt("ses_a", "go")
    f.ask("ses_kid", "p")
    f.event("session.execution.succeeded", { sessionID: "ses_a" })
    f.take()
    if (leave === "stop") f.tracker.stop()
    else {
      f.show("ses_b")
      f.tracker.sync()
      await sleep(0)
    }
    assert.deepEqual(f.names(), ["Stop", leave === "stop" ? "SessionEnd" : "SessionStart"])
    assert.equal(f.sent[0].session_id, "ses_a")
  }
})

test("a request that --auto does not approve is reported at once", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  f.take()
  f.event("permission.asked", { ...permission("ses_a", "p"), metadata: { required: true } })
  assert.deepEqual(f.names(), ["PermissionRequest"])
})

test("the next instance carries on with the turn, its requests and its queued prompts", async () => {
  const f = await conversation()
  const turn = (f.prompt("ses_a", "go"), f.sent[0].turn_id)
  f.text("ses_a", "m", 0, "first")
  f.event("session.inbox.enqueued", { sessionID: "ses_a", inboxID: "i2", item: { type: "user", payload: { text: "queued" } } })
  f.ask("ses_a", "shown")
  await sleep(40)
  f.ask("ses_a", "delayed")
  f.take()
  const state = f.tracker.handOff()
  await sleep(40)
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.sent, [], "the old instance is silent")

  f.state.active = { ses_a: { type: "running" } }
  f.permissions.set("ses_a", [permission("ses_a", "delayed")])
  const next = createTracker({ ctx: f.ctx, send: (hook) => f.sent.push(hook), permissionDelay: 20, state })
  const event = (type, data) => next.handle({ id: "evt_next", type, data })
  next.sync()
  await sleep(40)
  assert.deepEqual(f.sent.map((h) => [h.hook_event_name, h.turn_id, h.tool_input?.command]), [
    ["PreInvocation", turn, undefined], ["PermissionRequest", turn, "delayed"],
  ], "a request answered in between is gone")
  f.take()
  event("permission.replied", { sessionID: "ses_a", requestID: "delayed", reply: "once" })
  event("session.inbox.delivered", { sessionID: "ses_a", inboxID: "i2" })
  event("session.text.ended", { sessionID: "ses_a", assistantMessageID: "m", ordinal: 1, text: "second" })
  event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.names(), ["ElicitationResult", "UserPromptSubmit", "MessageDisplay", "Stop"])
  assert.ok(f.sent.every((h) => h.turn_id === turn))
  assert.equal(f.sent[1].prompt, "queued")
  assert.equal(f.sent[3].last_assistant_message, "first\nsecond")
})

test("a turn that ended during a reload becomes idle", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  const state = f.tracker.handOff()
  f.take()
  createTracker({ ctx: f.ctx, send: (hook) => f.sent.push(hook), state }).sync()
  await sleep(0)
  assert.deepEqual(f.names(), ["PreInvocation", "SessionStart"])
})

test("requests that an interrupted session leaves on the screen are refreshed", async () => {
  const f = await conversation()
  f.create("ses_kid", "ses_a")
  f.prompt("ses_a", "go")
  const calls = []
  for (const kind of ["permission", "form"]) {
    f.session[kind].invalidate = (id) => calls.push(`invalidate ${kind} ${id}`)
    f.session[kind].sync = async (id) => { calls.push(`sync ${kind} ${id}`) }
  }
  f.permissions.set("ses_kid", [permission("ses_kid", "dead")])
  f.event("session.execution.interrupted", { sessionID: "ses_kid" })
  assert.deepEqual(calls, ["invalidate permission ses_kid", "sync permission ses_kid"])
})

test("an ending that arrives after the server's answer still belongs to its turn", async () => {
  const f = await conversation()
  f.prompt("ses_a", "go")
  const turn = f.sent[0].turn_id
  f.text("ses_a", "m", 0, "done")
  f.take()
  f.event("server.connected")
  await sleep(0)
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  await sleep(0)
  const endings = f.sent.filter((h) => h.hook_event_name === "Stop")
  assert.deepEqual(endings.map((h) => [h.turn_id, h.last_assistant_message]), [[turn, "done"]])
  f.take()
  f.event("session.execution.succeeded", { sessionID: "ses_a" })
  assert.deepEqual(f.sent, [], "there is no turn to end")
})

test("reports are always small enough and valid for Yinz", () => {
  const size = (json) => Buffer.byteLength(json)
  const huge = "x".repeat(3_000_000)
  for (const hook of [
    { hook_event_name: "Stop", last_assistant_message: huge },
    { hook_event_name: "PermissionRequest", tool_name: "Write", tool_input: { file_path: "a", content: "雪".repeat(1_500_000) } },
    { hook_event_name: "PreToolUse", tool_name: "x", tool_input: { list: Array.from({ length: 300_000 }, (_, i) => `item ${i}`) } },
    { hook_event_name: "UserPromptSubmit", prompt: huge },
  ]) {
    const json = serialize(hook)
    assert.ok(size(json) <= 2 * 1024 * 1024, `${hook.hook_event_name}: ${size(json)}`)
    assert.equal(JSON.parse(json).hook_event_name, hook.hook_event_name)
  }
  assert.equal(JSON.parse(serialize({ tool_input: { content: huge, file_path: "a" } })).tool_input.file_path, "a")
  const prompt = "p".repeat(1_000_000)
  assert.equal(JSON.parse(serialize({ prompt, other: huge })).prompt, prompt, "Yinz recognizes a prompt by its text")
  const small = { prompt: "雪 👩‍👧", tool_input: { a: [1, null, true] } }
  assert.equal(serialize(small), JSON.stringify(small))
  assert.equal(serialize({ text: "cut \ud83d" }), '{"text":"cut \ufffd"}')
})

/** A key of provider.base.json, as OpenCode writes it. */
const providerKey = (name) =>
  JSON.parse(readFileSync(new URL("../provider.base.json", import.meta.url))).input[name].toLowerCase().replaceAll(" ", "+")

test("the submit key closes suggestions, and waits for the pasted prompt", async () => {
  const calls = []
  let layer
  let focused = { plainText: "" }
  bindKeys({
    ui: { slot() {} }, renderer: { get currentFocusedRenderable() { return focused } },
    keymap: { layer: (factory) => { layer = factory() }, dispatch: (id) => calls.push(id) },
  })
  const { run } = layer.commands.find((command) => command.bind === providerKey("submit_key"))
  run()
  await sleep(50)
  assert.deepEqual(calls, [])
  focused = { plainText: "see @README" }
  await sleep(50)
  assert.deepEqual(calls.splice(0), ["prompt.autocomplete.hide", "prompt.submit"])
  await sleep(50)
  assert.deepEqual(calls, [], "only once")
})

test("the clear key leaves shell mode, and presses Escape only there", async () => {
  const calls = []
  const footer = { mode: "shell" }
  let layer
  let text = " "
  bindKeys({
    ui: { slot: (claim) => claim.render(footer), dialog: { clear: () => calls.push("dialog") } },
    keymap: { layer: (factory) => { layer = factory() }, dispatch: (id) => { calls.push(id); if (calls.length > 4) text = "" } },
    renderer: {
      keyInput: { processParsedKey: (key) => { calls.push(key.name); footer.mode = "normal" } },
      get currentFocusedRenderable() { return { plainText: text } },
    },
  })
  const [command] = layer.commands
  assert.equal(command.bind, providerKey("clear_key"))
  command.run()
  assert.deepEqual(calls, ["dialog", "prompt.clear", "prompt.clear", "escape"])
  await sleep(200)
  assert.deepEqual(calls.splice(0).slice(4), ["prompt.clear"], "a late space is cleared")

  text = "the prompt itself"
  command.run()
  await sleep(200)
  assert.deepEqual(calls, ["dialog", "prompt.clear", "prompt.clear"])
})

test("only a fresh pane that Yinz launched opens a conversation", () => {
  const home = { type: "home" }
  const env = { YINZ_AGENT_PANE: "1" }
  assert.equal(opensConversation(env, ["bun", "opencode"], home), true)
  assert.equal(opensConversation(env, ["bun", "opencode", "--auto"], home), true)
  assert.equal(opensConversation({}, ["bun", "opencode"], home), false)
  assert.equal(opensConversation({ ...env, YINZ_OPENCODE_EAGER_SESSION: "0" }, [], home), false)
  for (const flag of ["--prompt=x", "-c", "--session"]) assert.equal(opensConversation(env, [flag], home), false)
  assert.equal(opensConversation(env, [], { type: "session", sessionID: "a" }), false)
})

function eagerFixture() {
  const server = {
    messages: { data: [], cursor: {} }, children: { data: [], cursor: {} },
    inbox: [], active: {}, permissions: [], forms: [],
  }
  const reads = {}
  const removed = []
  const read = (name) => async (params) => {
    reads[name] = params
    return server[name]
  }
  const client = {
    session: {
      create: async () => ({ id: "ses_a" }),
      remove: async (params) => removed.push(params),
      list: read("children"),
      inbox: { list: read("inbox") },
      active: read("active"),
      form: { list: read("forms") },
    },
    message: { list: read("messages") },
    permission: { list: read("permissions") },
  }
  const calls = []
  let listener
  const ctx = {
    client, location: { directory: "/work" },
    ui: {
      model: { current: () => undefined },
      router: { current: () => ({ type: "home" }), navigate: () => calls.push("navigate") },
    },
    data: {
      listen() {
        calls.push("listen")
        return () => calls.push("unlisten")
      },
      on(name, fn) {
        calls.push("on")
        assert.equal(name, "session.inbox.enqueued")
        listener = fn
        return () => { listener = undefined }
      },
    },
  }
  return {
    server, reads, removed, client, ctx, calls,
    enqueue: (sessionID) => listener({ data: { sessionID } }),
    listening: () => !!listener,
  }
}

async function eagerConversation() {
  const f = eagerFixture()
  return { ...f, discard: await openConversation(f.ctx) }
}

test("only a verified empty eager conversation is removed, regardless of other sessions", async () => {
  const f = await eagerConversation()
  assert.deepEqual(f.calls, ["on", "navigate"])
  f.enqueue("ses_other")
  f.server.active = { ses_other: { type: "running" } }
  await f.discard()
  const target = { sessionID: "ses_a" }
  assert.deepEqual(f.reads, {
    messages: { ...target, limit: 1 }, children: { parentID: "ses_a", limit: 1 },
    inbox: target, active: undefined, permissions: target, forms: target,
  })
  assert.deepEqual(f.removed, [target])
  assert.equal(f.listening(), false)
})

test("server-side history, children and pending work survive a disconnect with no observed events", async () => {
  for (const [name, value] of [
    ["messages", { data: [{ id: "saved" }] }],
    ["children", { data: [{ id: "ses_kid", time: { archived: 1 } }] }],
    ["inbox", [{ id: "queued" }]],
    ["active", { ses_a: { type: "running" } }],
    ["permissions", [{ id: "p" }]],
    ["forms", [{ id: "f" }]],
  ]) {
    const f = await eagerConversation()
    f.server[name] = value
    await f.discard()
    assert.deepEqual(f.removed, [], name)
    assert.equal(f.listening(), false)
  }
})

test("history is checked after queued work could have moved into the conversation", async () => {
  const f = await eagerConversation()
  f.client.session.inbox.list = async () => {
    await sleep(0)
    f.server.messages = { data: [{ id: "delivered" }], cursor: {} }
    return []
  }
  await f.discard()
  assert.deepEqual(f.removed, [])
})

test("missing, failed or malformed server checks preserve the eager conversation", async () => {
  for (const change of [
    (f) => { delete f.client.permission },
    (f) => { f.client.session.list = async () => { throw new Error("disconnected") } },
    (f) => { f.server.messages = {} },
    (f) => { f.server.messages = { data: [], cursor: "unknown" } },
    (f) => { f.server.children = { data: [], cursor: { next: "more" } } },
    (f) => { f.server.active = null },
    (f) => { f.server.active = { error: "not available" } },
    (f) => { f.server.inbox = undefined },
    (f) => { f.server.forms = { data: [] } },
  ]) {
    const f = await eagerConversation()
    change(f)
    await f.discard()
    assert.deepEqual(f.removed, [], String(change))
    assert.equal(f.listening(), false)
  }
})

test("an inbox event vetoes removal before or during verification", async () => {
  const used = await eagerConversation()
  used.enqueue("ses_a")
  await used.discard()
  assert.deepEqual(used.reads, {})
  assert.deepEqual(used.removed, [])
  assert.equal(used.listening(), false)

  const f = await eagerConversation()
  const checking = f.discard()
  f.enqueue("ses_a")
  await checking
  assert.deepEqual(f.removed, [])
  assert.equal(f.listening(), false)
})

test("a server check finishing after the shutdown deadline cannot delete the session", async () => {
  const f = await eagerConversation()
  const late = Promise.withResolvers()
  f.server.inbox = late.promise
  await f.discard(Promise.resolve(false))
  assert.equal(f.listening(), false)
  late.resolve([])
  await sleep(0)
  assert.deepEqual(f.removed, [])
})

function withEnvironment(values, run) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  const apply = (entries) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  try {
    apply(values)
    return run()
  } finally {
    apply(saved)
  }
}

function startEagerPlugin(f) {
  return withEnvironment({
    YINZ_PANE_REF: "fixture", YINZ_REMOTE_PANE_TOKEN: undefined,
    YINZ_AGENT_PANE: "1", YINZ_OPENCODE_EAGER_SESSION: "1",
  }, () => plugin.setup(f.ctx))
}

test("shutdown waits for eager creation and verifies the late session exactly once without UI work", async () => {
  for (const outcome of ["empty", "used", "unavailable", "failed"]) {
    const f = eagerFixture()
    const creation = Promise.withResolvers()
    f.client.session.create = () => creation.promise
    if (outcome === "used") f.server.messages = { data: [{ id: "saved" }] }
    if (outcome === "unavailable") f.client.session.active = async () => { throw new Error("offline") }
    const shutdown = startEagerPlugin(f)
    let finished = false
    const closing = shutdown().then(() => { finished = true })
    const again = shutdown()
    await sleep(0)
    assert.equal(finished, false)
    if (outcome === "failed") creation.reject(new Error("cancelled"))
    else creation.resolve({ id: "ses_a" })
    await Promise.all([closing, again])
    assert.deepEqual(f.calls, ["listen", "unlisten"])
    assert.equal(f.listening(), false)
    assert.deepEqual(f.removed, outcome === "empty" ? [{ sessionID: "ses_a" }] : [], outcome)
    if (outcome === "used") assert.deepEqual(f.reads.messages, { sessionID: "ses_a", limit: 1 })
  }
})

test("opening, verification and removal share a shutdown deadline and tolerate late rejections", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const pending of ["create", "reject", "verify", "remove"]) {
    const f = eagerFixture()
    const late = Promise.withResolvers()
    if (pending === "create" || pending === "reject") f.client.session.create = () => late.promise
    if (pending === "verify") f.server.inbox = late.promise
    if (pending === "remove") f.client.session.remove = () => late.promise
    const shutdown = startEagerPlugin(f)
    const closing = shutdown()
    await new Promise(setImmediate)
    t.mock.timers.tick(1500)
    await closing
    if (pending === "create") late.resolve({ id: "ses_a" })
    else late.reject(new Error("after the deadline"))
    await new Promise(setImmediate)
    assert.deepEqual(f.calls, ["listen", "unlisten"])
    assert.equal(f.listening(), false)
    assert.deepEqual(f.removed, [])
  }
})

test("a plugin reload hands the unused conversation on screen to the next instance", async () => {
  const f = eagerFixture()
  let route = { type: "home" }
  let created = 0
  f.ctx.renderer = { isDestroyed: false }
  f.ctx.ui.router.current = () => route
  f.ctx.ui.router.navigate = (next) => { route = next }
  f.client.session.create = async () => ({ id: `ses_${++created}` })
  const first = startEagerPlugin(f)
  await sleep(0)
  assert.deepEqual(route, { type: "session", sessionID: "ses_1" })
  await first()
  assert.deepEqual(f.removed, [])
  const second = startEagerPlugin(f)
  await sleep(0)
  f.ctx.renderer.isDestroyed = true
  await second()
  assert.equal(created, 1)
  assert.deepEqual(f.removed, [{ sessionID: "ses_1" }])

  // The next instance must not take over a conversation that the person chose.
  const third = startEagerPlugin(f)
  await sleep(0)
  await third()
  assert.equal(f.removed.length, 1)
})

test("an eager conversation opens in the workspace on screen", async () => {
  const f = eagerFixture()
  const requests = []
  f.client.session.create = async (params) => { requests.push(params); return { id: "ses_a" } }
  await openConversation(f.ctx)
  f.ctx.location = { directory: "/work", workspaceID: "wrk_1", project: { id: "p" } }
  await openConversation(f.ctx)
  assert.deepEqual(requests, [
    { location: { directory: "/work" } }, { location: { directory: "/work", workspaceID: "wrk_1" } },
  ])
})

test("eager cleanup is idempotent even if navigation fails", async () => {
  const f = eagerFixture()
  f.ctx.ui.router.navigate = () => { throw new Error("router closed") }
  const discard = await openConversation(f.ctx)
  await Promise.all([discard(), discard()])
  assert.deepEqual(f.removed, [{ sessionID: "ses_a" }])
  assert.equal(f.listening(), false)
})

/** A `yinz` that runs `script` with a report on its standard input, and the plugin that uses it. */
async function reporter(t, script, edit = (text) => text) {
  const bin = mkdtempSync(join(tmpdir(), "yinz-opencode-"))
  t.after(() => rmSync(bin, { recursive: true }))
  writeFileSync(join(bin, "yinz"), `#!/bin/sh\ncd '${bin}'\n${script}\n`, { mode: 0o755 })
  const { default: plugin } = await load(edit(source.replace('"yinz"', JSON.stringify(join(bin, "yinz")))))
  const f = eagerFixture()
  f.ctx.ui.model.current = () => ({ providerID: "mock", modelID: "m1" })
  f.ctx.data.session = {}
  return {
    ctx: f.ctx,
    start: () => withEnvironment({
      YINZ_PANE_REF: "fixture", YINZ_REMOTE_PANE_TOKEN: undefined, YINZ_AGENT_PANE: undefined,
    }, () => plugin.setup(f.ctx)),
    names: () => existsSync(join(bin, "reports"))
      ? [...readFileSync(join(bin, "reports"), "utf8").matchAll(/"hook_event_name":"(\w+)"/g)].map((match) => match[1]) : [],
  }
}

test("a report that Yinz did not accept is sent again, in order", async (t) => {
  const f = await reporter(t, "if [ ! -e failed ]; then touch failed; exit 1; fi\ncat >> reports", (text) => text.replace("[250, 1_000]", "[20, 20]"))
  const shutdown = f.start()
  await sleep(200)
  assert.deepEqual(f.names(), ["SessionStart"])
  await shutdown()
  assert.deepEqual(f.names(), ["SessionStart", "SessionEnd"])
})

test("a reload keeps the session in Yinz, and disabling the plugin ends it", async (t) => {
  const f = await reporter(t, "cat >> reports", (text) => text.replace("RELOAD_MS = 3_000", "RELOAD_MS = 150"))
  f.ctx.renderer = { isDestroyed: false }
  const first = f.start()
  await sleep(50)
  await first()
  const second = f.start()
  await sleep(300)
  assert.deepEqual(f.names(), ["SessionStart"])
  await second()
  await sleep(300)
  assert.deepEqual(f.names(), ["SessionStart", "SessionEnd"])
})

test("reports still arrive after an upgrade moved the Yinz binary", async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "yinz-opencode-"))
  const saved = process.env.PATH
  t.after(() => {
    process.env.PATH = saved
    rmSync(bin, { recursive: true })
  })
  writeFileSync(join(bin, "yinz"), `#!/bin/sh\ncat >> '${bin}/reports'\n`, { mode: 0o755 })
  process.env.PATH = `${bin}:${saved}`
  const { default: moved } = await load(source.replace('"yinz"', JSON.stringify(join(bin, "old", "yinz"))))
  const f = eagerFixture()
  f.ctx.ui.model.current = () => ({ providerID: "mock", modelID: "m1" })
  f.ctx.data.session = {}
  const shutdown = withEnvironment({
    YINZ_PANE_REF: "fixture", YINZ_REMOTE_PANE_TOKEN: undefined, YINZ_AGENT_PANE: undefined,
  }, () => moved.setup(f.ctx))
  await sleep(0)
  await shutdown()
  assert.match(readFileSync(join(bin, "reports"), "utf8"), /"SessionStart".*"SessionEnd"/s)
})

test("outside a Yinz pane the plugin does nothing", () => {
  withEnvironment({ YINZ_PANE_REF: undefined, YINZ_REMOTE_PANE_TOKEN: undefined }, () => {
    assert.equal(plugin.setup({}), undefined)
  })
})
