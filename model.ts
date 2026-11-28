// Shared comment model for the HTML Review plugin. Imported by server.ts
// (validation and storage) and app.tsx (rendering and prompt text).
import { z } from "zod";

export const MAX_COMMENTS = 200;
export const MAX_COMMENT_CHARS = 4000;

const rectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().nonnegative(),
  h: z.number().finite().nonnegative(),
});

export const anchorSchema = z.object({
  selector: z.string().max(600).optional(),
  tag: z.string().max(40).optional(),
  text: z.string().max(240).optional(),
  quote: z.string().max(1200).optional(),
  prefix: z.string().max(120).optional(),
  suffix: z.string().max(120).optional(),
  heading: z.string().max(240).optional(),
  covers: z.array(z.string().max(600)).max(6).optional(),
  rect: rectSchema,
  rects: z.array(rectSchema).max(40).optional(),
});
export type Anchor = z.infer<typeof anchorSchema>;

export const commentKindSchema = z.enum(["element", "text", "area", "edit"]);
export type CommentKind = z.infer<typeof commentKindSchema>;

export const commentSchema = z.object({
  id: z.string().min(1).max(64),
  n: z.number().int().positive(),
  kind: commentKindSchema,
  comment: z.string().trim().min(1).max(MAX_COMMENT_CHARS),
  anchor: anchorSchema,
  status: z.enum(["draft", "added", "sent", "resolved"]),
  /** Text changes ("edit" comments): the element's text before and after. */
  before: z.string().max(4000).optional(),
  after: z.string().max(4000).optional(),
  /** Optional note from whoever marked the comment resolved. */
  resolution: z.string().max(1000).optional(),
  resolvedBy: z.enum(["agent", "user"]).optional(),
  resolvedAt: z.number().int().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type ReviewComment = z.infer<typeof commentSchema>;

export const fileSourceSchema = z.object({
  kind: z.enum(["host", "thread-storage", "workspace"]),
  threadId: z.string().nullable(),
  environmentId: z.string().nullable(),
  projectId: z.string().nullable(),
  experimental_hostId: z.string().optional(),
});
export type FileSource = z.infer<typeof fileSourceSchema>;

/** A stable storage key for one file in one source. */
export function fileKey(path: string, source: FileSource): string {
  const owner =
    source.kind === "workspace"
      ? (source.environmentId ?? `project:${source.projectId ?? ""}`)
      : (source.threadId ?? "");
  return `${source.kind}|${owner}|${path}`;
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function describeAnchor(kind: CommentKind, anchor: Anchor): string {
  const parts: string[] = [];
  if (kind === "edit") {
    parts.push(`text change in \`${anchor.selector ?? anchor.tag ?? "unknown"}\``);
    if (anchor.heading) parts.push(`under heading "${clip(anchor.heading, 100)}"`);
    return parts.join("; ");
  }
  const box = `${Math.round(anchor.rect.w)}×${Math.round(anchor.rect.h)} px at x ${Math.round(anchor.rect.x)}, y ${Math.round(anchor.rect.y)}`;
  if (kind === "element") {
    parts.push(`element \`${anchor.selector ?? anchor.tag ?? "unknown"}\``);
    if (anchor.text) parts.push(`text "${clip(anchor.text, 120)}"`);
  } else if (kind === "text") {
    parts.push(`selected text "${clip(anchor.quote ?? "", 300)}"`);
    if (anchor.selector) parts.push(`inside \`${anchor.selector}\``);
  } else {
    parts.push(`area ${box}`);
    if (anchor.covers && anchor.covers.length > 0) {
      parts.push(`covers ${anchor.covers.map((s) => `\`${s}\``).join(", ")}`);
    }
  }
  if (anchor.heading) parts.push(`under heading "${clip(anchor.heading, 100)}"`);
  if (kind !== "area") parts.push(box);
  return parts.join("; ");
}

/** The block that goes into the thread composer. */
export function formatCommentsForPrompt(
  path: string,
  comments: readonly ReviewComment[],
): string {
  const lines = [
    `Review comments on \`${path}\` (HTML Review, ${comments.length} ${comments.length === 1 ? "comment" : "comments"}):`,
    "",
  ];
  for (const comment of comments) {
    lines.push(`${comment.n}. ${describeAnchor(comment.kind, comment.anchor)}`);
    if (comment.kind === "edit") {
      lines.push(`   - old: "${comment.before ?? ""}"`);
      lines.push(`   + new: "${comment.after ?? ""}"`);
      continue;
    }
    for (const line of comment.comment.trim().split("\n")) {
      lines.push(`   > ${line}`);
    }
  }
  if (comments.some((c) => c.kind === "edit")) {
    lines.push(
      "",
      "For each text change, replace the old text with the new text in the source. If this HTML is generated, edit its source file and rebuild; do not edit only the output.",
    );
  }
  lines.push(
    "",
    `When you have addressed these comments, mark them resolved: \`bb html-review resolve ${path} ${comments.map((c) => c.n).join(" ")} --note "<what you changed>"\``,
  );
  return lines.join("\n");
}
