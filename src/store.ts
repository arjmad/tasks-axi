import type { PublicFollowupMutation } from "./public-followup.js";
import type {
  Dep,
  Hold,
  State,
  Task,
  TaskInput,
  TaskPatch,
  TaskUpdateResult,
  TaskQuery,
  TransitionOpts,
} from "./model.js";

/**
 * Backend capability descriptor (report §8). Optional capabilities degrade
 * gracefully: the CLI computes a missing capability from the core verbs, or
 * returns a structured error naming the capability — never a raw backend error.
 */
export interface Capabilities {
  /** Backend identifier, e.g. "markdown". */
  backend: string;
  /** Configured dispatch home, if this backend scopes its reads. */
  home?: string;
  deps: boolean;
  prune: boolean;
  /** Can it delete a task outright (`rm`, and the source side of `mv`)? */
  remove: boolean;
  /**
   * Is in-flight work owned by a claim the server arbitrates? Then `start` on
   * an in-flight task asks the backend rather than answering `already`.
   */
  claims: boolean;
  comments: boolean;
  fullTextSearch: boolean;
  realtimeSync: boolean;
  /** Can it represent backend-specific states beyond queued/in_flight/done? */
  customStates: boolean;
  /** Does the server assign its own ids (remote trackers)? */
  serverMintsIds: boolean;
  /** Supports the durable, receipt-gated public-followup state machine. */
  publicFollowups: boolean;
  /**
   * Backend-native fields `add --meta <key>=<value>` may set at create time
   * (passed through `TaskInput.meta`). Empty when the backend stores none.
   */
  createMeta: readonly string[];
  /** Backend-native fields `update --meta <key>=<value>` may change. */
  updateMeta: readonly string[];
  /**
   * Can it record a captain call's answer with the captain's own quoted
   * words (`answer`), and relay his words with a `done` or `unhold`
   * (`--words-file`)? A backend without it closes or releases a captain hold
   * through `done` and `unhold` instead, and refuses `--words-file`.
   */
  answers: boolean;
  /**
   * Can it close an open captain call on typed, recorded evidence instead of
   * his words (`evidence-close`)? A backend without it closes a captain hold
   * with `done`.
   */
  evidenceCloses: boolean;
  /**
   * Does a live captain call carry what it asks of him (`hold --kind captain
   * --action-type`)? A backend without it refuses the flag.
   */
  actionTypes?: boolean;
}

/** A pause or resume of a claim. */
export interface ClaimMark {
  /** The claim as the call left it, without its generation. */
  claim: Record<string, unknown>;
  /** The claim read this way just before the call, so it changed nothing. */
  already: boolean;
}

/** How a captain call's answer leaves the row. */
export type CaptainAnswerAction = "close" | "release" | "defer";

/** One captain answer: what he decided, in his own quoted words. */
export interface CaptainAnswer {
  /** The decision as the relaying agent records it. */
  decision: string;
  /** His own quoted words; never empty, never derived from `decision`. */
  words: string;
  action: CaptainAnswerAction;
  /** YYYY-MM-DD the deferred call comes back (`defer` only). */
  until?: string;
}

/**
 * The kinds of recorded evidence that close an open captain call without his
 * words: his answer already recorded elsewhere, a secondmate's settled answer
 * to the call a row mirrors, and the merge of the PR the call waited on.
 */
export const EVIDENCE_KINDS = [
  "recorded-answer",
  "mate-answer",
  "pr-merged",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** The longest evidence source Fleet Tasks keeps (its EVIDENCE_SOURCE_MAX). */
export const EVIDENCE_SOURCE_MAX = 1000;

/** Typed close evidence: its kind and where it is recorded. */
export interface CloseEvidence {
  kind: EvidenceKind;
  /** Where the evidence is recorded: a URL, a record or a call key. */
  source: string;
}

export interface PruneOptions {
  state: State;
  keep: number;
  archive: boolean;
}

export interface PruneResult {
  archived: number;
  ids: string[];
}

export interface GetOptions {
  /**
   * Read the task whatever home holds it. A backend scoped to one home
   * (fleet-tasks with TASKS_AXI_FLEET_TASKS_HOME) otherwise answers another
   * home's task as absent; every other backend ignores it.
   */
  anyHome?: boolean;
}

/**
 * The single narrow seam every backend implements (report §8). The CLI layer
 * (arg parsing, TOON rendering, suggestions, help) never knows which backend
 * is active. `ready`/`blocked`/`held` are derived in the CLI from `list`, the
 * dependency graph, structured hold tags, and public-followup state, so every
 * backend gets them for free.
 *
 * The core contract is create/get/update/remove/list/transition/addDep/
 * removeDep/updatePublicFollowup. `prune` and `render` are optional and
 * capability-gated.
 */
export interface Store {
  capabilities(): Capabilities;

  // CRUD
  create(input: TaskInput): Promise<Task>;
  get(id: string, opts?: GetOptions): Promise<Task | null>;
  /** Apply a patch and report which fields actually changed. */
  update(id: string, patch: TaskPatch): Promise<TaskUpdateResult>;
  remove(id: string): Promise<Task>;

  // query
  list(query: TaskQuery): Promise<{ items: Task[]; total: number }>;

  // state + dependencies
  transition(id: string, to: State, opts?: TransitionOpts): Promise<Task>;
  addDep(id: string, dep: Dep): Promise<boolean>;
  removeDep(id: string, dep: Dep): Promise<boolean>;

  /** Atomically replace one typed obligation revision and optionally complete it. */
  updatePublicFollowup(
    id: string,
    mutation: PublicFollowupMutation,
  ): Promise<Task>;

  // maintenance (optional, capability-gated)
  prune?(options: PruneOptions): Promise<PruneResult>;
  /** Normalize the persisted view (markdown: rewrite every item canonically). */
  render?(): Promise<number>;
  /** Record a captain call's answer (capability-gated: `answers`). */
  /** `already` when the row already shows this answer (a retried relay). */
  answer?(
    id: string,
    answer: CaptainAnswer,
  ): Promise<{ task: Task; already: boolean }>;
  /**
   * Close an open captain call on recorded evidence (capability-gated:
   * `evidenceCloses`). `already` when the row is already closed on this
   * evidence (a retried close).
   */
  closeOnEvidence?(
    id: string,
    evidence: CloseEvidence,
  ): Promise<{ task: Task; already: boolean }>;
  /**
   * Extend this session's own claim lease on an in-flight task (a backend
   * whose `claims` a server arbitrates; fleet-tasks), returning the renewed
   * claim without its generation. Absent elsewhere.
   */
  renew?(id: string): Promise<Record<string, unknown>>;
  /**
   * Mark this session's own claim as waiting on the open captain call `on`
   * (the lease still runs), or take that mark off. Absent on a backend that
   * keeps no leases.
   */
  pause?(id: string, on: string): Promise<ClaimMark>;
  resume?(id: string): Promise<ClaimMark>;
  /**
   * False when a hold equal to the shown one is still not in place, because
   * the shown hold cannot tell (fleet-tasks: a deferred captain call whose
   * wake date has passed reads like a live one). Absent: the shown hold tells.
   */
  holdInPlace?(task: Task, hold: Hold): boolean;
}
