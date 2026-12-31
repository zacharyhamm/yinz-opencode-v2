import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { build, withoutComments } from "../scripts/build-provider.mjs"

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const load = (text) => import("data:text/javascript," + encodeURIComponent(
  text.replace("__YINZ_BIN__", '"yinz"').replace("__TOKEN_ENV__", '"YINZ_REMOTE_PANE_TOKEN"')))

test("provider.json is built from the current sources", () => {
  assert.ok(read("../provider.json") === build(), "run node scripts/build-provider.mjs")
  assert.ok(Buffer.byteLength(build()) <= 65_536)
})

/** The lines of code in `source`. Independent of `withoutComments`, which this is to check. */
function code(source) {
  let inside = false
  return source.split("\n").map((line) => line.trim()).filter((line) => {
    if (inside || line.startsWith("/**")) {
      inside = !line.includes("*/")
      assert.ok(inside || line.endsWith("*/"), `a comment and code share a line: ${line}`)
      return false
    }
    return line && !line.startsWith("//")
  })
}

test("leaving out comments changes nothing else", async () => {
  const source = read("tui.js")
  const built = withoutComments(source)
  assert.match(built, /^\/\/ yinz-opencode-v2-hook:/)
  assert.ok(built.length < source.length * 0.95)
  assert.deepEqual(code(built), code(source))
  const [before, after] = await Promise.all([load(source), load(built)])
  assert.deepEqual(Object.keys(after), Object.keys(before))
})

test("a comment never takes the code after it along", () => {
  const source = "// head\n\n/** a */ const x = 1\nconst y = 2\n/** b */\nconst z = 3\n"
  assert.equal(withoutComments(source), "// head\n\n/** a */ const x = 1\nconst y = 2\nconst z = 3\n")
})
