// bb-plugin-html-review — backend entry.
//
// Stores review comments per file and resolves a temporary preview URL for
// the reviewed file's folder, so pages with relative assets still load in
// the sandboxed review frame.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_COMMENTS,
  commentSchema,
  fileKey,
  fileSourceSchema,
  type FileSource,
  type ReviewComment,
} from "./model";

const fileRef = z.object({
  path: z.string().min(1).max(4096),
  source: fileSourceSchema,
});

export const rpcContract = defineRpcContract({
  comments_get: {
    input: fileRef,
    output: z.object({ comments: z.array(commentSchema) }),
  },
  comments_put: {
    input: fileRef.extend({ comments: z.array(commentSchema).max(MAX_COMMENTS) }),
    output: z.object({ ok: z.literal(true) }),
  },
  comments_files: {
    input: z.null(),
    output: z.object({
      files: z.array(
        z.object({ path: z.string(), source: fileSourceSchema, open: z.number(), total: z.number(), updatedAt: z.number() }),
      ),
    }),
  },
  preview_base: {
    input: fileRef,
    output: z.object({ baseHref: z.string().nullable(), reason: z.string().nullable() }),
  },
  edit_target_info: {
    input: fileRef,
    output: z.object({ writable: z.boolean(), generatedHint: z.string().nullable(), reason: z.string().nullable() }),
  },
  apply_edits: {
    input: fileRef.extend({
      edits: z
        .array(z.object({ id: z.string().max(64), before: z.string().max(4000), after: z.string().max(4000) }))
        .min(1)
        .max(200),
    }),
    output: z.object({
      results: z.array(z.object({ id: z.string(), ok: z.boolean(), reason: z.string().nullable() })),
      written: z.boolean(),
    }),
  },
});

interface StoredFile {
  path: string;
  source: FileSource;
  comments: ReviewComment[];
  updatedAt: number;
}

const INDEX_KEY = "files-index";
const storageKey = (path: string, source: FileSource) =>
  "file:" + createHash("sha256").update(fileKey(path, source)).digest("hex").slice(0, 32);

function encodeSegments(relative: string): string {
  return relative
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .map(encodeURIComponent)
    .join("/");
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern for `text` as it may appear in HTML source: any run of whitespace matches any other. */
function sourcePattern(text: string): RegExp | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return new RegExp(words.map(escapeRegExp).join("\\s+"), "g");
}

/** Replace `before` with `after` once in `html`, or explain why not. */
export function replaceOnce(html: string, before: string, after: string): { html: string } | { reason: string } {
  for (const candidate of [before, escapeHtml(before)]) {
    const pattern = sourcePattern(candidate);
    if (!pattern) return { reason: "The old text is empty." };
    const matches = html.match(pattern);
    if (!matches || matches.length === 0) continue;
    if (matches.length > 1) return { reason: `The old text appears ${matches.length} times in the file.` };
    return { html: html.replace(pattern, () => escapeHtml(after)) };
  }
  return { reason: "The old text is not in the file as plain text. It may span tags, or a build may create it." };
}

const GENERATED_DIRS = new Set(["out", "dist", "build", "_site", "public", ".next", ".output"]);

export default async function plugin(bb: BbPluginApi) {
  async function readFile(path: string, source: FileSource): Promise<StoredFile | null> {
    return (await bb.storage.kv.get<StoredFile>(storageKey(path, source))) ?? null;
  }

  async function writeFile(path: string, source: FileSource, comments: ReviewComment[]) {
    const key = storageKey(path, source);
    const index = (await bb.storage.kv.get<string[]>(INDEX_KEY)) ?? [];
    if (comments.length === 0) {
      await bb.storage.kv.delete(key);
      await bb.storage.kv.set(INDEX_KEY, index.filter((k) => k !== key));
    } else {
      await bb.storage.kv.set(key, { path, source, comments, updatedAt: Date.now() } satisfies StoredFile);
      if (!index.includes(key)) await bb.storage.kv.set(INDEX_KEY, [...index, key]);
    }
    bb.realtime.publish("comments-changed", { key });
  }

  /** Absolute root folder, host and the file's path relative to that root. */
  async function locate(
    path: string,
    source: FileSource,
  ): Promise<{ hostId: string | undefined; root: string; relativeDir: string; filePath: string } | string> {
    const clean = path.replace(/^\/+/u, "");
    if (source.kind === "thread-storage") {
      if (!source.threadId) return "The file has no thread.";
      const loc = await bb.sdk.threads.storageLocation({ threadId: source.threadId });
      return {
        hostId: loc.hostId,
        root: loc.storageRootPath,
        relativeDir: posix.dirname(clean),
        filePath: posix.join(loc.storageRootPath, clean),
      };
    }
    if (source.kind === "workspace") {
      if (!source.environmentId) return "Project files without an environment have no preview root.";
      const env = await bb.sdk.environments.get({ environmentId: source.environmentId });
      if (!env.path) return "The environment has no path.";
      return { hostId: env.hostId, root: env.path, relativeDir: posix.dirname(clean), filePath: posix.join(env.path, clean) };
    }
    // Host files: the path is absolute on the thread's host.
    if (!path.startsWith("/")) return "The host path is not absolute.";
    let hostId: string | undefined;
    if (source.threadId) {
      const thread = (await bb.sdk.threads.get({ threadId: source.threadId })) as { environmentId?: string | null };
      if (thread.environmentId) {
        hostId = (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
      }
    }
    return { hostId, root: posix.dirname(path), relativeDir: ".", filePath: path };
  }

  bb.rpc.register(rpcContract, {
    comments_get: async ({ path, source }) => ({
      comments: (await readFile(path, source))?.comments ?? [],
    }),
    comments_put: async ({ path, source, comments }) => {
      await writeFile(path, source, comments);
      return { ok: true as const };
    },
    comments_files: async () => {
      const index = (await bb.storage.kv.get<string[]>(INDEX_KEY)) ?? [];
      const files = [];
      for (const key of index) {
        const stored = await bb.storage.kv.get<StoredFile>(key);
        if (!stored) continue;
        files.push({
          path: stored.path,
          source: stored.source,
          open: stored.comments.filter((c) => c.status !== "resolved").length,
          total: stored.comments.length,
          updatedAt: stored.updatedAt,
        });
      }
      files.sort((a, b) => b.updatedAt - a.updatedAt);
      return { files };
    },
    edit_target_info: async ({ path, source }) => {
      try {
        const where = await locate(path, source);
        if (typeof where === "string") return { writable: false, generatedHint: null, reason: where };
        const parts = where.filePath.split("/");
        const genDir = parts.slice(0, -1).find((p) => GENERATED_DIRS.has(p));
        let hint: string | null = genDir ? `The file is inside a \`${genDir}/\` folder, so a build probably creates it.` : null;
        // A build script next to the file, or one level up, is a strong sign.
        for (const dir of [posix.dirname(where.filePath), posix.dirname(posix.dirname(where.filePath))]) {
          for (const name of ["build.py", "build.js", "build.mjs", "build.sh", "Makefile"]) {
            try {
              await bb.sdk.files.read({ hostId: where.hostId, path: posix.join(dir, name) });
              hint = `A build script (\`${posix.join(posix.relative(where.root, dir) || ".", name)}\`) sits near this file, so a build probably creates it.`;
              break;
            } catch {
              /* not there */
            }
          }
          if (hint && hint.startsWith("A build script")) break;
        }
        return { writable: true, generatedHint: hint, reason: null };
      } catch (error) {
        return { writable: false, generatedHint: null, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    apply_edits: async ({ path, source, edits }) => {
      const where = await locate(path, source);
      if (typeof where === "string") {
        return { written: false, results: edits.map((e) => ({ id: e.id, ok: false, reason: where })) };
      }
      const file = await bb.sdk.files.read({ hostId: where.hostId, path: where.filePath, rootPath: where.root });
      const raw = file as unknown as { content: string; contentEncoding?: string; sha256: string };
      let html = raw.contentEncoding === "base64" ? Buffer.from(raw.content, "base64").toString("utf8") : raw.content;
      const results: { id: string; ok: boolean; reason: string | null }[] = [];
      for (const edit of edits) {
        const out = replaceOnce(html, edit.before, edit.after);
        if ("html" in out) {
          html = out.html;
          results.push({ id: edit.id, ok: true, reason: null });
        } else {
          results.push({ id: edit.id, ok: false, reason: out.reason });
        }
      }
      if (!results.some((r) => r.ok)) return { written: false, results };
      const saved = await bb.sdk.files.write({
        hostId: where.hostId,
        path: where.filePath,
        rootPath: where.root,
        content: html,
        expectedSha256: raw.sha256,
      });
      if ((saved as { outcome?: string }).outcome === "conflict") {
        return {
          written: false,
          results: edits.map((e) => ({ id: e.id, ok: false, reason: "The file changed while writing. Reload the page and try again." })),
        };
      }
      bb.log.info(`apply_edits wrote ${results.filter((r) => r.ok).length} edit(s) to ${where.filePath}`);
      return { written: true, results };
    },
    preview_base: async ({ path, source }) => {
      try {
        const where = await locate(path, source);
        if (typeof where === "string") return { baseHref: null, reason: where };
        const preview = await bb.sdk.files.createPreview({
          hostId: where.hostId,
          rootPath: where.root,
          ttlMs: 60 * 60 * 1000,
        });
        const dir = encodeSegments(where.relativeDir);
        const base = preview.baseUrl.replace(/\/+$/u, "");
        return { baseHref: `${base}/${dir ? dir + "/" : ""}`, reason: null };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        bb.log.warn(`preview_base failed: ${reason}`);
        return { baseHref: null, reason };
      }
    },
  });

  bb.cli.register({
    name: "html-review",
    summary: "List HTML Review comments left on HTML files",
    commands: [
      { name: "list", summary: "List files with review comments", usage: "bb html-review list [--json]" },
      {
        name: "show",
        summary: "Show the comments on one file (match by path suffix)",
        usage: "bb html-review show <path> [--json]",
      },
      {
        name: "resolve",
        summary: "Mark comments as resolved after you address them; the pins turn green",
        usage: 'bb html-review resolve <path> <n...|all> [--note "what changed"] [--json]',
      },
      {
        name: "reopen",
        summary: "Mark resolved comments as open again",
        usage: "bb html-review reopen <path> <n...|all> [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      let note: string | undefined;
      const args: string[] = [];
      for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--json") continue;
        if (a === "--note") {
          note = argv[++i];
          continue;
        }
        if (a.startsWith("--note=")) {
          note = a.slice("--note=".length);
          continue;
        }
        args.push(a);
      }
      const [command, ...rest] = args;
      const index = (await bb.storage.kv.get<string[]>(INDEX_KEY)) ?? [];
      const stored: StoredFile[] = [];
      for (const key of index) {
        const s = await bb.storage.kv.get<StoredFile>(key);
        if (s) stored.push(s);
      }
      if (command === "list") {
        const rows = stored.map((s) => ({
          path: s.path,
          source: s.source.kind,
          open: s.comments.filter((c) => c.status !== "resolved").length,
          total: s.comments.length,
        }));
        return {
          exitCode: 0,
          stdout: json
            ? JSON.stringify(rows)
            : rows.length === 0
              ? "No review comments."
              : rows.map((r) => `${r.open}/${r.total} open  ${r.source}  ${r.path}`).join("\n"),
        };
      }
      if (command === "show" && rest[0]) {
        const match = stored.find((s) => s.path === rest[0] || s.path.endsWith(rest[0]!));
        if (!match) return { exitCode: 1, stderr: `No comments on a file matching ${rest[0]}.` };
        const text = match.comments
          .map(
            (c) =>
              `#${c.n} [${c.kind}, ${c.status}] ${c.anchor.selector ?? c.anchor.quote ?? ""}\n   ${c.comment}` +
              (c.resolution ? `\n   resolved: ${c.resolution}` : ""),
          )
          .join("\n");
        return { exitCode: 0, stdout: (json ? JSON.stringify(match) : text).slice(0, 60_000) };
      }
      if ((command === "resolve" || command === "reopen") && rest[0] && rest.length > 1) {
        const target = rest[0]!;
        let matches = stored.filter((s) => s.path === target);
        if (matches.length === 0) matches = stored.filter((s) => s.path.endsWith(target) || target.endsWith(s.path));
        const paths = [...new Set(matches.map((m) => m.path))];
        if (paths.length === 0) return { exitCode: 1, stderr: `No comments on a file matching ${target}.` };
        if (paths.length > 1) return { exitCode: 1, stderr: `More than one file matches ${target}:\n${paths.join("\n")}` };
        const all = rest.slice(1).includes("all");
        const wanted = new Set(rest.slice(1).filter((n) => /^\d+$/.test(n)).map(Number));
        if (!all && wanted.size === 0) return { exitCode: 1, stderr: "Give the comment numbers, or all." };
        const cleanNote = note?.trim().slice(0, 1000) || undefined;
        const changed: number[] = [];
        for (const file of matches) {
          const next = file.comments.map((c) => {
            if (!(all || wanted.has(c.n))) return c;
            if (command === "resolve" && c.status !== "resolved") {
              changed.push(c.n);
              return { ...c, status: "resolved" as const, resolution: cleanNote, resolvedBy: "agent" as const, resolvedAt: Date.now(), updatedAt: Date.now() };
            }
            if (command === "reopen" && c.status === "resolved") {
              changed.push(c.n);
              const { resolution: _r, resolvedBy: _b, resolvedAt: _a, ...rest2 } = c;
              return { ...rest2, status: "sent" as const, updatedAt: Date.now() };
            }
            return c;
          });
          await writeFile(file.path, file.source, next);
        }
        const verb = command === "resolve" ? "Resolved" : "Reopened";
        const result = { path: paths[0], changed: [...new Set(changed)].sort((a, b) => a - b) };
        return {
          exitCode: 0,
          stdout: json
            ? JSON.stringify(result)
            : result.changed.length === 0
              ? "No comments changed."
              : `${verb} ${result.changed.map((n) => "#" + n).join(", ")} on ${result.path}.`,
        };
      }
      return {
        exitCode: command ? 1 : 0,
        stdout: [
          "Usage:",
          "  bb html-review list [--json]",
          "  bb html-review show <path> [--json]",
          '  bb html-review resolve <path> <n...|all> [--note "what changed"] [--json]',
          "  bb html-review reopen <path> <n...|all> [--json]",
        ].join("\n"),
      };
    },
  });
}
