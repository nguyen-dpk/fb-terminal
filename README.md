# FB Terminal

A Chrome extension that turns **facebook.com/messages** into a terminal.

```
you@facebook:~$ ls
  1 * Jane Doe                   see you at 7? · 2m
  2   Minh Trần                  You: lol ok · 1h
you@facebook:~$ cd 1
── Jane Doe ──  (Esc to leave, scroll up for older)
# Jane Doe
  hey are you free tonight?
  ┌ # you
  │ dinner?
  sure, 7pm

# you
  [Image #1] look at this
you@facebook:~/chats/jane_doe$ _
```

- Chats as `ls` / `cd`, messages grouped under `# sender`
- Photos rendered as ASCII art
- Paste images with Cmd/Ctrl+V → `[Image #1]`
- Reply to a message with `/cite`
- Cmd/Ctrl+click links to open them
- Tab title becomes `bash — 80×24`

It drives the Messenger page you're already logged in to (reads what's on screen,
types into Messenger's own message box). No password, no tokens, no servers, no
unofficial API: nothing leaves your browser except what Messenger itself sends.

## Install (2 minutes)

```sh
git clone https://github.com/nguyen-dpk/fb-terminal.git
```

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. **Load unpacked** → pick the `fb-terminal` folder
4. Open https://www.facebook.com/messages/

Update later with `git pull`, then click the reload icon on the extension card.

## Commands

| Where | Input | Does |
|---|---|---|
| shell | `ls` | list chats (`*` = unread) |
| shell | `cd 1` / `cd jane` | open a chat by number or part of the name |
| shell | `clear`, `help`, `debug` | clear screen / help / page-structure report |
| chat | text + Enter | send |
| chat | `/cite` + Enter | pick a message with ↑/↓ + Enter, then your next message replies to it |
| chat | Cmd/Ctrl+V an image | attach as `[Image #N]`, sent with the next Enter |
| chat | scroll up / PageUp | load older messages |
| chat | Esc | leave the chat |
| anywhere | Cmd+click (Mac) / Ctrl+click (Win) a link | open in new tab |
| anywhere | Ctrl+\` or the toolbar button | hide/show the terminal |

Send a line starting with `\` to send it literally (e.g. `\clear`, `\/cite`).

## How it works

| File | Role |
|---|---|
| `manifest.json` | MV3, content script only on `https://www.facebook.com/messages/*` |
| `content.js` | terminal UI (shadow DOM overlay), reading the chat, sending |
| `ascii.js` | image → ASCII (OffscreenCanvas), shared by page and worker |
| `background.js` | fetches `fbcdn.net` images (CORS) and returns ASCII; toolbar toggle |

Facebook's markup is obfuscated and changes, so `content.js` avoids class names:

- **Chat list**: `a[href*="/messages/"][href*="/t/"]`; status labels ("Active now", "Đang hoạt động") are filtered out of names.
- **Messages**: the `role="log"` (or `role="grid"`) outside the chat list. Every outermost `[dir="auto"]` text block, `img` and `video` inside it is classified by **position and size**: right of centre = you, left = them, centred small text = time line, small left text = group sender name. Screen-reader-only text (≤ 2px) is skipped. Reply labels ("X replied to Y" / "X đã trả lời Y") turn the next block into a quote.
- **History**: Messenger's own scroller is scrolled up in the background; the transcript is rebuilt from the page on every (debounced) change.
- **Sending**: focus Messenger's `[role="textbox"]`, `execCommand("insertText")`, dispatch Enter; fall back to the Send button. Keys typed during that split second are held and given back to the terminal. Images are handed over as a synthetic paste (fallback: the hidden file input). `/cite` hovers the message and clicks its Reply button.

If something stops working after a Facebook update, run `debug` in the terminal; it prints what it can find on the page (counts and labels only, no message text).

## Notes

- Unofficial and unaffiliated with Meta. Automating your own account's UI may be against Facebook's terms; use at your own risk.
- Tested with English and Vietnamese Facebook UI.

## License

MIT
