/**
 * Change log (SPEC §3.7, §6.4): one small file per change that touched a shipped node,
 * `<node folder>/log/<change>.md`, so two branches adding entries never collide. At most `LOG_KEEP`
 * entries are kept per node. Written only by a revision's ship and by a confirmation; read by the
 * Reopen refusal, the changed-files rule, and node replies.
 */

import * as fs from "fs";
import * as path from "path";
import { CHANGE_ID_PATTERN, LOG_KEEP, LOG_KINDS, type LogEntry, type LogKind, type MindPlanNode } from "../f-domain-model/types.js";
import { RM_MAX_RETRIES, notePlanWrite, readFileRetry, writeFileRetry } from "../f-source-index/io.js";
import { repoRelative } from "../f-source-index/root-scope.js";
import { entityDir, entityRelativePath } from "./store.js";

export const LOG_DIR = "log";

/** Absolute path of a node's log folder. */
export function logDir(node: Pick<MindPlanNode, "id" | "type">): string {
  return path.join(entityDir(node), LOG_DIR);
}

/** Repo-relative POSIX path of one log file. */
export function logRelativePath(node: Pick<MindPlanNode, "id" | "type">, change: string): string {
  return path.posix.join(entityRelativePath(node), LOG_DIR, `${change}.md`);
}

/** Repo-relative POSIX prefix of a node's log folder (with a trailing slash). */
export function logFolderPrefix(node: Pick<MindPlanNode, "id" | "type">): string {
  return `${path.posix.join(entityRelativePath(node), LOG_DIR)}/`;
}

/** One entry's file text. */
export function formatLogEntry(entry: LogEntry): string {
  return `- Kind: ${entry.kind}\n- Why: ${entry.why.replace(/\s*\r?\n\s*/g, " ").trim()}\n- Date: ${entry.date}\n`;
}

/** One log file's entry, or null when it does not parse. */
export function parseLogEntry(change: string, text: string): LogEntry | null {
  const field = (name: string) => new RegExp(`^- ${name}:\\s*(.*)$`, "m").exec(text)?.[1]?.trim();
  const kind = field("Kind");
  const why = field("Why");
  const date = field("Date");
  if (!kind || !(LOG_KINDS as readonly string[]).includes(kind) || why === undefined || !date) return null;
  return { change, kind: kind as LogKind, why, date };
}

/** A node's log, newest first (by date, then change id). Unreadable files are skipped. */
export function readLog(node: Pick<MindPlanNode, "id" | "type">): LogEntry[] {
  const dir = logDir(node);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
  } catch {
    return [];
  }
  const out: LogEntry[] = [];
  for (const name of names) {
    const change = name.slice(0, -3);
    try {
      const entry = parseLogEntry(change, readFileRetry(path.join(dir, name)));
      if (entry) out.push(entry);
    } catch {
      // A file that cannot be read is not part of the log.
    }
  }
  return out.sort((a, b) => (a.date === b.date ? b.change.localeCompare(a.change) : a.date < b.date ? 1 : -1));
}

/** A full timestamp: entries written the same day still sort newest first and always differ. */
function now(): string {
  return new Date().toISOString();
}

/**
 * Writes the log entry of `change` on `node` (replacing an earlier one of that change, except that
 * `revised` and `linked` are never replaced by `touched`, and `linked` keeps the note of a `touched`
 * it replaces), then trims the log to `LOG_KEEP` entries, oldest first.
 * Returns the repo paths written or deleted.
 */
export function writeLogEntry(
  node: Pick<MindPlanNode, "id" | "type">,
  entry: { change: string; kind: LogKind; why: string; date?: string }
): string[] {
  if (!CHANGE_ID_PATTERN.test(entry.change)) {
    throw new Error(`Blocked: change id "${entry.change}" must be a slug (lowercase letters, digits, "-" or "_").`);
  }
  const why = entry.why.replace(/\s+/g, " ").trim();
  if (!why) throw new Error("Blocked: a log entry needs a reason (note or why).");
  const existing = readLog(node).find((e) => e.change === entry.change);
  if ((existing?.kind === "revised" || existing?.kind === "linked") && entry.kind === "touched") return [];
  // A linked entry keeps the note of the confirmation it replaces.
  const reason = existing?.kind === "touched" && entry.kind === "linked" ? `${why}; confirmed: ${existing.why}` : why;
  const dir = logDir(node);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${entry.change}.md`);
  writeFileRetry(file, formatLogEntry({ change: entry.change, kind: entry.kind, why: reason, date: entry.date ?? now() }));
  const changed = [repoRelative(file)];
  const all = readLog(node);
  // The entry just written is always kept; the oldest others go.
  for (const old of all.filter((e) => e.change !== entry.change).slice(LOG_KEEP - 1)) {
    const abs = path.join(dir, `${old.change}.md`);
    notePlanWrite(abs);
    fs.rmSync(abs, { force: true, maxRetries: RM_MAX_RETRIES });
    changed.push(repoRelative(abs));
  }
  return changed;
}
