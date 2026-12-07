/**
 * Carrying a stale revision onto new live (SPEC §4.5 Live change): per level-2 section and per
 * scalar, a part the revision never touched takes new live's text and a part both changed keeps
 * the revision's. Nothing is a conflict: the revision goes back to `draft` with `live_changed`,
 * the parts of live that moved, and the agent re-reads them. Pure: no state, no file I/O.
 */

import { createHash } from "crypto";
import {
  REVISION_EDGE_TYPES,
  type EdgeDelta,
  type FoundationRole,
  type Revision,
  type RevisionBase,
  type RevisionEdgeType,
} from "../f-domain-model/types.js";
import { PREAMBLE_SECTION, detectEol, joinSections, normalizedText, splitSections } from "./sections.js";

/** Sections the store owns (rules, decisions): never hashed, never carried. */
const OWNED_HEADINGS = new Set(["## Rules", "## Decisions"]);

/** The scalars a revision carries. */
export type RevisionScalars = { title: string; description: string; role?: FoundationRole };

/** One live side: its scalars, body, outgoing edge lists, claims, and linked tests. */
export interface RebaseLive {
  scalars: RevisionScalars;
  body: string;
  edges?: Partial<Record<RevisionEdgeType, string[]>>;
  implements?: string[];
  tests?: string[];
}

export interface RebaseInput {
  /** Live as it is now. */
  liveNew: RebaseLive;
  revision: Revision;
  /** The revision file's body (frontmatter excluded). */
  revisionBody: string;
}

/** First 8 hex characters of sha1 over the normalized text. */
function hash(text: string): string {
  return createHash("sha1").update(normalizedText(text)).digest("hex").slice(0, 8);
}

/** Hash of each level-2 section (and `_preamble`); `## Rules` and `## Decisions` excluded. */
export function sectionHashes(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of splitSections(body)) {
    if (!OWNED_HEADINGS.has(s.heading)) out[s.heading] = hash(s.text);
  }
  return out;
}

/** Hashes of the title, description, and role (a missing role hashes as empty text). */
export function scalarHashes(scalars: RevisionScalars): Record<string, string> {
  return { title: hash(scalars.title), description: hash(scalars.description), role: hash(scalars.role ?? "") };
}

/** One hash over every outgoing edge list a revision may change. */
export function edgesHash(edges: Partial<Record<RevisionEdgeType, string[]>> | undefined): string {
  const parts = REVISION_EDGE_TYPES.map((t) => `${t}:${[...(edges?.[t] ?? [])].sort().join(",")}`);
  return hash(parts.join("\n"));
}

/** One hash over a claim list. */
export function implementsHash(list: string[] | undefined): string {
  return hash([...(list ?? [])].sort().join("\n"));
}

/** The full `base` a revision records for `live` (SPEC §6.2). */
export function baseOf(live: RebaseLive): RevisionBase {
  return {
    scalars: scalarHashes(live.scalars),
    sections: sectionHashes(live.body),
    edges: edgesHash(live.edges),
    implements: implementsHash(live.implements),
  };
}

/**
 * The parts of `live` that no longer equal `base`: `title`, `description`, `role`,
 * `section:<heading>`, `edges`, `implements`. Empty when live has not moved. A base recorded before
 * migration level 5 has no `edges` / `implements` hash: those parts are not compared.
 */
export function liveChangedParts(base: RevisionBase, live: RebaseLive): string[] {
  if (Object.keys(base.scalars).length === 0) return [];
  const out: string[] = [];
  const scalars = scalarHashes(live.scalars);
  for (const field of ["title", "description", "role"]) {
    if (base.scalars[field] !== undefined && scalars[field] !== base.scalars[field]) out.push(field);
  }
  const sections = sectionHashes(live.body);
  const keys = [...new Set([...Object.keys(base.sections), ...Object.keys(sections)])];
  for (const key of keys) if (sections[key] !== base.sections[key]) out.push(`section:${key}`);
  if (base.edges !== undefined && edgesHash(live.edges) !== base.edges) out.push("edges");
  if (base.implements !== undefined && implementsHash(live.implements) !== base.implements) out.push("implements");
  return out;
}

/** A delta trimmed to what still changes live: adds already live and removes no longer live drop. */
function trimDelta(delta: EdgeDelta, live: string[] | undefined): EdgeDelta {
  const have = new Set(live ?? []);
  return { add: delta.add.filter((v) => !have.has(v)), remove: delta.remove.filter((v) => have.has(v)) };
}

/** Untouched by the revision (its hash equals base) → live's; otherwise the revision's. */
function carry<T>(base: string | undefined, mine: T | undefined, mineHash: string | undefined, live: T | undefined): T | undefined {
  return mineHash === base ? live : mine;
}

/**
 * Carries a revision onto new live. Returns the carried revision (state `draft`, `live_changed`
 * merged with the parts that moved, `base` moved to new live) and body, or `null` when live has not
 * moved since the revision's base. The inputs are never mutated.
 */
export function rebase(input: RebaseInput): { revision: Revision; body: string; moved: string[] } | null {
  const { liveNew, revision, revisionBody } = input;
  const moved = liveChangedParts(revision.base, liveNew);
  if (moved.length === 0) return null;
  const baseSections = revision.base.sections;
  const baseScalars = revision.base.scalars;

  // Body, per section: the revision's section order; sections live added are inserted before the
  // revision's owned sections; a section live deleted that the revision did not touch is dropped.
  const eol = detectEol(revisionBody);
  const mineSections = splitSections(revisionBody);
  const liveSections = splitSections(liveNew.body).filter((s) => !OWNED_HEADINGS.has(s.heading));
  const liveText = new Map(liveSections.map((s) => [s.heading, s.text]));
  const mineHeadings = new Set(mineSections.map((s) => s.heading));
  const decide = (heading: string, mine: string | undefined): string | undefined =>
    carry(baseSections[heading], mine, mine === undefined ? undefined : hash(mine), liveText.get(heading));
  const kept: { owned: boolean; text: string }[] = [];
  for (const s of mineSections) {
    if (OWNED_HEADINGS.has(s.heading)) {
      kept.push({ owned: true, text: s.text });
      continue;
    }
    const text = decide(s.heading, s.text);
    if (text !== undefined) kept.push({ owned: false, text });
  }
  const added: { owned: boolean; text: string }[] = [];
  let preamble: { owned: boolean; text: string } | undefined;
  for (const s of liveSections) {
    if (mineHeadings.has(s.heading)) continue;
    const text = decide(s.heading, undefined);
    if (text === undefined) continue;
    if (s.heading === PREAMBLE_SECTION) preamble = { owned: false, text };
    else added.push({ owned: false, text });
  }
  const at = kept.findIndex((k) => k.owned);
  kept.splice(at === -1 ? kept.length : at, 0, ...added);
  if (preamble) kept.unshift(preamble);
  const body = joinSections(kept.map((k) => k.text), eol);

  // Scalars.
  const title = carry(baseScalars.title, revision.title, hash(revision.title), liveNew.scalars.title) ?? "";
  const description =
    carry(baseScalars.description, revision.description, hash(revision.description), liveNew.scalars.description) ?? "";
  let role: FoundationRole | undefined;
  let roleRemoved = false;
  if (revision.role !== undefined) {
    role = carry(baseScalars.role, revision.role, hash(revision.role), liveNew.scalars.role);
  } else if (revision.role_removed && baseScalars.role !== hash("")) {
    roleRemoved = true;
  }

  // Deltas.
  const edges: Revision["edges"] = {};
  for (const type of REVISION_EDGE_TYPES) {
    const d = revision.edges[type];
    if (!d) continue;
    const t = trimDelta(d, liveNew.edges?.[type]);
    if (t.add.length || t.remove.length) edges[type] = t;
  }

  const out: Revision = {
    ...revision,
    state: "draft",
    title,
    description,
    edges,
    implements: trimDelta(revision.implements, liveNew.implements),
    tests: trimDelta(revision.tests, liveNew.tests),
    base: baseOf(liveNew),
    live_changed: [...new Set([...revision.live_changed, ...moved])],
  };
  if (role === undefined) delete out.role;
  else out.role = role;
  if (roleRemoved) out.role_removed = true;
  else delete out.role_removed;
  return { revision: out, body, moved };
}
