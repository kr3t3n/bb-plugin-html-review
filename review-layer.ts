// The review layer that runs inside the reviewed page.
//
// `reviewLayer` is serialised with Function.prototype.toString and injected
// into the page's srcdoc, so it must stay fully self-contained: no imports,
// no references to module scope. It talks to the plugin panel only through
// postMessage, tagged with a per-load nonce. The panel owns the comment list;
// this layer draws whatever the panel sends and reports new targets.
/* eslint-disable @typescript-eslint/no-explicit-any */

export type ReviewMode = "browse" | "element" | "text" | "area" | "edit";

export function reviewLayer(nonce: string): void {
  const w: any = window;
  if (w.__htmlReviewLoaded) return;
  w.__htmlReviewLoaded = true;
  const doc = document;
  let mode: ReviewMode = "browse";
  let comments: any[] = [];
  let open: { id: string | null; draft: any | null } | null = null;

  const post = (message: any) => {
    try {
      window.parent.postMessage({ __hr: true, nonce, ...message }, "*");
    } catch {
      /* ignore */
    }
  };

  // ---------- shadow host for every overlay ----------
  const host = doc.createElement("div");
  host.setAttribute("data-html-review", "");
  host.style.cssText =
    "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;all:initial;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
  :host{all:initial}
  *{box-sizing:border-box;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}
  .layer{position:absolute;left:0;top:0;width:0;height:0}
  .hover{position:absolute;pointer-events:none;border:2px solid #6d5dfc;background:rgba(109,93,252,.08);border-radius:3px;display:none}
  .hover b{position:absolute;left:-2px;top:-20px;background:#6d5dfc;color:#fff;font:600 10.5px/18px ui-monospace,Menlo,monospace;padding:0 6px;border-radius:4px 4px 4px 0;white-space:nowrap;max-width:420px;overflow:hidden;text-overflow:ellipsis}
  .outline{position:absolute;pointer-events:none;border:1.5px solid rgba(109,93,252,.55);border-radius:3px}
  .outline.added{border-color:rgba(214,150,0,.6)}.outline.sent{border-color:rgba(130,130,130,.45)}
  .area{position:absolute;pointer-events:none;border:2px dashed #6d5dfc;background:rgba(109,93,252,.06);border-radius:4px}
  .area.added{border-color:#d69600;background:rgba(214,150,0,.06)}.area.sent{border-color:#999;background:rgba(150,150,150,.05)}
  .hl{position:absolute;pointer-events:none;background:rgba(255,214,0,.38);mix-blend-mode:multiply;border-radius:2px}
  .hl.sent{background:rgba(160,160,160,.25)}
  .pin{position:absolute;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50% 50% 50% 4px;background:#6d5dfc;color:#fff;font:700 11px/22px ui-sans-serif,system-ui;text-align:center;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.25);pointer-events:auto;user-select:none}
  .pin.added{background:#d69600}.pin.sent{background:#8a8a8a}
  .pin.resolved{background:#12a150;width:20px;height:20px;margin:-10px 0 0 -10px;font-size:12px;line-height:20px;opacity:.9}
  .outline.resolved{border-color:rgba(18,161,80,.45);border-style:dashed}
  .area.resolved{border-color:#12a150;background:rgba(18,161,80,.05)}
  .hl.resolved{background:rgba(18,161,80,.18)}
  .hidden{display:none}
  .editmark{position:absolute;pointer-events:none;border-bottom:2px dashed #6d5dfc;background:rgba(109,93,252,.07);border-radius:2px}
  .editmark.added{border-color:#d69600;background:rgba(214,150,0,.07)}.editmark.sent{border-color:#8a8a8a;background:rgba(150,150,150,.06)}
  .editmark.resolved{border-color:#12a150;background:transparent}
  .pin.edit{background:#fff;color:#6d5dfc;border:2px solid #6d5dfc;line-height:18px}
  .pin.edit.added{color:#d69600;border-color:#d69600}.pin.edit.sent{color:#8a8a8a;border-color:#8a8a8a}
  .pin.edit.resolved{background:#12a150;color:#fff;border:0;line-height:20px}
  .pin.flash{animation:fl 1.1s ease-out 1}
  @keyframes fl{0%{transform:scale(1.8)}100%{transform:scale(1)}}
  .capture{position:fixed;inset:0;cursor:crosshair;pointer-events:auto;background:transparent}
  .drag{position:absolute;border:2px dashed #6d5dfc;background:rgba(109,93,252,.1);pointer-events:none}
  .pop{position:absolute;width:300px;background:#fff;color:#111;border:1px solid #d9d9de;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.18);padding:10px;pointer-events:auto}
  .pop .k{font-size:11px;color:#666;margin-bottom:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pop textarea{width:100%;min-height:76px;resize:vertical;border:1px solid #d0d0d6;border-radius:8px;padding:7px 8px;font-size:13px;line-height:1.4;color:#111;background:#fff;outline:none}
  .pop textarea:focus{border-color:#6d5dfc}
  .pop .row{display:flex;gap:6px;margin-top:8px;align-items:center}
  .pop button{border:1px solid #d0d0d6;background:#fff;color:#111;border-radius:7px;font-size:12px;font-weight:600;padding:5px 10px;cursor:pointer}
  .pop button.p{background:#111;color:#fff;border-color:#111}
  .pop button.d{color:#b42318;border-color:transparent;margin-left:auto}
  .pop .keys{font-size:10.5px;color:#888;margin-top:7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  </style><div class="layer" id="marks"></div><div class="layer" id="ui"><div class="hover" id="hover"><b></b></div></div>`;
  const marks = root.getElementById("marks") as HTMLElement;
  const ui = root.getElementById("ui") as HTMLElement;
  const hover = root.getElementById("hover") as HTMLElement;
  let capture: HTMLElement | null = null;
  let pop: HTMLElement | null = null;

  const mount = () => {
    if (!host.isConnected) doc.documentElement.appendChild(host);
  };
  mount();

  // ---------- geometry and description helpers ----------
  const docRect = (r: DOMRect | { left: number; top: number; width: number; height: number }) => ({
    x: r.left + window.scrollX,
    y: r.top + window.scrollY,
    w: r.width,
    h: r.height,
  });
  const isOurs = (node: any) => node === host || (node && host.contains(node));
  const esc = (v: string) => (w.CSS && w.CSS.escape ? w.CSS.escape(v) : v.replace(/[^\w-]/g, "\\$&"));
  const selectorOf = (el: Element): string => {
    if (el.id && doc.querySelectorAll("#" + esc(el.id)).length === 1) return "#" + esc(el.id);
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== doc.documentElement && parts.length < 7) {
      if (node.id && doc.querySelectorAll("#" + esc(node.id)).length === 1) {
        parts.unshift("#" + esc(node.id));
        break;
      }
      let part = node.tagName.toLowerCase();
      const cls = Array.from(node.classList).find((c) => /^[a-zA-Z][\w-]{0,30}$/.test(c));
      if (cls) part += "." + cls;
      const parent: Element | null = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      if (node.tagName === "BODY") break;
      node = parent;
    }
    return parts.join(" > ");
  };
  const textOf = (el: Element) =>
    ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 220);
  const headingOf = (el: Element): string | undefined => {
    try {
      const h = doc.evaluate(
        "ancestor-or-self::*[self::h1 or self::h2 or self::h3][1] | preceding::*[self::h1 or self::h2 or self::h3][1]",
        el,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      );
      const node = h.snapshotLength > 0 ? h.snapshotItem(h.snapshotLength - 1) : null;
      const text = node ? (node.textContent || "").replace(/\s+/g, " ").trim() : "";
      return text ? text.slice(0, 200) : undefined;
    } catch {
      return undefined;
    }
  };
  const describeEl = (el: Element) => {
    const s = selectorOf(el);
    return s.length > 70 ? "…" + s.slice(-69) : s;
  };

  // ---------- anchors ----------
  const elementAnchor = (el: Element) => ({
    selector: selectorOf(el),
    tag: el.tagName.toLowerCase(),
    text: textOf(el) || undefined,
    heading: headingOf(el),
    rect: docRect(el.getBoundingClientRect()),
  });
  const textAnchor = (range: Range) => {
    const quote = range.toString().replace(/\s+/g, " ").trim().slice(0, 1000);
    let container: any = range.commonAncestorContainer;
    if (container.nodeType !== 1) container = container.parentElement;
    const full = (container.textContent || "").replace(/\s+/g, " ");
    const at = full.indexOf(quote);
    const rects = Array.from(range.getClientRects())
      .filter((r) => r.width > 0 && r.height > 0)
      .slice(0, 40)
      .map((r) => docRect(r));
    return {
      selector: selectorOf(container),
      tag: container.tagName.toLowerCase(),
      quote,
      prefix: at > 0 ? full.slice(Math.max(0, at - 60), at).trim() || undefined : undefined,
      suffix: at >= 0 ? full.slice(at + quote.length, at + quote.length + 60).trim() || undefined : undefined,
      heading: headingOf(container),
      rect: docRect(range.getBoundingClientRect()),
      rects,
    };
  };
  const areaAnchor = (rect: { x: number; y: number; w: number; h: number }) => {
    const pts: [number, number][] = [
      [0.5, 0.5],
      [0.2, 0.2],
      [0.8, 0.2],
      [0.2, 0.8],
      [0.8, 0.8],
    ];
    const seen = new Set<Element>();
    const covers: string[] = [];
    if (capture) capture.style.pointerEvents = "none";
    for (const [px, py] of pts) {
      const cx = rect.x - window.scrollX + rect.w * px;
      const cy = rect.y - window.scrollY + rect.h * py;
      const el = doc.elementFromPoint(cx, cy);
      if (!el || isOurs(el) || el === doc.body || el === doc.documentElement || seen.has(el)) continue;
      seen.add(el);
      covers.push(selectorOf(el));
      if (covers.length >= 4) break;
    }
    if (capture) capture.style.pointerEvents = "auto";
    const first = Array.from(seen)[0];
    return { rect, covers, heading: first ? headingOf(first) : undefined };
  };

  // Re-locate a saved anchor in the current layout; fall back to saved rects.
  const findText = (scope: Element, quote: string): Range | null => {
    const walker = doc.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let flat = "";
    const map: { node: Text; start: number }[] = [];
    let n: any;
    while ((n = walker.nextNode())) {
      if (isOurs(n.parentElement)) continue;
      nodes.push(n);
      map.push({ node: n, start: flat.length });
      flat += n.data;
    }
    const norm = (s: string) => s.replace(/\s+/g, " ");
    const target = norm(quote);
    // Build a whitespace-normalised index back to raw offsets.
    let normText = "";
    const back: number[] = [];
    for (let i = 0; i < flat.length; i++) {
      const ch = /\s/.test(flat[i]) ? " " : flat[i];
      if (ch === " " && normText.endsWith(" ")) continue;
      normText += ch;
      back.push(i);
    }
    const hit = normText.indexOf(target);
    if (hit < 0 || target.length === 0) return null;
    const rawStart = back[hit];
    const rawEnd = back[hit + target.length - 1] + 1;
    const locate = (off: number) => {
      for (let i = map.length - 1; i >= 0; i--) {
        if (off >= map[i].start) return { node: map[i].node, offset: Math.min(off - map[i].start, map[i].node.data.length) };
      }
      return null;
    };
    const a = locate(rawStart);
    const b = locate(rawEnd);
    if (!a || !b) return null;
    const range = doc.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    return range;
  };
  const resolve = (c: any) => {
    const a = c.anchor;
    try {
      if ((c.kind === "element" || c.kind === "edit") && a.selector) {
        const el = doc.querySelector(a.selector);
        if (el) return { rect: docRect(el.getBoundingClientRect()), rects: null };
      }
      if (c.kind === "text" && a.quote) {
        const scope = (a.selector && doc.querySelector(a.selector)) || doc.body;
        const range = findText(scope, a.quote) || (scope !== doc.body ? findText(doc.body, a.quote) : null);
        if (range) {
          const rects = Array.from(range.getClientRects())
            .filter((r) => r.width > 0 && r.height > 0)
            .slice(0, 40)
            .map((r) => docRect(r));
          return { rect: docRect(range.getBoundingClientRect()), rects };
        }
      }
    } catch {
      /* fall through */
    }
    return { rect: a.rect, rects: a.rects || null };
  };

  // ---------- text editing ----------
  const norm = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();
  const snapshots = new Map<string, string>(); // selector -> original innerHTML
  const liveEdited = new Set<string>(); // selectors that show new text because of this page load
  const pendingEdits = new Set<string>(); // selectors posted but not yet in the comment list
  const appliedReported = new Set<string>();
  let editing: { el: HTMLElement; selector: string; before: string; html: string; outline: string; offset: string; ce: string | null } | null = null;
  const NOT_EDITABLE = /^(SCRIPT|STYLE|TEXTAREA|INPUT|SELECT|OPTION|SVG|CANVAS|VIDEO|AUDIO|IFRAME|IMG|HTML|BODY)$/;
  const editTarget = (start: Element | null): HTMLElement | null => {
    let el: Element | null = start;
    while (el && el !== doc.body && el !== doc.documentElement) {
      if (isOurs(el) || NOT_EDITABLE.test(el.tagName.toUpperCase())) return null;
      const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || "").trim() !== "");
      if (hasText) return el as HTMLElement;
      el = el.parentElement;
    }
    return null;
  };
  const startEdit = (el: HTMLElement, x: number, y: number) => {
    if (editing) finishEdit(true);
    const selector = selectorOf(el);
    if (!snapshots.has(selector)) snapshots.set(selector, el.innerHTML);
    editing = {
      el,
      selector,
      before: norm(el.innerText),
      html: el.innerHTML,
      outline: el.style.outline,
      offset: el.style.outlineOffset,
      ce: el.getAttribute("contenteditable"),
    };
    el.setAttribute("contenteditable", "plaintext-only");
    if (el.contentEditable !== "plaintext-only") el.setAttribute("contenteditable", "true");
    el.style.outline = "2px solid #6d5dfc";
    el.style.outlineOffset = "2px";
    el.focus();
    const caret = (doc as any).caretRangeFromPoint ? (doc as any).caretRangeFromPoint(x, y) : null;
    if (caret && el.contains(caret.startContainer)) {
      const s = window.getSelection();
      s?.removeAllRanges();
      s?.addRange(caret);
    }
  };
  const finishEdit = (save: boolean) => {
    const ed = editing;
    if (!ed) return;
    editing = null;
    if (ed.ce === null) ed.el.removeAttribute("contenteditable");
    else ed.el.setAttribute("contenteditable", ed.ce);
    ed.el.style.outline = ed.outline;
    ed.el.style.outlineOffset = ed.offset;
    const after = norm(ed.el.innerText);
    if (!save) {
      ed.el.innerHTML = ed.html;
      return;
    }
    if (after === ed.before) return;
    liveEdited.add(ed.selector);
    pendingEdits.add(ed.selector);
    const anchor = { ...elementAnchor(ed.el), text: ed.before.slice(0, 220) };
    post({ type: "edit", anchor, before: ed.before, after });
  };
  window.addEventListener(
    "keydown",
    (e) => {
      if (!editing || !editing.el.contains(e.target as Node)) return;
      e.stopImmediatePropagation();
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        finishEdit(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finishEdit(false);
      }
    },
    true,
  );
  const syncEdits = () => {
    const live = new Set<string>();
    for (const c of comments) {
      if (c.kind !== "edit" || !c.anchor || !c.anchor.selector) continue;
      const sel = c.anchor.selector;
      live.add(sel);
      pendingEdits.delete(sel);
      let el: HTMLElement | null = null;
      try {
        el = doc.querySelector(sel) as HTMLElement | null;
      } catch {
        el = null;
      }
      if (!el || (editing && editing.el === el)) continue;
      const cur = norm(el.innerText);
      if (c.status === "resolved") continue;
      if (cur === norm(c.after) && !liveEdited.has(sel)) {
        if (!appliedReported.has(c.id)) {
          appliedReported.add(c.id);
          post({ type: "applied", id: c.id });
        }
      } else if (cur === norm(c.before) && el.children.length === 0) {
        if (!snapshots.has(sel)) snapshots.set(sel, el.innerHTML);
        el.textContent = c.after;
        liveEdited.add(sel);
      }
    }
    // Revert edits that were deleted from the list.
    for (const [sel, html] of Array.from(snapshots.entries())) {
      if (live.has(sel) || pendingEdits.has(sel) || (editing && editing.selector === sel)) continue;
      try {
        const el = doc.querySelector(sel) as HTMLElement | null;
        if (el && liveEdited.has(sel)) el.innerHTML = html;
      } catch {
        /* ignore */
      }
      snapshots.delete(sel);
      liveEdited.delete(sel);
    }
  };

  // ---------- rendering ----------
  const box = (cls: string, r: any) => {
    const d = doc.createElement("div");
    d.className = cls;
    d.style.left = r.x + "px";
    d.style.top = r.y + "px";
    d.style.width = r.w + "px";
    d.style.height = r.h + "px";
    return d;
  };
  const render = () => {
    mount();
    syncEdits();
    marks.textContent = "";
    for (const c of comments) {
      const { rect, rects } = resolve(c);
      const st = c.status === "draft" ? "" : " " + c.status;
      if (c.kind === "element") marks.appendChild(box("outline" + st, rect));
      if (c.kind === "edit") marks.appendChild(box("editmark" + st, rect));
      if (c.kind === "area") marks.appendChild(box("area" + st, rect));
      if (c.kind === "text") {
        const hl = c.status === "sent" || c.status === "resolved" ? " " + c.status : "";
        for (const r of rects || [rect]) marks.appendChild(box("hl" + hl, r));
      }
      const pin = doc.createElement("div");
      pin.className = "pin" + (c.kind === "edit" ? " edit" : "") + st;
      pin.textContent = c.status === "resolved" ? "✓" : String(c.n);
      pin.title = c.status === "resolved"
        ? `#${c.n} resolved${c.resolution ? ": " + c.resolution : ""}\n${c.comment}`
        : c.comment;
      pin.dataset.id = c.id;
      const px = c.kind === "text" && rects && rects.length ? rects[rects.length - 1].x + rects[rects.length - 1].w : rect.x;
      const py = c.kind === "text" && rects && rects.length ? rects[rects.length - 1].y : rect.y;
      pin.style.left = Math.max(12, px) + "px";
      pin.style.top = Math.max(12, py) + "px";
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        openPopover({
          id: c.id,
          draft: null,
          at: { x: px, y: py + 14 },
          value: c.kind === "edit" ? c.after ?? c.comment : c.comment,
          label:
            c.status === "resolved"
              ? `#${c.n} · resolved${c.resolution ? ": " + c.resolution : ""}`
              : c.kind === "edit"
                ? `#${c.n} · was “${(c.before || "").slice(0, 50)}${(c.before || "").length > 50 ? "…" : ""}”`
                : `#${c.n} · ${c.kind}`,
          deleteLabel: c.kind === "edit" ? "Revert" : "Delete",
        });
      });
      marks.appendChild(pin);
    }
  };
  let renderTimer: any = null;
  const scheduleRender = () => {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 120);
  };
  window.addEventListener("resize", scheduleRender);
  window.addEventListener("load", scheduleRender);
  try {
    new ResizeObserver(scheduleRender).observe(doc.body || doc.documentElement);
  } catch {
    /* old engines */
  }

  // ---------- popover ----------
  const closePopover = () => {
    if (pop) pop.remove();
    pop = null;
    open = null;
  };
  const openPopover = (opts: { id: string | null; draft: any | null; at: { x: number; y: number }; value: string; label: string; deleteLabel?: string }) => {
    closePopover();
    open = { id: opts.id, draft: opts.draft };
    pop = doc.createElement("div");
    pop.className = "pop";
    const maxX = window.scrollX + doc.documentElement.clientWidth - 310;
    pop.style.left = Math.max(window.scrollX + 8, Math.min(opts.at.x, maxX)) + "px";
    pop.style.top = Math.max(window.scrollY + 8, opts.at.y + 8) + "px";
    pop.innerHTML = `<div class="k"></div><textarea placeholder="Write a comment for the agent"></textarea><div class="row"><button class="p" data-a="save">${opts.id ? "Save" : "Comment"}</button><button data-a="cancel">Cancel</button>${opts.id ? `<button class="d" data-a="delete">${opts.deleteLabel || "Delete"}</button>` : ""}</div><div class="keys"></div>`;
    (pop.querySelector(".k") as HTMLElement).textContent = opts.label;
    const mac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
    (pop.querySelector(".keys") as HTMLElement).textContent = mac
      ? "↵ save · ⌘↵ save and send · ⇧↵ new line"
      : "Enter save · Ctrl+Enter save and send · Shift+Enter new line";
    const ta = pop.querySelector("textarea") as HTMLTextAreaElement;
    ta.value = opts.value;
    const save = (send = false) => {
      const text = ta.value.trim();
      if (!text) {
        ta.focus();
        return;
      }
      if (open && open.id) post({ type: "update", id: open.id, comment: text, send });
      else if (open && open.draft) post({ type: "create", kind: open.draft.kind, anchor: open.draft.anchor, comment: text, send });
      closePopover();
      clearTemp();
    };
    pop.addEventListener("click", (e) => {
      e.stopPropagation();
      const a = (e.target as HTMLElement).closest("button")?.getAttribute("data-a");
      if (a === "save") save();
      if (a === "cancel") {
        closePopover();
        clearTemp();
      }
      if (a === "delete" && open && open.id) {
        post({ type: "delete", id: open.id });
        closePopover();
      }
    });
    for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "keyup", "keypress"]) {
      pop.addEventListener(t, (e) => e.stopPropagation());
    }
    pop.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      const newLine = () => {
        e.preventDefault();
        ta.setRangeText("\n", ta.selectionStart, ta.selectionEnd, "end");
      };
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        save(true);
      } else if (e.key === "Enter" && e.shiftKey) {
        newLine();
      } else if (e.key === "Enter" && !e.altKey) {
        e.preventDefault();
        save(false);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePopover();
        clearTemp();
      }
    });
    ui.appendChild(pop);
    setTimeout(() => ta.focus(), 0);
  };
  let temp: HTMLElement[] = [];
  const clearTemp = () => {
    for (const t of temp) t.remove();
    temp = [];
  };

  // ---------- modes ----------
  const hideHover = () => {
    hover.style.display = "none";
  };
  const setMode = (next: ReviewMode, fromInside = false) => {
    if (next !== "edit" && editing) finishEdit(true);
    mode = next;
    hideHover();
    if (capture) {
      capture.remove();
      capture = null;
    }
    if (mode === "area") {
      capture = doc.createElement("div");
      capture.className = "capture";
      wireArea(capture);
      ui.insertBefore(capture, ui.firstChild);
    }
    doc.documentElement.style.cursor = mode === "element" ? "crosshair" : mode === "text" || mode === "edit" ? "text" : "";
    if (fromInside) post({ type: "mode", mode });
  };

  const inPop = (e: Event) => pop !== null && e.composedPath().includes(pop);
  window.addEventListener(
    "mousemove",
    (e) => {
      if ((mode !== "element" && mode !== "edit") || open) return;
      const el = (mode === "edit" ? editTarget(e.target as Element) : (e.target as Element)) as Element | null;
      if (!el || isOurs(el) || el === doc.documentElement || (editing && editing.el === el)) return hideHover();
      const r = docRect(el.getBoundingClientRect());
      hover.style.display = "block";
      hover.style.left = r.x + "px";
      hover.style.top = r.y + "px";
      hover.style.width = r.w + "px";
      hover.style.height = r.h + "px";
      (hover.firstElementChild as HTMLElement).textContent = mode === "edit" ? "Edit text · " + describeEl(el) : describeEl(el);
    },
    true,
  );
  const block = (e: Event) => {
    if ((mode !== "element" && mode !== "edit") || inPop(e) || isOurs(e.target)) return;
    if (mode === "edit" && editing && editing.el.contains(e.target as Node)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "submit"]) {
    window.addEventListener(t, block, true);
  }
  window.addEventListener(
    "click",
    (e) => {
      if (inPop(e)) return;
      if (mode === "edit" && !isOurs(e.target)) {
        if (editing && editing.el.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopPropagation();
        if (editing) finishEdit(true);
        const target = editTarget(e.target as Element);
        if (!target) return;
        hideHover();
        startEdit(target, (e as MouseEvent).clientX, (e as MouseEvent).clientY);
        return;
      }
      if (mode === "element" && !isOurs(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        const el = e.target as Element;
        if (!el || el === doc.documentElement) return;
        const anchor = elementAnchor(el);
        hideHover();
        const t = box("outline", anchor.rect);
        ui.appendChild(t);
        temp.push(t);
        openPopover({ id: null, draft: { kind: "element", anchor }, at: { x: anchor.rect.x, y: anchor.rect.y + Math.min(anchor.rect.h, 260) }, value: "", label: describeEl(el) });
        return;
      }
      if (mode !== "browse" && pop && !isOurs(e.target)) {
        closePopover();
        clearTemp();
      }
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    (e) => {
      if (mode !== "text" || inPop(e) || isOurs(e.target)) return;
      setTimeout(() => {
        const s = window.getSelection();
        if (!s || s.isCollapsed || s.rangeCount === 0) return;
        const range = s.getRangeAt(0);
        if (!range.toString().trim()) return;
        const anchor = textAnchor(range);
        for (const r of anchor.rects) {
          const t = box("hl", r);
          ui.appendChild(t);
          temp.push(t);
        }
        const last = anchor.rects[anchor.rects.length - 1] || anchor.rect;
        s.removeAllRanges();
        openPopover({ id: null, draft: { kind: "text", anchor }, at: { x: last.x, y: last.y + last.h }, value: "", label: `“${anchor.quote.slice(0, 60)}${anchor.quote.length > 60 ? "…" : ""}”` });
      }, 0);
    },
    true,
  );
  const wireArea = (layer: HTMLElement) => {
    let start: { x: number; y: number } | null = null;
    let drag: HTMLElement | null = null;
    layer.addEventListener("pointerdown", (e) => {
      if (pop) {
        closePopover();
        clearTemp();
      }
      e.preventDefault();
      start = { x: e.clientX + window.scrollX, y: e.clientY + window.scrollY };
      drag = doc.createElement("div");
      drag.className = "drag";
      ui.appendChild(drag);
      layer.setPointerCapture(e.pointerId);
    });
    layer.addEventListener("pointermove", (e) => {
      if (!start || !drag) return;
      const x = e.clientX + window.scrollX;
      const y = e.clientY + window.scrollY;
      drag.style.left = Math.min(x, start.x) + "px";
      drag.style.top = Math.min(y, start.y) + "px";
      drag.style.width = Math.abs(x - start.x) + "px";
      drag.style.height = Math.abs(y - start.y) + "px";
    });
    layer.addEventListener("pointerup", (e) => {
      if (!start || !drag) return;
      const x = e.clientX + window.scrollX;
      const y = e.clientY + window.scrollY;
      const rect = { x: Math.min(x, start.x), y: Math.min(y, start.y), w: Math.abs(x - start.x), h: Math.abs(y - start.y) };
      start = null;
      if (rect.w < 8 || rect.h < 8) {
        drag.remove();
        drag = null;
        return;
      }
      temp.push(drag);
      drag = null;
      const anchor = areaAnchor(rect);
      openPopover({ id: null, draft: { kind: "area", anchor }, at: { x: rect.x, y: rect.y + rect.h }, value: "", label: `Area ${Math.round(rect.w)}×${Math.round(rect.h)} px` });
    });
    layer.addEventListener("wheel", (e) => {
      window.scrollBy(e.deltaX, e.deltaY);
    }, { passive: true });
  };
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && !pop && !editing && mode !== "browse") setMode("browse", true);
    },
    true,
  );

  // ---------- messages from the panel ----------
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== window.parent || !d || d.__hr !== true || d.nonce !== nonce) return;
    if (d.type === "comments" && Array.isArray(d.comments)) {
      comments = d.comments;
      render();
    } else if (d.type === "mode") {
      closePopover();
      clearTemp();
      setMode(d.mode);
    } else if (d.type === "visibility") {
      marks.classList.toggle("hidden", d.hidden === true);
      if (d.hidden === true) {
        closePopover();
        clearTemp();
      }
    } else if (d.type === "focus") {
      marks.classList.remove("hidden");
      const c = comments.find((x) => x.id === d.id);
      if (!c) return;
      const { rect } = resolve(c);
      window.scrollTo({ top: Math.max(0, rect.y - 120), left: Math.max(0, rect.x - 40), behavior: "smooth" });
      const pin = marks.querySelector(`.pin[data-id="${CSS.escape(c.id)}"]`);
      if (pin) {
        pin.classList.remove("flash");
        void (pin as HTMLElement).offsetWidth;
        pin.classList.add("flash");
      }
    }
  });
  post({ type: "ready" });
}

/** Inline the review layer and a <base> into the page's HTML. */
export function buildReviewDocument(html: string, baseHref: string | null, nonce: string): string {
  const script = `<script data-html-review>(${reviewLayer.toString()})(${JSON.stringify(nonce)});<\/script>`;
  let out = html;
  const hasBase = /<base\s[^>]*href=/i.test(out);
  const baseTag = baseHref && !hasBase ? `<base href="${baseHref.replace(/"/g, "&quot;")}">` : "";
  if (baseTag) {
    if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + baseTag);
    else if (/<html[^>]*>/i.test(out)) out = out.replace(/<html[^>]*>/i, (m) => m + "<head>" + baseTag + "</head>");
    else out = baseTag + out;
  }
  const lastBody = out.toLowerCase().lastIndexOf("</body>");
  if (lastBody >= 0) out = out.slice(0, lastBody) + script + out.slice(lastBody);
  else out += script;
  return out;
}
