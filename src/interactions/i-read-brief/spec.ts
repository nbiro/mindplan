/**
 * SPEC sections by stable topic id, read from the running package's own SPEC.md so an agent never
 * reads a stale copy from an npx cache. Topics name headings by their text without section numbers,
 * so renumbering SPEC does not change what a topic returns.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { blocked } from "../../foundations/f-compiler-rules/rules.js";
import { packageVersion } from "../../foundations/f-territory-store/version.js";
import { getSkill } from "./skills.js";

/** Stable topic ids: each names the SPEC headings it returns, in order. */
export const SPEC_TOPICS: Record<string, { title: string; headings: string[] }> = {
  concepts: { title: "The concepts in one example, and how work moves", headings: ["The concepts in one example", "How work moves"] },
  glossary: { title: "Every term the specification uses", headings: ["Glossary"] },
  territory: { title: "Directory layout, the project brief, and the version stamp", headings: ["Directory layout", "Project brief and dialect delivery", "Version stamp and migration"] },
  ownership: { title: "File ownership and the config", headings: ["File ownership", "Config (`mindplan/config.json`)"] },
  imports: { title: "The ownership split and the import rules", headings: ["Ownership split and import rules"] },
  "existing-code": { title: "Unmapped files and known violations: a repository that had code before its graph", headings: ["Unmapped files and known violations"] },
  taxonomy: { title: "Node types, Foundation roles, ids, and edges", headings: ["Types", "Foundation roles", "Identifiers and names", "Edges"] },
  "node-text": { title: "What a node says: behavior, required sections, and the text gates", headings: ["Behavior, not implementation", "Required sections", "Gates on the text"] },
  checklist: { title: "The checklist and the Completion Check", headings: ["Checklist"] },
  rules: { title: "Project rules and node rules", headings: ["Project brief and dialect delivery", "Rules"] },
  tests: { title: "Linked tests", headings: ["Tests"] },
  log: { title: "The change log", headings: ["Change log", "Log file (`log/<change>.md`)"] },
  decisions: { title: "Decision records and the decision gate", headings: ["Decisions", "Decision gate", "Decision file (`decisions/<decision-id>.md`)"] },
  lifecycle: { title: "Build and Bug pipelines, shipping, and computed states", headings: ["Build pipeline (Foundation, Interaction, Interface)", "Bug lifecycle", "Shipping does not wait on dependencies", "Computed states"] },
  revisions: { title: "Revisions, the Reopen refusal, and stale revisions", headings: ["Revisions", "Revision file (`revisions/<change>/<id>.mdx`)"] },
  refactoring: { title: "Refactoring a node that keeps changing", headings: ["Refactoring a node that keeps changing (guidance)"] },
  changes: { title: "Change ids", headings: ["Changes"] },
  "compiler-rules": { title: "The error contract and the transition rules", headings: ["Error contract", "Rules", "Enforcement order"] },
  check: { title: "The check: what it sees, its failures, base, and output", headings: ["What the check sees", "Failures", "Base, output, warnings", "Check before handoff"] },
  gates: { title: "The version, project rules, and orientation gates", headings: ["Gates"] },
  tools: { title: "Tool conventions", headings: ["Conventions"] },
  cli: { title: "The CLI", headings: ["CLI"] },
  hooks: { title: "Hooks and the Claude Code plugin", headings: ["Hooks and Plugin"] },
  errors: { title: "Every Blocked kind and what clears it", headings: ["Appendix A — `Blocked:` kinds"] },
};

/** A file shipped with the package (templates/, SPEC.md), found by walking up from this module. */
export function findPackageFile(...segments: string[]): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, ...segments);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

type Heading = { line: number; level: number; title: string };

/** Markdown headings outside code fences, with their section numbers stripped. */
function headings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  let fenced = false;
  lines.forEach((line, i) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return;
    const m = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (!m) return;
    out.push({ line: i, level: m[1].length, title: m[2].replace(/^\d+(\.\d+)*\.?\s+/, "") });
  });
  return out;
}

/** The heading's text up to the next heading of the same or a higher level. */
function sectionText(lines: string[], all: Heading[], h: Heading): string {
  const end = all.find((o) => o.line > h.line && o.level <= h.level)?.line ?? lines.length;
  return lines.slice(h.line, end).join("\n").trim();
}

function loadSpec(): string[] {
  const file = findPackageFile("SPEC.md");
  if (!file) {
    throw blocked("get_spec could not find SPEC.md. Reinstall mindplan-mcp so the specification ships with the package.");
  }
  return fs.readFileSync(file, "utf-8").replace(/\r\n?/g, "\n").split("\n");
}

/** Topic ids with their titles, and the tools whose SPEC entry a tool name returns. */
function topicList(all: Heading[]): Record<string, unknown> {
  const tools = all
    .map((h) => /^`([a-z_]+)`$/.exec(h.title)?.[1])
    .filter((t): t is string => Boolean(t));
  return {
    topics: Object.entries(SPEC_TOPICS).map(([id, t]) => ({ id, title: t.title })),
    tools,
  };
}

/**
 * One part of the running package's SPEC.md: `{ topic, version, text }`. `topic` is a stable id
 * from `SPEC_TOPICS`, a tool name (its `#### \`<tool>\`` entry), or `skill:<name>` (a bundled skill,
 * `file` one of its supporting files). Without one it lists the ids and the skills.
 */
export function getSpec(args: { topic?: string; file?: string } = {}): Record<string, unknown> {
  const lines = loadSpec();
  const all = headings(lines);
  const version = packageVersion();
  const topic = args.topic?.trim();
  if (!topic) {
    if (args.file !== undefined) throw blocked('get_spec: file needs topic "skill:<name>".');
    return { version, ...topicList(all), skills: (getSkill().skills as unknown[]) ?? [] };
  }
  if (topic.startsWith("skill:")) {
    return { topic, version, ...getSkill({ name: topic.slice("skill:".length), file: args.file }) };
  }
  if (args.file !== undefined) throw blocked('get_spec: file applies only to topic "skill:<name>".');

  const known = SPEC_TOPICS[topic];
  const wanted = known ? known.headings : [`\`${topic}\``];
  const found = wanted.map((title) => all.find((h) => h.title === title));
  if (!known && !found[0]) {
    throw blocked(
      `get_spec: unknown topic "${topic}". Valid topics: ${Object.keys(SPEC_TOPICS).join(", ")}; ` +
        `a tool name such as run_check, or skill:<name>. Call get_spec() to list them.`
    );
  }
  const missing = wanted.filter((_, i) => !found[i]);
  if (missing.length > 0) {
    throw blocked(
      `get_spec: SPEC.md ${version} has no heading ${missing.map((m) => `"${m}"`).join(", ")} for topic "${topic}". ` +
        `Reinstall mindplan-mcp; if it persists, report it.`
    );
  }
  return {
    topic,
    version,
    text: found.map((h) => sectionText(lines, all, h!)).join("\n\n"),
  };
}
