# bb-plugin-html-review

A bb file opener for `.html` and `.htm` files. It shows the page in a sandboxed frame with a review layer, so you can pin elements, highlight text or mark areas, and send the comments to the thread.

## How it works

- `app.tsx` registers `app.slots.fileOpener` for `html` and `htm`. It loads the file from bb's file API and asks the server for a preview URL of the file's folder. It injects a `<base>` (so relative assets load) and the review layer into the page, and renders the result with `srcdoc` in a frame with `sandbox="allow-scripts allow-popups"`.
- `review-layer.ts` runs inside the page. It draws hover outlines, pins, highlights and area boxes in a shadow root and posts `create`, `update`, `delete` and `mode` messages to the panel. Every message carries a nonce for this load.
- `server.ts` stores comments per file in plugin KV, creates the preview URL with `bb.sdk.files.createPreview` (one-hour TTL), and registers the `bb html-review` CLI.
- `model.ts` holds the comment schema and the prompt format.

## Text changes

Edit mode makes one text element `contenteditable="plaintext-only"` at a time. A saved change becomes an `edit` comment with `before` and `after` text (whitespace collapsed). The layer shows pending changes again after a reload, reverts them when you delete them, and reports `applied` when the page already shows the new text.

`apply_edits` (server) writes changes straight to the file. Each old text must appear exactly once as plain text. Runs of whitespace match any whitespace, and HTML-escaped forms such as `&amp;` match too. The write uses a SHA-256 compare-and-swap. `edit_target_info` warns when the file sits in an `out/`, `dist/` or `build/` folder, or next to a build script.

## Comment status

`new` → `in prompt` (Add to prompt) → `sent` (Send) → `resolved`. The agent resolves comments with `bb html-review resolve <path> <n...> --note "..."`; the prompt block ends with that command. The panel listens to the `comments-changed` realtime signal, so pins turn green while you watch.

## Install

```sh
bb plugin install git:https://github.com/kr3t3n/bb-plugin-html-review.git
```

## Develop

```sh
npm install
npx tsc --noEmit -p .
bb plugin build .
bb plugin install . --yes   # first time
bb plugin reload html-review
```

## Limits

- Pages that block inline scripts with a Content Security Policy do not get the review layer. Use the window button for bb's own preview.
- Preview URLs expire after one hour. The reload button gets a new one.
- Element and text comments re-anchor by selector and quoted text. If the page changes a lot, a pin falls back to its saved position.
