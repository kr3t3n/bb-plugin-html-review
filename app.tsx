// bb-plugin-html-review — frontend entry.
//
// Registers a file opener for .html and .htm files. The opener shows the page
// in a sandboxed frame with a review layer: pin an element, highlight text or
// draw an area, write a comment, then add the comments to the thread composer.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard,
  useComposers,
  useRealtime,
  useRpc,
  type PluginComposerApi,
  type PluginFileOpenerProps,
  type PluginFileOpenerSource,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import {
  MAX_COMMENTS,
  formatCommentsForPrompt,
  type CommentKind,
  type FileSource,
  type ReviewComment,
} from "./model";
import { buildReviewDocument, type ReviewMode } from "./review-layer";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

function encodeSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** Same-origin bb URL that serves the file's bytes (as the PDF preview does). */
function resolveFileUrl(path: string, source: PluginFileOpenerSource): string | null {
  const filePath = encodeSegments(path.replace(/^\/+/u, ""));
  switch (source.kind) {
    case "workspace":
      if (source.environmentId !== null) {
        return `/api/v1/environments/${encodeURIComponent(source.environmentId)}/files/${filePath}`;
      }
      if (source.projectId !== null) {
        const projectPath = `/api/v1/projects/${encodeURIComponent(source.projectId)}`;
        return source.experimental_hostId
          ? `${projectPath}/hosts/${encodeURIComponent(source.experimental_hostId)}/files/${filePath}`
          : `${projectPath}/files/${filePath}`;
      }
      return null;
    case "host":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/host-files/${filePath}`;
    case "thread-storage":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/thread-storage/files/${filePath}`;
  }
}

function toFileSource(source: PluginFileOpenerSource): FileSource {
  return {
    kind: source.kind,
    threadId: source.threadId,
    environmentId: source.environmentId,
    projectId: source.projectId,
    ...(source.experimental_hostId ? { experimental_hostId: source.experimental_hostId } : {}),
  };
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function pickComposer(composers: readonly PluginComposerApi[], threadId: string | null) {
  return (
    composers.find((c) => c.scope.kind === "thread" && c.scope.threadId === threadId) ??
    composers.find((c) => c.scope.kind === "thread") ??
    composers[0] ??
    null
  );
}

const MODES: { mode: ReviewMode; label: string; icon: string; hint: string }[] = [
  { mode: "browse", label: "Browse", icon: "Explore", hint: "Use the page normally" },
  { mode: "element", label: "Element", icon: "Target", hint: "Click an element to comment on it" },
  { mode: "text", label: "Text", icon: "AlignLeft", hint: "Select text to comment on it" },
  { mode: "area", label: "Area", icon: "Square", hint: "Drag a box to comment on an area" },
  { mode: "edit", label: "Edit", icon: "Edit", hint: "Click text to change it. Enter saves, Shift+Enter adds a line, Escape undoes" },
];

const KIND_LABEL: Record<CommentKind, string> = { element: "Element", text: "Text", area: "Area", edit: "Text change" };
const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const STATUS_LABEL: Record<ReviewComment["status"], string> = {
  draft: "new",
  added: "in prompt",
  sent: "sent",
  resolved: "resolved",
};
const STATUS_COLOR: Record<ReviewComment["status"], string> = {
  draft: "bg-[#6d5dfc]",
  added: "bg-[#d69600]",
  sent: "bg-[#8a8a8a]",
  resolved: "bg-[#12a150]",
};

/** Drop resolution fields; optionally move the comment back to "new". */
function reopenAsDraft(
  c: ReviewComment,
  toDraft: boolean,
  fallback: ReviewComment["status"] = c.status,
): ReviewComment {
  const { resolution: _r, resolvedBy: _b, resolvedAt: _a, ...rest } = c;
  return { ...rest, status: toDraft ? "draft" : fallback === "resolved" ? "sent" : fallback, updatedAt: Date.now() };
}

function useComments(path: string, source: FileSource) {
  const rpc = useRpc<typeof rpcContract>();
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [loaded, setLoaded] = useState(false);
  const latest = useRef<ReviewComment[]>([]);
  const refetch = useCallback(() => {
    rpc.call("comments_get", { path, source }).then(
      (r) => {
        latest.current = r.comments;
        setComments(r.comments);
        setLoaded(true);
      },
      (e) => toast.error(`HTML Review: ${e instanceof Error ? e.message : String(e)}`),
    );
    // source is rebuilt each render; key on its identity fields
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, path, source.kind, source.threadId, source.environmentId, source.projectId]);
  useEffect(refetch, [refetch]);
  useRealtime("comments-changed", refetch);
  const save = useCallback(
    (next: ReviewComment[]) => {
      latest.current = next;
      setComments(next);
      rpc.call("comments_put", { path, source, comments: next }).catch((e) => {
        toast.error(`HTML Review could not save: ${e instanceof Error ? e.message : String(e)}`);
        refetch();
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rpc, path, source.kind, source.threadId, source.environmentId, source.projectId, refetch],
  );
  return { comments, latest, loaded, save };
}

function HtmlReviewOpener({ path, source: rawSource, Original }: PluginFileOpenerProps) {
  const source = useMemo(
    () => toFileSource(rawSource),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawSource.kind, rawSource.threadId, rawSource.environmentId, rawSource.projectId, rawSource.experimental_hostId],
  );
  const rpc = useRpc<typeof rpcContract>();
  const composers = useComposers();
  const { comments, latest, loaded, save } = useComments(path, source);
  const [mode, setMode] = useState<ReviewMode>("browse");
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [useOriginal, setUseOriginal] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const deliverRef = useRef<((send: boolean) => Promise<void>) | null>(null);
  const requestSend = () => setTimeout(() => void deliverRef.current?.(true), 0);
  const nonce = useMemo(() => randomId() + randomId(), [reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const fileUrl = useMemo(() => resolveFileUrl(path, rawSource), [path, rawSource]);

  // Load the page and its preview base, then build the review document.
  useEffect(() => {
    if (useOriginal) return;
    const controller = new AbortController();
    setSrcDoc(null);
    setLoadError(null);
    if (fileUrl === null) {
      setLoadError("This file has no source that HTML Review can read.");
      return;
    }
    const absolute = new URL(fileUrl, window.location.href);
    const fallbackBase = new URL(".", absolute).toString();
    Promise.all([
      fetch(absolute, { credentials: "same-origin", signal: controller.signal }).then(async (r) => {
        if (!r.ok) throw new Error(`The file request failed with status ${r.status}.`);
        return r.text();
      }),
      rpc.call("preview_base", { path, source }).catch(() => ({ baseHref: null, reason: null })),
    ]).then(
      ([html, base]) => {
        if (controller.signal.aborted) return;
        const baseHref = base.baseHref ? new URL(base.baseHref, window.location.href).toString() : fallbackBase;
        setSrcDoc(buildReviewDocument(html, baseHref, nonce));
      },
      (error) => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      },
    );
    return () => controller.abort();
  }, [fileUrl, path, source, rpc, nonce, useOriginal]);

  const postToFrame = useCallback(
    (message: Record<string, unknown>) => {
      frame.current?.contentWindow?.postMessage({ __hr: true, nonce, ...message }, "*");
    },
    [nonce],
  );

  // Keep the frame's pins in sync with the stored comments.
  useEffect(() => {
    postToFrame({ type: "comments", comments });
  }, [comments, postToFrame]);
  useEffect(() => {
    postToFrame({ type: "mode", mode });
  }, [mode, postToFrame]);
  useEffect(() => {
    postToFrame({ type: "visibility", hidden });
  }, [hidden, postToFrame]);

  // Messages from the review layer.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.__hr !== true || data.nonce !== nonce) return;
      if (event.source !== frame.current?.contentWindow) return;
      const current = latest.current;
      switch (data.type) {
        case "ready":
          postToFrame({ type: "comments", comments: current });
          postToFrame({ type: "mode", mode });
          postToFrame({ type: "visibility", hidden });
          return;
        case "mode":
          if (data.mode === "browse" || data.mode === "element" || data.mode === "text" || data.mode === "area" || data.mode === "edit") {
            setMode(data.mode);
          }
          return;
        case "create": {
          const text = typeof data.comment === "string" ? data.comment.trim().slice(0, 4000) : "";
          const kind = data.kind;
          if (!text || (kind !== "element" && kind !== "text" && kind !== "area")) return;
          if (current.length >= MAX_COMMENTS) {
            toast.error(`HTML Review keeps at most ${MAX_COMMENTS} comments per file.`);
            return;
          }
          const now = Date.now();
          const next: ReviewComment = {
            id: randomId(),
            n: current.reduce((m, c) => Math.max(m, c.n), 0) + 1,
            kind,
            comment: text,
            anchor: data.anchor as ReviewComment["anchor"],
            status: "draft",
            createdAt: now,
            updatedAt: now,
          };
          save([...current, next]);
          if (data.send === true) requestSend();
          return;
        }
        case "update": {
          const text = typeof data.comment === "string" ? data.comment.trim().slice(0, 4000) : "";
          if (!text) return;
          save(
            current.map((c) =>
              c.id === data.id
                ? reopenAsDraft(
                    { ...c, comment: text, ...(c.kind === "edit" ? { after: text } : {}) },
                    data.send === true || c.status === "sent" || c.status === "resolved",
                  )
                : c,
            ),
          );
          if (data.send === true) requestSend();
          return;
        }
        case "delete":
          save(current.filter((c) => c.id !== data.id));
          return;
        case "edit": {
          const before = typeof data.before === "string" ? data.before.slice(0, 4000) : null;
          const after = typeof data.after === "string" ? data.after.slice(0, 4000) : null;
          const anchor = data.anchor as ReviewComment["anchor"] | undefined;
          if (before === null || after === null || !anchor || !anchor.selector) return;
          const existing = current.find(
            (c) => c.kind === "edit" && c.status !== "resolved" && c.anchor.selector === anchor.selector,
          );
          const now = Date.now();
          if (existing) {
            if (norm(after) === norm(existing.before)) {
              save(current.filter((c) => c.id !== existing.id));
            } else {
              save(
                current.map((c) =>
                  c.id === existing.id
                    ? { ...c, after, comment: after || "(remove the text)", anchor: { ...anchor, text: c.anchor.text }, status: "draft", updatedAt: now }
                    : c,
                ),
              );
            }
            return;
          }
          if (current.length >= MAX_COMMENTS) {
            toast.error(`HTML Review keeps at most ${MAX_COMMENTS} comments per file.`);
            return;
          }
          save([
            ...current,
            {
              id: randomId(),
              n: current.reduce((m, c) => Math.max(m, c.n), 0) + 1,
              kind: "edit",
              comment: after || "(remove the text)",
              before,
              after,
              anchor,
              status: "draft",
              createdAt: now,
              updatedAt: now,
            },
          ]);
          return;
        }
        case "applied":
          save(
            current.map((c) =>
              c.id === data.id && c.status !== "resolved"
                ? { ...c, status: "resolved", resolution: "The new text is in the file.", resolvedAt: Date.now(), updatedAt: Date.now() }
                : c,
            ),
          );
          return;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [nonce, latest, postToFrame, save, mode, hidden]);

  const pending = comments.filter((c) => c.status === "draft");
  const openCount = comments.filter((c) => c.status !== "resolved").length;
  const openEdits = comments.filter((c) => c.kind === "edit" && c.status !== "resolved");
  const [writeCheck, setWriteCheck] = useState<{ hint: string | null; reason: string | null } | null>(null);
  const [writing, setWriting] = useState(false);
  const askWrite = async () => {
    const info = await rpc.call("edit_target_info", { path, source }).catch((e) => ({
      writable: false,
      generatedHint: null,
      reason: e instanceof Error ? e.message : String(e),
    }));
    setWriteCheck({ hint: info.generatedHint, reason: info.writable ? null : info.reason ?? "The file cannot be written." });
  };
  const writeEdits = async () => {
    const edits = latest.current.filter((c) => c.kind === "edit" && c.status !== "resolved");
    if (edits.length === 0) return;
    setWriting(true);
    try {
      const res = await rpc.call("apply_edits", {
        path,
        source,
        edits: edits.map((c) => ({ id: c.id, before: c.before ?? "", after: c.after ?? "" })),
      });
      const ok = new Set(res.results.filter((r) => r.ok).map((r) => r.id));
      const failed = res.results.filter((r) => !r.ok);
      if (res.written && ok.size > 0) {
        save(
          latest.current.map((c) =>
            ok.has(c.id)
              ? { ...c, status: "resolved" as const, resolution: "Written to the file.", resolvedBy: "user" as const, resolvedAt: Date.now(), updatedAt: Date.now() }
              : c,
          ),
        );
        toast(`Wrote ${ok.size} ${ok.size === 1 ? "change" : "changes"} to ${path}.`);
        setReloadKey((k) => k + 1);
      }
      for (const f of failed) {
        const c = latest.current.find((x) => x.id === f.id);
        toast.error(`#${c?.n ?? "?"} was not written: ${f.reason ?? "unknown reason"}`);
      }
      setWriteCheck(null);
    } catch (e) {
      toast.error(`The changes were not written: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setWriting(false);
    }
  };
  const toggleResolved = (id: string) =>
    save(
      latest.current.map((c) =>
        c.id !== id
          ? c
          : c.status === "resolved"
            ? reopenAsDraft(c, false, "sent")
            : { ...c, status: "resolved" as const, resolvedBy: "user" as const, resolvedAt: Date.now(), updatedAt: Date.now() },
      ),
    );

  const deliver = async (send: boolean) => {
    const pending = latest.current.filter((c) => c.status === "draft");
    if (pending.length === 0) return;
    const text = formatCommentsForPrompt(path, pending);
    const composer = pickComposer(composers, rawSource.threadId);
    if (composer === null) {
      const copied = await experimental_copyToClipboard({ text });
      toast(copied ? "No composer is open. The comments are on the clipboard." : "No composer is open.");
      return;
    }
    composer.insert(text, { at: "end", block: true });
    const ids = new Set(pending.map((c) => c.id));
    if (send) {
      try {
        await composer.submit();
      } catch (e) {
        toast.error(`The message was not sent: ${e instanceof Error ? e.message : String(e)}`);
        save(latest.current.map((c) => (ids.has(c.id) ? { ...c, status: "added" } : c)));
        return;
      }
      save(latest.current.map((c) => (ids.has(c.id) ? { ...c, status: "sent" } : c)));
      toast(`Sent ${ids.size} ${ids.size === 1 ? "comment" : "comments"} to the thread.`);
    } else {
      composer.focus();
      save(latest.current.map((c) => (ids.has(c.id) ? { ...c, status: "added" } : c)));
    }
  };
  deliverRef.current = deliver;

  if (useOriginal) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
          <Button variant="ghost" size="sm" onClick={() => setUseOriginal(false)}>
            <Icon name="MessageSquarePlus" />
            Back to HTML Review
          </Button>
        </div>
        <div className="min-h-0 flex-1">
          <Original />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-bb-plugin="html-review">
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
        <div className="flex items-center rounded-md border border-border p-0.5" role="group" aria-label="Review mode">
          {MODES.map((m) => (
            <Button
              key={m.mode}
              variant="ghost"
              size="sm"
              aria-pressed={mode === m.mode}
              aria-label={m.hint}
              className="h-7 px-2"
              onClick={() => setMode(m.mode)}
            >
              <Icon name={m.icon} />
              <span className="hidden @[520px]:inline sm:inline">{m.label}</span>
            </Button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {openEdits.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2"
              disabled={writing}
              onClick={() => void askWrite()}
            >
              <Icon name="EditFile" />
              Write {openEdits.length} to file
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-pressed={hidden}
            aria-label={hidden ? "Show the comments on the page" : "Hide the comments on the page"}
            onClick={() => setHidden((v) => !v)}
          >
            <Icon name={hidden ? "EyeOff" : "Eye"} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            aria-pressed={listOpen}
            onClick={() => setListOpen((v) => !v)}
            aria-label="Show the comments"
          >
            <Icon name="MessageSquare" />
            {openCount === comments.length ? comments.length : `${openCount}/${comments.length}`}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2"
            disabled={pending.length === 0}
            onClick={() => void deliver(false)}
          >
            <Icon name="CornerDownLeft" />
            Add {pending.length > 0 ? pending.length : ""} to prompt
          </Button>
          <Button
            size="sm"
            className="h-7 px-2"
            disabled={pending.length === 0}
            onClick={() => void deliver(true)}
          >
            <Icon name="Sent" />
            Send
          </Button>
          <Button variant="ghost" size="icon" className="size-7" aria-label="Reload the page" onClick={() => setReloadKey((k) => k + 1)}>
            <Icon name="RotateCcw" />
          </Button>
          <Button variant="ghost" size="icon" className="size-7" aria-label="Open in bb's own preview" onClick={() => setUseOriginal(true)}>
            <Icon name="AppWindow" />
          </Button>
        </div>
      </div>
      {mode !== "browse" ? (
        <div className="border-b border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground">
          {MODES.find((m) => m.mode === mode)?.hint}. Press Escape to return to browsing.
        </div>
      ) : null}
      {writeCheck !== null ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-3 py-2 text-xs">
          {writeCheck.reason !== null ? (
            <span className="text-destructive">{writeCheck.reason}</span>
          ) : (
            <span className="min-w-0 flex-1 text-foreground">
              Write {openEdits.length} {openEdits.length === 1 ? "change" : "changes"} straight to <code>{path}</code>?
              {writeCheck.hint ? <span className="block text-[#b45309]">{writeCheck.hint} The next build will overwrite direct changes. Send them to the agent instead to change the source.</span> : null}
            </span>
          )}
          <div className="ml-auto flex gap-1">
            {writeCheck.reason === null ? (
              <Button size="sm" className="h-7 px-2" disabled={writing} onClick={() => void writeEdits()}>
                {writing ? "Writing…" : "Write to file"}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => setWriteCheck(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {loadError !== null ? (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
            <p className="text-destructive">{loadError}</p>
            <Button variant="outline" size="sm" onClick={() => setUseOriginal(true)}>
              Open in bb's own preview
            </Button>
          </div>
        ) : srcDoc === null || !loaded ? (
          <div role="status" className="flex h-full items-center justify-center text-sm text-muted-foreground">
            Loading the page…
          </div>
        ) : (
          <iframe
            key={nonce}
            ref={frame}
            title={`HTML Review: ${path}`}
            srcDoc={srcDoc}
            sandbox="allow-scripts allow-popups"
            className="absolute inset-0 h-full w-full border-0 bg-white"
          />
        )}
      </div>
      {listOpen ? (
        <div className="max-h-[40%] min-h-0 overflow-y-auto border-t border-border">
          {comments.length === 0 ? (
            <p className="px-3 py-3 text-sm text-muted-foreground">
              No comments yet. Choose Element, Text or Area, then point at the page.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {comments.map((c) => (
                <li key={c.id} className="flex items-start gap-2 px-3 py-2 text-sm">
                  <button
                    type="button"
                    className={cn(
                      "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white",
                      STATUS_COLOR[c.status],
                    )}
                    title="Show on the page"
                    onClick={() => postToFrame({ type: "focus", id: c.id })}
                  >
                    {c.status === "resolved" ? "✓" : c.n}
                  </button>
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() => postToFrame({ type: "focus", id: c.id })}
                  >
                    {c.kind === "edit" ? (
                      <span className="block whitespace-pre-wrap">
                        <span className="text-muted-foreground line-through decoration-1">{c.before}</span>{" "}
                        <span className={c.status === "resolved" ? "text-muted-foreground" : "text-foreground"}>{c.after || "(removed)"}</span>
                      </span>
                    ) : (
                      <span className={cn("block whitespace-pre-wrap", c.status === "resolved" ? "text-muted-foreground line-through decoration-1" : "text-foreground")}>
                        {c.comment}
                      </span>
                    )}
                    {c.status === "resolved" && c.resolution ? (
                      <span className="mt-0.5 block whitespace-pre-wrap text-xs text-[#12a150]">
                        {c.resolvedBy === "agent" ? "Agent: " : ""}
                        {c.resolution}
                      </span>
                    ) : null}
                    <span className="block truncate text-xs text-muted-foreground">
                      {KIND_LABEL[c.kind]} ·{" "}
                      {c.kind === "text" ? `“${c.anchor.quote ?? ""}”` : (c.anchor.selector ?? c.anchor.covers?.join(", ") ?? "")}
                      {" · "}
                      {STATUS_LABEL[c.status]}
                    </span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className={cn("size-7 shrink-0", c.status === "resolved" ? "text-[#12a150]" : "text-muted-foreground")}
                    aria-pressed={c.status === "resolved"}
                    aria-label={c.status === "resolved" ? "Reopen the comment" : "Mark the comment as resolved"}
                    onClick={() => toggleResolved(c.id)}
                  >
                    <Icon name="Check" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 shrink-0 text-muted-foreground"
                    aria-label="Delete the comment"
                    onClick={() => save(latest.current.filter((x) => x.id !== c.id))}
                  >
                    <Icon name="Trash2" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {comments.some((c) => c.status !== "draft") ? (
            <div className="flex justify-end gap-2 border-t border-border px-3 py-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => save(latest.current.filter((c) => c.status !== "resolved"))}
              >
                Clear resolved
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => save(latest.current.map((c) => reopenAsDraft(c, true)))}
              >
                Mark all as new
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "html-review",
    title: "HTML Review",
    extensions: ["html", "htm"],
    component: HtmlReviewOpener,
  });
});
