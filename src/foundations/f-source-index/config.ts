/**
 * Project-level MindPlan config (`mindplan/config.json`, SPEC §1.5): the source universe
 * (`sources` / `exclude`), the branches work is developed against (`base`), when the decision gate
 * asks for a decision (`decisions`), the node body size budget (`shape`), and when the check runs
 * rules' command checks (`rule_checks`). Any other top-level key is ignored; an unknown key inside
 * a settings block is Blocked so a typo cannot silently fall back to a default.
 */

import * as fs from "fs";
import * as path from "path";
import { resolveProjectRoot } from "./root-scope.js";

export const CONFIG_FILENAME = "config.json";
const MINDPLAN_DIR = "mindplan";

/** When a revision is decision-worthy: more dependents than `blast_radius`, or a new `schema_files` match. */
export type DecisionGateSettings = {
  blast_radius: number;
  schema_files: string[];
};

/** The most characters a node body may hold at ready and ship (SPEC §3.3). */
export type ShapeSettings = {
  body_budget: number;
};

/** When the check runs rules' `command` checks: `off` never, `local` unless `CI` is set, `always`. */
export type RuleChecksSettings = {
  commands: RuleCheckCommands;
};

export const RULE_CHECK_COMMANDS = ["off", "local", "always"] as const;
export type RuleCheckCommands = (typeof RULE_CHECK_COMMANDS)[number];

export type MindPlanProjectConfig = {
  sources: string[];
  exclude: string[];
  /** The branches work is developed against; the check compares with the closest (SPEC §8.3). */
  base?: string[];
  decisions?: Partial<DecisionGateSettings>;
  shape?: Partial<ShapeSettings>;
  rule_checks?: Partial<RuleChecksSettings>;
};

/** Database migrations and schema dumps only; projects widen the list in config. */
export const DEFAULT_DECISION_SETTINGS: DecisionGateSettings = {
  blast_radius: 5,
  schema_files: ["**/migrations/**", "**/migration/**", "**/*.prisma", "**/schema.sql", "**/structure.sql", "**/db/schema.rb"],
};

export const DEFAULT_SHAPE_SETTINGS: ShapeSettings = { body_budget: 6000 };

export const DEFAULT_RULE_CHECKS_SETTINGS: RuleChecksSettings = { commands: "off" };

/** The decision-gate settings in effect: stored values over the defaults. */
export function decisionGateSettings(config: MindPlanProjectConfig): DecisionGateSettings {
  return {
    blast_radius: config.decisions?.blast_radius ?? DEFAULT_DECISION_SETTINGS.blast_radius,
    schema_files: [...(config.decisions?.schema_files ?? DEFAULT_DECISION_SETTINGS.schema_files)],
  };
}

/** The rule-check settings in effect: stored values over the defaults. */
export function ruleChecksSettings(config: MindPlanProjectConfig): RuleChecksSettings {
  return { ...DEFAULT_RULE_CHECKS_SETTINGS, ...config.rule_checks };
}

/** The body budget in effect for the project at hand; the default when the config cannot be read. */
export function bodyBudget(root?: string): number {
  try {
    return loadProjectConfig(root).shape?.body_budget ?? DEFAULT_SHAPE_SETTINGS.body_budget;
  } catch {
    return DEFAULT_SHAPE_SETTINGS.body_budget;
  }
}

const DEFAULT_CONFIG: MindPlanProjectConfig = { sources: ["src/**"], exclude: [] };

export function projectConfigRelativePath(): string {
  return path.posix.join(MINDPLAN_DIR, CONFIG_FILENAME);
}

export function projectConfigPath(root?: string): string {
  return path.join(resolveProjectRoot(root), MINDPLAN_DIR, CONFIG_FILENAME);
}

function blockedConfig(detail: string): Error {
  return new Error(`Blocked: invalid ${projectConfigRelativePath()}: ${detail}`);
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw blockedConfig(`"${field}" must be an array of strings.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw blockedConfig(`"${field}" must contain only non-empty strings.`);
    out.push(item.trim());
  }
  return out;
}

function settingsObject(value: unknown, block: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw blockedConfig(`"${block}" must be an object with optional ${keys.map((k) => `"${k}"`).join(", ")}.`);
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!keys.includes(key)) throw blockedConfig(`"${block}" has unknown key "${key}" (allowed: ${keys.join(", ")}).`);
  }
  return obj;
}

function parseDecisionSettings(value: unknown): Partial<DecisionGateSettings> {
  const obj = settingsObject(value, "decisions", ["blast_radius", "schema_files"]);
  const out: Partial<DecisionGateSettings> = {};
  if (obj.blast_radius !== undefined) {
    const n = obj.blast_radius;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      throw blockedConfig('"decisions.blast_radius" must be a non-negative integer.');
    }
    out.blast_radius = n;
  }
  if (obj.schema_files !== undefined) out.schema_files = parseStringArray(obj.schema_files, "decisions.schema_files");
  return out;
}

function parseShapeSettings(value: unknown): Partial<ShapeSettings> {
  const obj = settingsObject(value, "shape", ["body_budget"]);
  const out: Partial<ShapeSettings> = {};
  if (obj.body_budget !== undefined) {
    const n = obj.body_budget;
    if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
      throw blockedConfig('"shape.body_budget" must be a positive integer.');
    }
    out.body_budget = n;
  }
  return out;
}

function parseRuleChecksSettings(value: unknown): Partial<RuleChecksSettings> {
  const obj = settingsObject(value, "rule_checks", ["commands"]);
  const out: Partial<RuleChecksSettings> = {};
  if (obj.commands !== undefined) {
    const v = obj.commands;
    if (typeof v !== "string" || !(RULE_CHECK_COMMANDS as readonly string[]).includes(v)) {
      throw blockedConfig(`"rule_checks.commands" must be one of ${RULE_CHECK_COMMANDS.map((c) => `"${c}"`).join(", ")}.`);
    }
    out.commands = v as RuleCheckCommands;
  }
  return out;
}

/**
 * Load config. A missing file is `sources: ["src/**"]`, `exclude: []`. Invalid JSON or shape, a
 * missing `sources` or `exclude`, or an invalid settings block is Blocked.
 */
export function loadProjectConfig(root?: string): MindPlanProjectConfig {
  const file = projectConfigPath(root);
  if (!fs.existsSync(file)) return { ...DEFAULT_CONFIG, sources: [...DEFAULT_CONFIG.sources], exclude: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
  } catch (err) {
    throw blockedConfig(`could not parse JSON (${err instanceof Error ? err.message : String(err)}). Fix or delete the file.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw blockedConfig('expected a JSON object with "sources" and "exclude".');
  }
  const obj = raw as Record<string, unknown>;
  if (!("sources" in obj) || !("exclude" in obj)) {
    throw blockedConfig('expected a JSON object with "sources" and "exclude" arrays.');
  }
  const config: MindPlanProjectConfig = {
    sources: parseStringArray(obj.sources, "sources"),
    exclude: parseStringArray(obj.exclude, "exclude"),
  };
  if ("base" in obj) config.base = parseStringArray(obj.base, "base");
  if ("decisions" in obj) config.decisions = parseDecisionSettings(obj.decisions);
  if ("shape" in obj) config.shape = parseShapeSettings(obj.shape);
  if ("rule_checks" in obj) config.rule_checks = parseRuleChecksSettings(obj.rule_checks);
  return config;
}

/** Validates a config block for writing; Blocked like loading. */
export function validateConfig(config: MindPlanProjectConfig): MindPlanProjectConfig {
  const next: MindPlanProjectConfig = {
    sources: parseStringArray(config.sources, "sources"),
    exclude: parseStringArray(config.exclude, "exclude"),
  };
  if (config.base?.length) next.base = parseStringArray(config.base, "base");
  if (config.decisions) {
    const d = parseDecisionSettings(config.decisions);
    if (Object.keys(d).length > 0) next.decisions = d;
  }
  if (config.shape) {
    const s = parseShapeSettings(config.shape);
    if (Object.keys(s).length > 0) next.shape = s;
  }
  if (config.rule_checks) {
    const r = parseRuleChecksSettings(config.rule_checks);
    if (Object.keys(r).length > 0) next.rule_checks = r;
  }
  return next;
}

export type WriteProjectConfigResult = {
  written: boolean;
  path: string;
  config: MindPlanProjectConfig;
};

/**
 * Write mindplan/config.json. With `force` false it only creates a missing file. Keys this
 * release does not know are dropped (the level-5 migration relies on that).
 */
export function writeProjectConfig(
  config: MindPlanProjectConfig,
  options: { force?: boolean; root?: string } = {}
): WriteProjectConfigResult {
  const rel = projectConfigRelativePath();
  const abs = projectConfigPath(options.root);
  const next = validateConfig(config);
  if (fs.existsSync(abs) && !options.force) {
    return { written: false, path: rel, config: loadProjectConfig(options.root) };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
  return { written: true, path: rel, config: next };
}
