/**
 * Known violations (SPEC §1.8): the list of imports that break the import rules and are tolerated
 * until the code follows the model (`mindplan/violations.txt`). A listed import counts only while
 * the base commit's copy of the importing file already has it, so code can never add one. This
 * module reads and writes the list and says what the base commit accepts; its callers judge which
 * imports break a rule. Owned by Foundation f-baselines.
 */

import * as fs from "fs";
import * as path from "path";
import { resolveImportsOfText } from "../f-source-index/imports.js";
import { readFileRetry, writeFileRetry } from "../f-source-index/io.js";
import { resolveProjectRoot } from "../f-source-index/root-scope.js";
import type { BaseCommit } from "./base.js";
import { listLines } from "./unmapped.js";

/** Project-relative path of the known-violations list. */
export const VIOLATIONS_REL = "mindplan/violations.txt";

/** One import: the importing file and the imported file, both project-relative. */
export type ImportPair = { file: string; imports: string };

const SEPARATOR = " -> ";
const key = (file: string, imports: string): string => `${file}${SEPARATOR}${imports}`;

function listPath(root: string): string {
  return path.join(root, ...VIOLATIONS_REL.split("/"));
}

function parsePairs(text: string): ImportPair[] {
  const out = new Map<string, ImportPair>();
  for (const line of listLines(text)) {
    const at = line.indexOf(SEPARATOR);
    if (at <= 0) continue; // not an entry: the next write drops it
    const pair = { file: line.slice(0, at).trim(), imports: line.slice(at + SEPARATOR.length).trim() };
    if (pair.file && pair.imports) out.set(key(pair.file, pair.imports), pair);
  }
  return [...out.values()];
}

/** The listed imports, or null when the project has no list. */
export function readViolations(root?: string): ImportPair[] | null {
  const file = listPath(resolveProjectRoot(root));
  if (!fs.existsSync(file)) return null;
  return parsePairs(readFileRetry(file));
}

/**
 * Writes the list (sorted, one import per line), leaving out entries whose files left the disk.
 * A project with nothing to list and no list gets none. Returns the list's path when it wrote.
 */
export function writeViolations(pairs: ImportPair[], root?: string): string | null {
  const cwd = resolveProjectRoot(root);
  const file = listPath(cwd);
  const onDisk = (rel: string) => fs.existsSync(path.join(cwd, ...rel.split("/")));
  const lines = [...new Set(pairs.filter((p) => onDisk(p.file) && onDisk(p.imports)).map((p) => key(p.file, p.imports)))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const exists = fs.existsSync(file);
  if (!exists && lines.length === 0) return null;
  const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  // A checkout may hold the file with CRLF line ends: the same entries are the same content.
  if (exists && readFileRetry(file).replace(/\r\n/g, "\n") === text) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileRetry(file, text);
  return VIOLATIONS_REL;
}

/**
 * Why the base commit does not accept an import as a known violation: the branch added it; or,
 * with no branch to compare with, the last commit did not list it and both its files already had
 * a shipped owner there.
 */
export type ViolationRefusal = "added" | "unlisted";

export type KnownViolations = {
  /** True when the project has a list. */
  exists: boolean;
  /** The branch the base commit belongs to, for messages; empty when there is no base commit. */
  readonly baseLabel: string;
  /** False when there is no base commit to measure against: every listed import then counts. */
  readonly measured: boolean;
  pairs: ImportPair[];
  listed(file: string, imports: string): boolean;
  /** Listed, and the base commit accepts it: the import is not reported. */
  tolerates(file: string, imports: string): boolean;
  /** Why the base commit would not accept this import, or null when it would (listed or not). */
  refusal(file: string, imports: string): ViolationRefusal | null;
  /** Reads the base commit's copies of `files` in one git call, before many `refusal` calls. */
  prime(files: string[]): void;
};

/**
 * The list as the import rule reads it. The base commit accepts an import when its copy of the
 * importing file has an import that resolves to the imported file, and that file exists there.
 * When the base commit is the current commit itself (no branch to compare with), what it holds
 * says nothing about what is new, so it accepts only an import it already listed, or one of whose
 * two files had no shipped owner there: a file that is being mapped now. With no base commit
 * (outside git) every import is accepted. Nothing asks git until an import is asked about.
 */
export function knownViolations(base: BaseCommit, root?: string): KnownViolations {
  const cwd = resolveProjectRoot(root);
  const stored = readViolations(cwd);
  const pairs = stored ?? [];
  const listedKeys = new Set(pairs.map((p) => key(p.file, p.imports)));
  /** Importing file → the files its base copy imports (resolved against the files on disk now). */
  const baseImports = new Map<string, Set<string>>();
  let primedListed = false;
  const prime = (files: string[]): void => {
    if (base.ref === null) return;
    const missing = [...new Set(files)].filter((f) => !baseImports.has(f));
    if (missing.length === 0) return;
    const texts = base.texts(missing);
    for (const file of missing) {
      const text = texts.get(file) ?? null;
      baseImports.set(file, new Set(text === null ? [] : resolveImportsOfText(file, text, cwd)));
    }
  };
  /** The known violations the current commit lists, read once. */
  let listedAtCommit: Set<string> | null = null;
  const listedThere = (): Set<string> => {
    if (!listedAtCommit) {
      const text = base.texts([VIOLATIONS_REL]).get(VIOLATIONS_REL) ?? "";
      listedAtCommit = new Set(parsePairs(text).map((p) => key(p.file, p.imports)));
    }
    return listedAtCommit;
  };
  const refusal = (file: string, imports: string): ViolationRefusal | null => {
    if (base.ref === null) return null;
    if (!base.has(imports)) return "added";
    prime([file]);
    if (!baseImports.get(file)!.has(imports)) return "added";
    if (base.merged || listedThere().has(key(file, imports))) return null;
    // Two files that both had a shipped owner at that commit were judged there: the import is new.
    return base.owned(file) && base.owned(imports) ? "unlisted" : null;
  };
  return {
    exists: stored !== null,
    get baseLabel() {
      return base.label;
    },
    get measured() {
      return base.ref !== null;
    },
    pairs,
    listed: (file, imports) => listedKeys.has(key(file, imports)),
    tolerates(file, imports) {
      if (!listedKeys.has(key(file, imports))) return false;
      // The first listed import asked about reads every listed importing file's base copy at once.
      if (!primedListed) {
        primedListed = true;
        prime(pairs.map((p) => p.file));
      }
      return refusal(file, imports) === null;
    },
    refusal,
    prime,
  };
}
