# cua-clipboard

[日本語](README.ja.md)

A clipboard for each agent session that uses the Codex desktop app's Computer Use.
Not an OpenAI or Anthropic product.

macOS has one clipboard for the person and every app. When several agents and the person use it at once,
their contents get mixed up. This is a filter for the
[cua-context-profile](https://github.com/ksmkzs/cua-context-profile) proxy.

## What happens

| Action | Result |
|---|---|
| `app.paste(text)`, and `app.typeText` with non-ASCII text | Put in at the insertion point through Accessibility, without a clipboard (native text, Safari pages) |
| Copy and cut keys (`super+c`, `super+x`) | What the app copied moves to the session's clipboard; the person's is put back at once |
| Paste key (`super+v`) | Pastes the session's clipboard; when that is empty, nothing is sent and an error says so |
| `app.pressKey("super+v", {personClipboard: true})` | Pastes what the person copied (only when they asked for it) |
| `cua.clipboard.readText()`, `writeText(text)` | Read and write the session's clipboard |

Apps that cannot take text that way, and formatted content, borrow the system clipboard for a moment: one
session at a time (a file lock), until the app has read it. Then the person's content is put back in all its
formats. Something the person copied in the meantime is kept, not overwritten.

## Safety

The runtime is sandboxed, so the proxy lets one Unix socket through (`NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS`).
Requests are only served during a call. Text is only inserted into an app the person approved and this session
holds, or into the session's own Safari window. An empty `typeText` before each insertion passes the runtime's
own approval and the other guards.

## Limits

- Formatted pastes (`md`, `html`) use the runtime's own `paste`, one session at a time. What happens when the person copies during one is up to the runtime.
- Clicking Copy or Paste in a menu, and `pbcopy`/`pbpaste` in a shell, are not covered.
- If the person pastes in the moment the clipboard is borrowed, they get the agent's content.
- `paste` of the browser API (`cua.getTab` and so on) is not covered.

## Install

```sh
./install.sh             # into ~/.local/share/cua-clipboard, and add it to the proxy (for sessions started from then on)
./install.sh uninstall
npm test                 # does not touch the person's clipboard
```

`CUA_PROXY_CLIPBOARD=off` turns it off.
