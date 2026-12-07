/**
 * MindPlan data model — node records and edges persisted in `<id>.mdx` frontmatter, and the open
 * revisions of shipped nodes in `revisions/<change>/<id>.mdx` (SPEC §4.5, §6).
 */

/** Schema generation reported by get_mindplan_graph (no file on disk). */
export const GRAPH_VERSION = 1;

export const NODE_TYPES = ["Capability", "Interaction", "Interface", "Foundation", "Bug"] as const;
export type NodeType = (typeof NODE_TYPES)[number];

/** Manual build pipeline for Foundations, Interactions, and Interfaces (SPEC §4.1). */
export const EXECUTION_STATES = ["draft", "ready", "in-progress", "cancelled", "deprecated"] as const;
export type ExecutionState = (typeof EXECUTION_STATES)[number];

/** Pseudo-transition from in-progress to production; sets shipped_at and computed stable/unstable. */
export const SHIP_TRANSITION = "ship" as const;

/** Pseudo-transition that deletes an open revision, or a whole change with `scope: "change"`. */
export const DISCARD_TRANSITION = "discard" as const;

/** Computed production health for shipped Foundations, Interactions, and Interfaces. Never set manually. */
export const PRODUCTION_STATES = ["stable", "unstable"] as const;
export type ProductionState = (typeof PRODUCTION_STATES)[number];

/** Dedicated defect lifecycle for Bugs (SPEC §4.2). */
export const BUG_STATES = ["open", "triaged", "fixing", "resolved", "wontfix"] as const;
export type BugState = (typeof BUG_STATES)[number];

/** Bug states that mark a defect as still open for stability computation. */
export const OPEN_BUG_STATES = ["open", "triaged", "fixing"] as const;
export type OpenBugState = (typeof OPEN_BUG_STATES)[number];

/** Computed-only states for Capabilities (SPEC §4.4). Never set manually. */
export const CAPABILITY_STATES = ["draft", "incubation", "stable", "evolving"] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export type NodeState = ExecutionState | ProductionState | CapabilityState | BugState;

export const EDGE_TYPES = ["depends_on", "belongs_to", "exposes", "leads_to", "affects", "mounts"] as const;
export type EdgeType = (typeof EDGE_TYPES)[number];

export const BUG_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type BugSeverity = (typeof BUG_SEVERITIES)[number];

/** Foundation substrate role — gates the import matrix (assembler is the composition root). */
export const FOUNDATION_ROLES = ["assembler", "infra", "design-system", "adapter"] as const;
export type FoundationRole = (typeof FOUNDATION_ROLES)[number];

/** States of an open revision: a plan (`draft`, `ready`) or being built (`in-progress`). */
export const NEXT_PIPELINE_STATES = ["draft", "ready", "in-progress"] as const;
export type NextPipelineState = (typeof NEXT_PIPELINE_STATES)[number];

/** Edge types a revision may change: the outgoing edges of a Foundation, Interaction, or Interface. */
export const REVISION_EDGE_TYPES = ["belongs_to", "depends_on", "exposes", "leads_to", "mounts"] as const;
export type RevisionEdgeType = (typeof REVISION_EDGE_TYPES)[number];

/**
 * The view of one open revision applied to live (`withRevision`, f-revision-model): gate code
 * that reads `node.next` judges live plus that revision only.
 */
export interface NextSlot {
  state: NextPipelineState;
  title: string;
  description: string;
  updated_at: string;
  /** When open_next (or a link) opened this revision. */
  opened_at?: string;
  belongs_to?: string[];
  depends_on?: string[];
  exposes?: string[];
  leads_to?: string[];
  mounts?: string[];
  implements?: string[];
  role?: FoundationRole;
  change?: string;
  change_ref?: string;
  decisions?: DecisionRecord[];
  attributed?: string[];
  /** The reason given with `force` (SPEC §4.5); absent on a revision opened by linking. */
  why?: string;
  /** Parts of live that changed under the revision since it was last ready (SPEC §4.5). */
  live_changed?: string[];
}

/** Add/remove change to a live id or path list; applied to live, never a snapshot. */
export type EdgeDelta = { add: string[]; remove: string[] };

/**
 * The live hashes a revision started from (SPEC §6.2): scalars (`title`, `description`, `role`),
 * level-2 sections, the outgoing edge lists (`edges`), and the claim list (`implements`).
 */
export interface RevisionBase {
  scalars: Record<string, string>;
  sections: Record<string, string>;
  edges?: string;
  implements?: string;
}

/**
 * One open revision of a shipped Foundation, Interaction, or Interface, keyed by its change id
 * (`<node folder>/revisions/<change>/<id>.mdx`, with `decisions/` beside it). Scalars and body are
 * the revision's own; edges, claims, and test links are deltas against live.
 */
export interface Revision {
  change: string;
  change_ref?: string;
  state: NextPipelineState;
  opened_at: string;
  updated_at: string;
  /** The reason given with `force`; absent on a revision opened by linking (edge writes only). */
  why?: string;
  title: string;
  description: string;
  role?: FoundationRole;
  role_removed?: boolean;
  edges: Partial<Record<RevisionEdgeType, EdgeDelta>>;
  implements: EdgeDelta;
  tests: EdgeDelta;
  attributed?: string[];
  decisions?: DecisionRecord[];
  base: RevisionBase;
  /** Parts of live that changed under the revision since it was last ready; empty when none. */
  live_changed: string[];
}

/** What a change log entry records (SPEC §3.7). */
export const LOG_KINDS = ["revised", "linked", "touched"] as const;
export type LogKind = (typeof LOG_KINDS)[number];

/** One entry of a node's change log: `log/<change>.md`. */
export interface LogEntry {
  change: string;
  kind: LogKind;
  why: string;
  date: string;
}

/** Most log entries kept per node. */
export const LOG_KEEP = 10;

export interface MindPlanNode {
  id: string;
  type: NodeType;
  title: string;
  description: string;
  state: NodeState;
  created_at: string;
  updated_at: string;
  shipped_at?: string;
  severity?: BugSeverity;
  belongs_to?: string[];
  depends_on?: string[];
  exposes?: string[];
  leads_to?: string[];
  mounts?: string[];
  affects?: string[];
  /** Owned source paths (repo-relative POSIX): files, directories ending in `/`, or globs. */
  implements?: string[];
  /** Test files, directories, or globs that verify this node. Evidence, not ownership. */
  tests?: string[];
  /** Search aliases. Live only. */
  aliases?: string[];
  /** A node that has not shipped: files it adds in another node's claimed folder. */
  attributed?: string[];
  role?: FoundationRole;
  /** View field: `withRevision(node, change)` fills it from live plus that open revision. */
  next?: NextSlot;
  /** A shipped node's open revisions, one per change id. */
  open_revisions?: Revision[];
  /** The node's own rules: the trimmed `## Rules` section of the live body. */
  rules?: string;
  /** A node that has not shipped: its change id (cleared on first ship). */
  change?: string;
  change_ref?: string;
  /** Decision records beside the live file, in recorded order. */
  decisions?: DecisionRecord[];
}

/** A change id: a slug like a node id. */
export const CHANGE_ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;

/** A decision id: `d-` followed by a slug. */
export const DECISION_ID_PATTERN = /^d-[a-z0-9][a-z0-9-_]*$/;

/** Why a design looks the way it does: one append-only file `decisions/<id>.md`. */
export interface DecisionRecord {
  id: string;
  decision: string;
  alternatives: string[];
  why: string;
  consequences?: string;
  supersedes?: string;
  change?: string;
  date?: string;
  nodes?: string[];
}

/** Computed from supersession, never stored. */
export const DECISION_STATUSES = ["active", "superseded"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

/** A decision record with its holder and computed status. */
export interface DecisionEntry extends DecisionRecord {
  node_id: string;
  node_type: NodeType;
  status: DecisionStatus;
  superseded_by?: string;
}

/**
 * The change an open slot belongs to: the next view's while a shipped node evolves, the live one
 * before first ship, and none for a shipped node with no open revision.
 */
export function activeChange(node: MindPlanNode): string | undefined {
  if (node.next) return node.next.change;
  if (node.shipped_at) return undefined;
  return node.change;
}

export function isFoundationRole(value: string): value is FoundationRole {
  return (FOUNDATION_ROLES as readonly string[]).includes(value);
}

export interface MindPlanEdge {
  source: string;
  target: string;
  type: EdgeType;
}

/** Runtime graph — nodes and edges assembled from territory frontmatter. */
export interface MindPlanGraph {
  version: number;
  edges: MindPlanEdge[];
  nodes: MindPlanNode[];
}

/** Legal transitions in the manual build pipeline (SPEC §4.1). */
export const EXECUTION_TRANSITIONS: Record<ExecutionState, readonly (ExecutionState | typeof SHIP_TRANSITION)[]> = {
  draft: ["ready", "cancelled"],
  ready: ["in-progress", "draft", "cancelled"],
  "in-progress": [SHIP_TRANSITION, "ready", "cancelled"],
  cancelled: [],
  deprecated: [],
};

/** From computed production states — retire live code. */
export const PRODUCTION_TRANSITIONS: Record<ProductionState, readonly ExecutionState[]> = {
  stable: ["deprecated"],
  unstable: ["deprecated"],
};

/** Dedicated Bug state machine (SPEC §4.2). */
export const BUG_TRANSITIONS: Record<BugState, readonly BugState[]> = {
  open: ["triaged", "wontfix"],
  triaged: ["fixing", "open"],
  fixing: ["resolved", "triaged", "open"],
  resolved: [],
  wontfix: [],
};

export function isProductionState(state: string): state is ProductionState {
  return (PRODUCTION_STATES as readonly string[]).includes(state);
}

export function isExecutionState(state: string): state is ExecutionState {
  return (EXECUTION_STATES as readonly string[]).includes(state);
}

export function isBugState(state: string): state is BugState {
  return (BUG_STATES as readonly string[]).includes(state);
}

export function isOpenBugState(state: string): state is OpenBugState {
  return (OPEN_BUG_STATES as readonly string[]).includes(state);
}

export function isNextPipelineState(state: string): state is NextPipelineState {
  return (NEXT_PIPELINE_STATES as readonly string[]).includes(state);
}

/** Types that use the Foundation/Interaction/Interface build pipeline and may hold revisions. */
export function isPipelineNodeType(type: NodeType): boolean {
  return type === "Foundation" || type === "Interaction" || type === "Interface";
}

/** A slot state the check ignores (SPEC §8.1). */
export function isPlanState(state: string): boolean {
  return state === "draft" || state === "ready";
}

/**
 * A shipped Foundation, Interaction, or Interface with no open revision that is not retired.
 */
export function isShippedWithoutNext(node: MindPlanNode): boolean {
  return isPipelineNodeType(node.type) && Boolean(node.shipped_at) && !node.next && !isInactiveNode(node);
}

/** Retired (`cancelled`, `deprecated`) or closed Bugs (`resolved`, `wontfix`). */
export function isInactiveNode(node: Pick<MindPlanNode, "state">): boolean {
  return (
    node.state === "cancelled" || node.state === "deprecated" || node.state === "resolved" || node.state === "wontfix"
  );
}

/** Build states before ship. */
export const PRE_SHIP_STATES = ["draft", "ready", "in-progress"] as const;
export type PreShipState = (typeof PRE_SHIP_STATES)[number];

export function initialStateForType(type: NodeType): NodeState {
  return type === "Bug" ? "open" : "draft";
}
