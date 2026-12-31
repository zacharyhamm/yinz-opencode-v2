# OpenCode v2 for Yinz

Adds [OpenCode](https://opencode.ai) v2 as an agent in [Yinz](https://github.com/zacharyhamm/yinz):
launch it, see whether it is busy, idle or waiting for you, send it prompts and wait for the
answer, answer its questions from Yinz's web app, and keep its history.

It needs Yinz 0.1.8-alpha.1 or later; Yinz 0.1.7 rejects the plugin. Tested with OpenCode 2.7.0 on
Linux. It does not support OpenCode v1.

## Install

You need Git and Rust 1.95 or later, which is newer than what many Linux distributions have. Yinz
downloads this repository, and builds the plugin when it first loads it.

1. Add the plugin to `~/.config/yinz/config.kdl`. Put each line in the block of that name if you
   already have one.

   ```kdl
   plugins {
       opencode repo="https://github.com/zacharyhamm/yinz-opencode-v2" entrypoint="plugin.kdl" {
           shared true
       }
   }
   load_plugins {
       "opencode"
   }
   ```

   This follows the default branch. Add `commit="…"` after `repo` to stay on one version.

2. Download the plugin and install its hook:

   ```sh
   yinz plugins install opencode
   plugin=$(yinz plugins check opencode | sed -n 's/ checks successfully$//p')
   yinz hooks install --agent "$plugin"
   ```

   The second line finds where Yinz put the plugin, because `--agent` needs a path. The hook goes to
   `~/.config/opencode/plugins/yinz/`, where OpenCode finds it without a settings change.

3. Start a new Yinz session, and restart any OpenCode that is already open. The first start takes
   about a minute, until the plugin is built.

If you run OpenCode on other machines over SSH, do steps 1 and 2 there too.

`yinz hooks status --agent "$plugin"` shows whether the hook is current, and
`yinz hooks uninstall --agent "$plugin"` removes it.

### Update

```sh
yinz plugins update opencode
plugin=$(yinz plugins check opencode | sed -n 's/ checks successfully$//p')
yinz hooks install --agent "$plugin"
yinz plugins reload opencode
```

Then restart OpenCode. Each version has its own path, so set `plugin` again after an update.

If you run OpenCode on other machines over SSH, run the first three commands there too, and restart
OpenCode there. Yinz does not update the hook on other machines.

## Use

```sh
yinz agent spawn --kind opencode
yinz agent prompt terminal_7 "Explain this repository" --wait
```

The `auto` and `skip` permission modes both start OpenCode with `--auto`.

- **Model and effort.** `yinz agent spawn --kind opencode --model anthropic/claude-opus-5-6 --effort high`.
  Name the model as `provider/model`, or by its model ID alone. An effort is one of the model's
  variants in OpenCode. OpenCode shows a message if it does not have the one you ask for.
- **Prompts during a turn** join that turn. Yinz replaces a draft in the prompt box without stopping
  the agent. It still refuses prompts while OpenCode waits for your answer.
- **Slash commands.** `yinz agent prompt terminal_7 /new` starts a new conversation, with the same
  model and agent. Yinz's web app can also send OpenCode's other commands.
- **Questions and permission requests** can be answered in Yinz's web app or in the terminal,
  whichever comes first. The web app allows a request once; "always" is only in the terminal. Forms
  that open a web page or have fields that depend on others are only in the terminal too.
- **Background work.** OpenCode ends a turn while its subagents and background commands still run.
  Yinz shows them. As with Claude, `prompt --wait` returns when the turn ends and then reports
  `background`. Use `yinz agent wait terminal_7 --until idle` to wait for the answer that uses their
  results. Commands that OpenCode starts as persistent, such as servers, do not count.
- **Drafts.** `yinz agent clear-draft` can clear what is left in the prompt box. The hook tells Yinz
  whether there is a draft, never what it says.
- **Skills.** `yinz skills install --agent "$plugin"` installs Yinz's skills in
  `~/.config/opencode/skills`. [Install](#install) shows how to set `plugin`.

## Good to know

- **Empty conversations.** Yinz sends prompts to a conversation, but OpenCode has none until the
  first prompt. In panes that Yinz launches as agents, the hook opens an empty one and removes it
  once you leave it unused. The same happens after `/new`. Set `YINZ_OPENCODE_EAGER_SESSION=0` to
  turn this off. You must then type the first prompt yourself, as you do in an OpenCode started from
  a shell.
- **A prompt right after `/new`** can fail with `target_changed`, because Yinz takes a moment to
  record the new conversation. It was not sent, so send it again.
- **Ctrl+Alt+Shift+F11 and F12.** Yinz presses these around each prompt it sends, and only the hook
  gives them a meaning. F11 clears the draft, closes an open dialog and leaves `!` shell mode;
  OpenCode's own Ctrl+C quits when the prompt is empty. F12 submits; Enter would pick a suggestion
  after an `@` mention, or approve a permission request. Without the current hook, prompts are typed
  but not submitted, so install the hook again and restart OpenCode after an [update](#update).
- **`--auto`.** OpenCode briefly asks before it approves by itself. The hook therefore reports such a
  request only after 3 seconds, or at once if OpenCode marks it as one for a person. OpenCode's own
  "auto accept" setting works in the same way.
- **Subagents** count as part of the conversation that started them.

## Develop

To run your own copy, clone it and use its path in `config.kdl`:

```sh
git clone https://github.com/zacharyhamm/yinz-opencode-v2 ~/yinz-opencode-v2
```

```kdl
plugins {
    opencode location="file:~/yinz-opencode-v2/plugin.kdl" {
        shared true
    }
}
```

| Path | Contents |
| --- | --- |
| `hook/tui.js` | Runs in OpenCode's terminal UI and reports to the pane. Most of the code is here. |
| `hook/index.js` | The server half that OpenCode requires. It does nothing. |
| `provider.base.json` | How to launch, resume and type into OpenCode. |
| `provider.json` | Generated from the files above, without the comments in the code: Yinz allows 64 KiB. Do not edit it. |
| `src/main.rs` | Registers `provider.json` with Yinz. |
| `e2e/` | End-to-end tests with the real Yinz and OpenCode. |

After a change:

```sh
node scripts/build-provider.mjs
node --test hook/
cargo test --locked
cargo build --release --locked --bin yinz-opencode --target-dir target
yinz hooks install --agent ./plugin.kdl
yinz plugins reload opencode
```

### End-to-end tests

```sh
cargo build --release --locked --bin yinz-opencode --target-dir target
node --test e2e/
```

They take a few minutes and need Linux, `script`, and `yinz` and `opencode` on `PATH`. The web tests
use the web app's files that Yinz installs in `~/.local/share/yinz`. Each file
starts its own Yinz session and OpenCode server with a separate home, sockets and ports, so your own
are not touched. The model is a script in the test, and outside network access is blocked.

The tests send prompts and press keys as Yinz and a person would. They then compare the state that
Yinz shows with what OpenCode's server says. `todo` marks a known bug: remove it with the fix.

| Variable | Effect |
| --- | --- |
| `E2E_SEEDS=100-140` | Other seeds for the random test. The default is `1-8`. |
| `E2E_STEPS=60` | Longer random runs. The default is 18 steps. |
| `E2E_KEEP=1` | Keep the sandbox directories, with their logs. |
