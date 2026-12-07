/**
 * Minimum Territory Shape — the structural document gate (not semantic Territory Completeness).
 * One constant names the required sections per node type; the transition gate, the per-section
 * report that `create_node` and orientation return, the check's draft warning, and the table the
 * docs embed all read it, so an agent can learn the shape before the first transition.
 */

import * as fs from "fs";
import * as path from "path";
import type { FoundationRole, MindPlanNode } from "../f-domain-model/types.js";
import { isInactiveNode, isOpenBugState, isPipelineNodeType } from "../f-domain-model/types.js";
import { revisionFor, withRevision } from "../f-revision-model/index.js";
import { REVISIONS_DIR, revisionRelativeFilePath } from "../f-territory-store/revisions.js";
import {
  markdownRelativePath,
  projectRoot,
  readMarkdown,
  splitContext,
  splitNodeRules,
  territorySlotFilename,
} from "../f-territory-store/store.js";
import { bodyBudget } from "../f-source-index/config.js";
import { claimCoversPath } from "../f-source-index/claims.js";

/** Where a slot's text lives: its full file text (null when missing), its name in the node folder, and its repo path. */
export type SlotSource = { text: string | null; file: string; relPath: string };

/**
 * The file a slot reads. `current` is the live file. `next` is the open revision file
 * (`revisions/<change>/<id>.mdx`) when the node's `next` is the view of an open revision (a node
 * from `withRevision` / `graphUnder`, or the loader's single-revision view); with no such view
 * the slot has no file (`text` null). Gate code that reads slot "next" on a revision view so reads that revision.
 */
export function slotSource(node: MindPlanNode, slot: "current" | "next"): SlotSource {
  let text: string | null = null;
  try {
    text = readMarkdown(node, slot);
  } catch {
    text = null;
  }
  const change = slot === "next" ? node.next?.change : undefined;
  if (change && revisionFor(node, change)) {
    return { text, file: `${REVISIONS_DIR}/${change}/${node.id}.mdx`, relPath: revisionRelativeFilePath(node, change) };
  }
  return { text, file: territorySlotFilename(node, slot), relPath: markdownRelativePath(node, slot) };
}

export type ShapedNodeType = "Foundation" | "Interaction" | "Interface" | "Bug";
export type ShapeGate = "ready" | "ship" | "resolved";

export type ShapeSectionSpec = {
  /** prose: real text, not a create_node stub; checklist: at least one Markdown checkbox. */
  kind: "prose" | "checklist";
  /** The canonical heading first, then accepted alternatives. */
  headings: string[];
};

export type TypeShape = {
  sections: ShapeSectionSpec[];
  /** Transitions that run the gate. */
  gates: ShapeGate[];
  /** A Foundation needs a role (frontmatter `role` or a role tag at the start of its description). */
  role?: true;
};

const PIPELINE_GATES: ShapeGate[] = ["ready", "ship"];

/** The required sections per type (SPEC §3.2): the only copy. */
export const TERRITORY_SHAPE: Record<ShapedNodeType, TypeShape> = {
  Foundation: {
    sections: [
      { kind: "prose", headings: ["Purpose"] },
      { kind: "prose", headings: ["Contract"] },
      { kind: "prose", headings: ["Acceptance Criteria"] },
    ],
    gates: PIPELINE_GATES,
    role: true,
  },
  Interaction: {
    sections: [
      { kind: "prose", headings: ["Purpose"] },
      { kind: "prose", headings: ["Actor & Trigger"] },
      { kind: "prose", headings: ["Behavior"] },
      { kind: "prose", headings: ["Acceptance Criteria"] },
    ],
    gates: PIPELINE_GATES,
  },
  Interface: {
    sections: [
      { kind: "prose", headings: ["Purpose"] },
      { kind: "prose", headings: ["Kind"] },
      { kind: "prose", headings: ["Spec"] },
      { kind: "prose", headings: ["Acceptance Criteria"] },
    ],
    gates: PIPELINE_GATES,
  },
  Bug: {
    sections: [
      { kind: "prose", headings: ["Summary"] },
      { kind: "prose", headings: ["Repro Steps"] },
      { kind: "checklist", headings: ["Fix Checklist"] },
    ],
    gates: ["resolved"],
  },
};

const FOUNDATION_ROLE_TAG = /^(Assembler|Infra|Design system|Adapter)\b/i;

/** Known create_node scaffold italic stubs — leaving these unedited fails Minimum Territory Shape. */
const SCAFFOLD_PLACEHOLDER_MARKERS = [
  "Say what the product does here",
  "Why the product needs this substrate",
  "What this Foundation provides to the nodes that depend on it",
  "Checkable statements about what dependents can rely on",
  "The goal this behavior serves for its actor",
  "Who starts this behavior, and what starts it",
  "What the behavior takes in and what it gives back",
  "What happens, in terms a stakeholder could check",
  "Observable outcomes that prove the behavior works",
  "Which actor enters the product here",
  "Page, CLI, MCP, Webhook, Cron, or Script",
  "How this entry point presents and routes",
  "Observable outcomes for an actor using this entry point",
  "Say what the product does in this Capability",
  "Self-contained unit of behavior initiated by an actor",
  "Who initiates this Interaction and how",
  "Inputs consumed and outputs produced",
  "Describe the behavior step by step",
  "Checkable outcomes for this Interaction",
  "How an actor enters or accesses Interactions: Page, Dialog",
  "List Interactions this Interface exposes",
  "Presentation/transport/exposure only",
  "Checkable outcomes for this Interface",
  "Role belongs in frontmatter `description` at create time",
  "One-line description of the defect",
  "_Step one_",
  "What should happen",
  "What happens instead",
  "Name the purpose of this Foundation",
  "Checkable outcomes for this Foundation",
  "Name the purpose of this Interface",
] as const;

function shapeBlocked(message: string): Error {
  return new Error(`Blocked: ${message}`);
}

function isShapedType(type: string): type is ShapedNodeType {
  return type in TERRITORY_SHAPE;
}

function extractSection(body: string, heading: string): string | null {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const headingRe = new RegExp(`^##\\s+${escaped}\\s*$`, "i");
  const start = lines.findIndex((line) => headingRe.test(line.replace(/\r$/, "")));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i].replace(/\r$/, ""))) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

function normalizeSectionText(section: string): string {
  return section
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, "")
    .trim();
}

function sectionLooksLikeScaffold(section: string): boolean {
  const normalized = normalizeSectionText(section);
  if (!normalized) return true;
  for (const marker of SCAFFOLD_PLACEHOLDER_MARKERS) {
    if (normalized.includes(marker)) return true;
  }
  const substantive = normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !/^_.*_$/.test(line));
  return substantive.length === 0;
}

function sectionHasCheckbox(section: string): boolean {
  return /^\s*[-*+]\s+\[[ xX]\]/m.test(section);
}

export type ShapeSectionStatus = {
  /** The heading found in the body, else the canonical one. */
  heading: string;
  kind: "prose" | "checklist";
  /** stub: a prose section that is empty or still holds placeholder text, or a checklist with no checkbox. */
  status: "present" | "missing" | "stub";
};

/** One gap, with its text in a one-problem Blocked and in a list of several. */
type ShapeProblem = { single: string; item: string; writing?: boolean };

function slotBody(node: MindPlanNode, slot: "current" | "next"): string {
  const { text } = slotSource(node, slot);
  if (text === null) return "";
  try {
    return splitContext(text)?.body ?? "";
  } catch {
    return "";
  }
}

/** Most characters a node description may hold (SPEC §3.3). */
export const DESCRIPTION_MAX_CHARS = 300;

/** Inline code spans and link targets of a body, outside fenced code. */
function pathCandidates(body: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const m of line.matchAll(/`([^`\n]+)`/g)) out.push(m[1].trim());
    for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) out.push(m[1].trim());
  }
  return out;
}

/** A candidate that names a file: it exists in the repository as a file, or a claim of the node covers it. */
function namesRepoFile(candidate: string, claims: string[]): boolean {
  const clean = candidate.replace(/^\.\//, "").replace(/[#?].*$/, "");
  if (!clean || /\s/.test(clean) || /^[a-z]+:\/\//i.test(clean) || clean.includes("..")) return false;
  if (!/[/.]/.test(clean)) return false;
  if (claims.some((c) => c === clean || claimCoversPath(c, clean))) return true;
  try {
    return fs.statSync(path.join(projectRoot(), ...clean.split("/"))).isFile();
  } catch {
    return false;
  }
}

/** A text-gate problem; `writing` marks the ones that mean the text describes implementation. */
type TextProblem = { text: string; writing?: boolean };

/**
 * The text gates of SPEC §3.3 beyond the sections: the description, no file paths in the body of a
 * Foundation, Interaction, or Interface, and the size budget (`## Rules` not counted). Each message
 * says why the gate exists, so the fix is a rewrite rather than a trim to the number.
 */
function textProblems(node: MindPlanNode, slot: "current" | "next", body: string): TextProblem[] {
  const problems: TextProblem[] = [];
  const title = slot === "next" && node.next ? node.next.title : node.title;
  const description = (slot === "next" && node.next ? node.next.description : node.description).trim();
  if (!description) problems.push({ text: "has an empty description" });
  else if (description.toLowerCase() === title.trim().toLowerCase()) problems.push({ text: "has a description that repeats the title" });
  else if (description.length > DESCRIPTION_MAX_CHARS) {
    problems.push({
      text:
        `has a description of ${description.length} characters (over ${DESCRIPTION_MAX_CHARS}); the description is the one line ` +
        `agents see in search results and link lists when they choose a node, so say what the node does and move the rest into the body`,
    });
  }
  if (node.type === "Bug") return problems;
  const claims = slotClaims(node, slot);
  const named = [...new Set(pathCandidates(body).filter((c) => namesRepoFile(c, claims)))];
  if (named.length > 0) {
    const shown = named.slice(0, 5).map((p) => `"${p}"`).join(", ");
    problems.push({
      text:
        `names file paths in its body (${shown}${named.length > 5 ? `, +${named.length - 5} more` : ""}); ` +
        `a path changes whenever code moves while the behavior stays, so the node would go stale; files belong in claims, the body describes behavior`,
      writing: true,
    });
  }
  const budget = bodyBudget();
  const size = splitNodeRules(body).body.trim().length;
  if (size > budget) {
    problems.push({
      text:
        `has a body of ${size} characters (over shape.body_budget ${budget}); the budget is a signal, not a target: ` +
        `a body this long almost always describes how the code works, so trimming words until it fits misses the problem`,
      writing: true,
    });
  }
  return problems;
}

function slotClaims(node: MindPlanNode, slot: "current" | "next"): string[] {
  return slot === "next" && node.next ? node.next.implements ?? [] : node.implements ?? [];
}

/**
 * What a writing problem means and how to fix it: why a node describes behavior, a before and after,
 * where cut detail goes (a claimed file, or a test), and the whole-section rewrite call.
 */
function writingAdvice(node: MindPlanNode, slot: "current" | "next"): string {
  const claims = slotClaims(node, slot);
  const file = claims.find((c) => !c.endsWith("/") && !/[*?[{]/.test(c));
  const where = file
    ? `a file the node claims (such as "${file}")`
    : claims.length > 0
      ? `a file under the node's claims (such as "${claims[0]}")`
      : "a file the node claims";
  const change = slot === "next" && node.next?.change ? `, change: "${node.next.change}"` : "";
  return (
    `${WRITING_ADVICE_LEAD} every later agent reads before it changes this code. It says what the node does, ` +
    `seen from outside; how it does it lives in the code, which already says it and changes with every refactor. ` +
    `Rewrite, don't trim: replace a whole section with patch_node_territory({ node_id: "${node.id}"${change}, section, text }). ` +
    `Implementation: "SplitDialog calls createPaymentIntent() once per share." Behavior: "Each payer gets their own payment request." ` +
    `Detail you cut is not lost: keep it as a code comment in ${where} or in a test. ` +
    `For text shown to people, say what the message tells them; the exact words live in the code, ${WRITING_ADVICE_END}`
  );
}

const WRITING_ADVICE_LEAD = "Why: a node is the contract";
const WRITING_ADVICE_END = "and tests check them.";

/**
 * Blocked texts of several nodes in one reply, with the rewrite advice kept in full on the first
 * that carries it and replaced by a pointer to that node on the rest, so a walk or batch with many
 * long bodies does not repeat the same paragraph per node. Text around the advice is kept.
 */
export function shareWritingAdvice(items: { node_id: string; text: string }[]): string[] {
  let first: string | null = null;
  return items.map(({ node_id, text }) => {
    const start = text.indexOf(WRITING_ADVICE_LEAD);
    const end = start < 0 ? -1 : text.indexOf(WRITING_ADVICE_END, start);
    if (end < 0) return text;
    if (first === null) {
      first = node_id;
      return text;
    }
    return `${text.slice(0, start)}Rewrite it as the advice on "${first}" says.${text.slice(end + WRITING_ADVICE_END.length)}`;
  });
}

function slotRole(node: MindPlanNode, slot: "current" | "next"): { role?: FoundationRole; description?: string } {
  if (slot === "next" && node.next) {
    return { role: node.next.role ?? node.role, description: node.next.description };
  }
  return { role: node.role, description: node.description };
}

function sectionStatuses(shape: TypeShape, body: string): ShapeSectionStatus[] {
  return shape.sections.map((spec) => {
    for (const heading of spec.headings) {
      const section = extractSection(body, heading);
      if (section === null) continue;
      const stub =
        spec.kind === "checklist" ? !sectionHasCheckbox(section) : sectionLooksLikeScaffold(section);
      return { heading: `## ${heading}`, kind: spec.kind, status: stub ? "stub" : "present" };
    }
    return { heading: `## ${spec.headings[0]}`, kind: spec.kind, status: "missing" };
  });
}

function roleMissing(node: MindPlanNode, slot: "current" | "next"): boolean {
  const { role, description } = slotRole(node, slot);
  return !role && !FOUNDATION_ROLE_TAG.test(description ?? "");
}

/** Every Minimum Territory Shape gap of a slot, in gate order: Impact, role, then sections. */
function shapeProblems(node: MindPlanNode, slot: "current" | "next"): ShapeProblem[] {
  if (!isShapedType(node.type)) return [];
  const shape = TERRITORY_SHAPE[node.type];
  const file = slotSource(node, slot).file;
  const body = slotBody(node, slot);
  const where = `"${node.id}"/${file}`;
  const problems: ShapeProblem[] = [];

  for (const p of textProblems(node, slot, body)) {
    problems.push({ single: `${where} ${p.text}.`, item: p.text, writing: p.writing });
  }

  if (shape.role && roleMissing(node, slot)) {
    problems.push({
      single:
        `Foundation "${node.id}" must have frontmatter role ` +
        `(assembler|infra|design-system|adapter) or a description starting with a role tag ` +
        `(Assembler / Infra / Design system / Adapter), e.g. "Infra — …".`,
      item: `no role (frontmatter role, or a description starting with a role tag)`,
    });
  }

  const statuses = sectionStatuses(shape, body);
  shape.sections.forEach((spec, i) => {
    const s = statuses[i];
    if (s.status === "missing") {
      const alternatives =
        spec.headings.length > 1 ? ` (or ## ${spec.headings.slice(1).join(" / ## ")})` : "";
      problems.push({
        single:
          `${where} is missing required section "${s.heading}"${alternatives}. ` +
          `Write it before ready and ship.`,
        item: `missing required section "${s.heading}"${alternatives}`,
      });
    } else if (s.status === "stub" && spec.kind === "checklist") {
      problems.push({
        single: `${where} section "${s.heading}" must include at least one Markdown checkbox (- [ ] / - [x]).`,
        item: `section "${s.heading}" has no Markdown checkbox (- [ ] / - [x])`,
      });
    } else if (s.status === "stub") {
      problems.push({
        single:
          `${where} section "${s.heading}" is empty or still contains create_node scaffold placeholder text. ` +
          `Write it before ready and ship.`,
        item: `section "${s.heading}" is empty or still holds create_node placeholder text`,
      });
    }
  });
  return problems;
}

/**
 * The gate: Blocked once with every gap of the slot. One gap keeps its single-section wording;
 * several are listed in one message so the agent fixes them in one pass.
 */
export function assertMinimumTerritoryShape(
  node: MindPlanNode,
  slot: "current" | "next" = "current"
): void {
  const problems = shapeProblems(node, slot);
  if (problems.length === 0) return;
  const advice = problems.some((p) => p.writing) ? ` ${writingAdvice(node, slot)}` : "";
  const before = node.type === "Bug" ? "before resolved" : "before ready and ship";
  if (problems.length === 1) {
    throw shapeBlocked(`Minimum Territory Shape. ${problems[0].single}${advice}`);
  }
  const file = slotSource(node, slot).file;
  const list = problems.map((p, i) => `(${i + 1}) ${p.item}`).join("; ");
  throw shapeBlocked(
    `Minimum Territory Shape. "${node.id}"/${file} has ${problems.length} problems: ${list}. Fix each ${before}.${advice}`
  );
}

export type ShapeReport = {
  slot: "current" | "next";
  gates: ShapeGate[];
  sections: ShapeSectionStatus[];
  /** Present only when a Foundation has no role. */
  role?: "missing";
};

/** The slot whose shape the next transition checks: the open next while one exists. */
function activeShapeSlot(node: MindPlanNode): "current" | "next" | null {
  if (!isShapedType(node.type) || isInactiveNode(node)) return null;
  if (node.type === "Bug") return isOpenBugState(node.state) ? "current" : null;
  if (node.next) return "next";
  return node.shipped_at ? null : "current";
}

/** The node as one change's revision sees it (`withRevision`), or as is with no change given. */
function viewFor(node: MindPlanNode, change?: string): MindPlanNode {
  return change !== undefined && revisionFor(node, change) ? withRevision(node, change) : node;
}

/**
 * Required sections of the slot a node's next transition checks, each present, missing, or stub.
 * Null for a Capability, a retired node, a closed Bug, and a shipped node with no open revision.
 * With `change`, the slot is the node's open revision of that change.
 */
export function shapeReport(input: MindPlanNode, change?: string): ShapeReport | null {
  const node = viewFor(input, change);
  const slot = activeShapeSlot(node);
  if (!slot || !isShapedType(node.type)) return null;
  const shape = TERRITORY_SHAPE[node.type];
  const report: ShapeReport = {
    slot,
    gates: shape.gates,
    sections: sectionStatuses(shape, slotBody(node, slot)),
  };
  if (shape.role && roleMissing(node, slot)) report.role = "missing";
  return report;
}


/** Start and end markers around the generated table in the define-entities skill and SPEC. */
export const SHAPE_TABLE_START = "<!-- shape-table:start -->";
export const SHAPE_TABLE_END = "<!-- shape-table:end -->";

/** The per-type table the docs embed, generated from `TERRITORY_SHAPE`. */
export function shapeTableMarkdown(): string {
  const rows = (Object.keys(TERRITORY_SHAPE) as ShapedNodeType[]).map((type) => {
    const shape = TERRITORY_SHAPE[type];
    const sections = shape.sections.map((spec) => {
      const [first, ...rest] = spec.headings.map((h) => `\`## ${h}\``);
      const alt = rest.length ? ` (or ${rest.join(" / ")})` : "";
      return `${first}${alt}${spec.kind === "checklist" ? " with a checkbox" : ""}`;
    });
    if (shape.role) sections.push("and a `role` (frontmatter, or a role tag starting the description)");
    const gates = shape.gates.map((g) => `\`${g}\``).join(", ");
    return `| ${type} | ${sections.join(", ")} | ${gates} |`;
  });
  return [
    "| Type | Required sections | Checked when moving to |",
    "|---|---|---|",
    ...rows,
    "",
    "A required section must not be empty or hold only `create_node` placeholder text. Capabilities have no required sections.",
  ].join("\n");
}
