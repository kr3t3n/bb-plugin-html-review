---
name: html-review
description: Read review comments that the user left on HTML pages with the HTML Review plugin. Use when a prompt contains "Review comments on `<path>` (HTML Review ...)" or when the user asks what they commented on an HTML page.
---

# HTML Review comments

The user can open an HTML file in the bb side panel and comment on it with the HTML Review plugin. The comments reach you as one block in the prompt:

```
Review comments on `yes/product/roadmap/out/page.html` (HTML Review, 2 comments):

1. element `#gantt-s > h2`; text "The categories run in parallel."; under heading "..."; 1044×36 px at x 28, y 2059
   > Make this heading shorter.
2. selected text "Each category has one goal"; inside `#categories > p.lede`; ...
   > Use the word "lead" only once.
```

- `element` comments give a CSS selector, the element's text and the nearest heading.
- `text` comments give the quoted text and the element that contains it.
- `area` comments give a box in page pixels and the selectors it covers.
- Coordinates are page coordinates at the user's panel width. Use them only to tell nearby comments apart.

Find the element in the source file by its selector, text or quote. If the HTML is generated (for example by a `build.py` from a `src/` file), edit the source and rebuild. Do not edit only the generated output.

## Mark comments as resolved

The block ends with a `bb html-review resolve` line. After you address the comments, run it with the numbers you addressed and a short note of what you changed:

```sh
bb html-review resolve yes/product/roadmap/out/page.html 1 2 --note "Shortened the heading; removed the repeated word"
```

The pins turn into green checks in the user's panel, and the note shows in the comment list. Resolve only the comments you actually addressed. If you skip a comment, leave it open and say why in your reply. Use `all` instead of numbers only when you addressed every comment.

## Commands

- `bb html-review list [--json]` lists files that have comments, with open and total counts.
- `bb html-review show <path> [--json]` prints the comments on one file. A path suffix is enough.
- `bb html-review resolve <path> <n...|all> [--note "..."]` marks comments as resolved.
- `bb html-review reopen <path> <n...|all>` marks resolved comments as open again.
