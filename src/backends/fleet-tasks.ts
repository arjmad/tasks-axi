import { currentLocalDate } from "../derive.js";
import { AxiError, unsupported } from "../errors.js";
import type {
  Dep,
  DepType,
  Hold,
  HoldKind,
  State,
  Task,
  TaskInput,
  TaskLink,
  TaskPatch,
  TaskQuery,
  TaskUpdateResult,
  TransitionOpts,
} from "../model.js";
import { HOLD_KINDS } from "../model.js";
import type { PublicFollowupMutation } from "../public-followup.js";
import type { Capabilities, Store } from "../store.js";
import { deriveLinks } from "./markdown-grammar.js";

/**
 * The fleet-tasks backend: a remote Store over the Fleet Tasks HTTP API
 * (a PostgreSQL-backed shared backlog with lanes, leases and typed deps).
 *
 * Fleet Tasks has eight lanes; tasks-axi has three states plus structured
 * holds. Reads map each lane onto a state and, where the lane keeps the row
 * out of dispatch, a hold, so `ready` / `held` derive the same answer Fleet
 * Tasks would:
 *
 *   ready              -> queued
 *   inbox              -> queued, held (external: awaiting triage)
 *   captain            -> queued, held (captain)
 *   scheduled          -> queued, held until wake_at (captain when owned by
 *                         the captain, else options_json.hold_kind or future)
 *   parked             -> queued, held (options_json.hold_kind, else parked)
 *   active             -> in_flight (the lease rides in meta.claim)
 *   done | dropped     -> done (meta.lane keeps which)
 *
 * The lane and the other Fleet Tasks columns ride in `meta`, verbatim.
 *
 * Writes use only the routes the API exposes: create, claim (start), done,
 * release (in flight back to queued) and add-dependency. The API has no
 * route to edit a row, delete one, drop an edge or reopen a closed row, so
 * those verbs return a structured UNSUPPORTED error before any write.
 */

export const FLEET_TASKS_BACKEND = "fleet-tasks";
export const DEFAULT_FLEET_TASKS_URL = "http://127.0.0.1:3109";
export const DEFAULT_FLEET_TASKS_TIMEOUT_MS = 10_000;

/** The API's per-request row cap on GET /api/tasks. */
const LIST_CAP = 2000;

export interface FleetTasksStoreOptions {
  /** Base URL, e.g. http://127.0.0.1:3109 (no trailing /api). */
  url: string;
  /** Bearer token. Omit for a server that allows unauthenticated loopback. */
  token?: string;
  /** Sent as x-fleet-actor: who claims and closes (the server may override). */
  actor?: string;
  /**
   * The claim generation a previous `start` returned. `done` and `reopen`
   * of a claimed row need it; reads never return it.
   */
  claim?: string;
  timeoutMs?: number;
  /** Local YYYY-MM-DD for date-gated holds (tests pin it). */
  today?: () => string;
}

/** A Fleet Tasks row as the API returns it (only the fields we read). */
interface FtRow {
  id: string;
  title: string;
  body?: string | null;
  lane: string;
  kind: string;
  repo?: string | null;
  priority?: string | null;
  owner?: string | null;
  options_json?: Record<string, unknown> | null;
  proof_json?: Record<string, unknown> | null;
  wake_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  closed_at?: string | null;
  blocked_by?: string[];
  claim?: FtClaim | null;
  [key: string]: unknown;
}

interface FtClaim {
  claimed_by: string;
  generation?: string;
  [key: string]: unknown;
}

interface FtDep {
  task_id: string;
  depends_on_id: string;
  rel_type: string;
}

interface FtShow {
  task: FtRow;
  claim?: FtClaim | null;
  deps?: FtDep[];
}

const CLOSED_LANES = new Set(["done", "dropped"]);

/** Columns copied into `meta` when present (lane always is). */
const META_COLUMNS = [
  "lane",
  "domain",
  "owner",
  "effort_class",
  "legacy_id",
  "created_by",
  "dedupe_key",
  "occurrence_count",
  "brain_slug",
  "brain_written_at",
  "wake_at",
  "due_at",
  "expires_at",
  "batch_tag",
  "asked_person",
  "asked_ref",
  "options_json",
  "proof_json",
] as const;

/** Create-time inputs a caller may pass through `meta`. */
const META_INPUTS = [
  "domain",
  "owner",
  "effort_class",
  "dedupe_key",
  "brain_slug",
  "wake_at",
  "due_at",
  "expires_at",
  "batch_tag",
  "asked_person",
  "asked_ref",
  "options_json",
] as const;

const DEP_TO_REL: Record<DepType, string> = {
  "blocked-by": "blocks",
  parent: "parent",
  "discovered-from": "discovered_from",
};

const REL_TO_DEP: Record<string, DepType> = {
  blocks: "blocked-by",
  parent: "parent",
  discovered_from: "discovered-from",
};

const LANE_HOLD_FALLBACK: Record<string, string> = {
  inbox: "in the Fleet Tasks inbox lane, awaiting triage",
  captain: "captain call",
  scheduled: "scheduled",
  parked: "parked",
};

function isHoldKind(value: unknown): value is HoldKind {
  return (
    typeof value === "string" &&
    (HOLD_KINDS as readonly string[]).includes(value)
  );
}

function dateOf(value: string | null | undefined): string | undefined {
  return value ? value.slice(0, 10) : undefined;
}

function priorityOf(value: string | null | undefined): number | undefined {
  const m = value?.match(/^p([0-3])$/);
  return m ? Number(m[1]) : undefined;
}

function isCaptainRow(row: FtRow): boolean {
  return (
    row.lane === "captain" || row.kind === "captain" || row.owner === "arjun"
  );
}

function holdOf(row: FtRow, today: string): Hold | undefined {
  if (!(row.lane in LANE_HOLD_FALLBACK)) return undefined;
  const opts = row.options_json ?? {};
  const text = [opts.ask, opts.note].find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  const hold: Hold = { reason: text ?? LANE_HOLD_FALLBACK[row.lane] };
  if (row.lane === "inbox") {
    hold.kind = "external";
  } else if (row.lane === "captain" || isCaptainRow(row)) {
    hold.kind = "captain";
  } else if (isHoldKind(opts.hold_kind)) {
    hold.kind = opts.hold_kind;
  } else {
    hold.kind = row.lane === "scheduled" ? "future" : "parked";
  }
  // A hold-until date ends the hold on that day, but the lane holds the row
  // until the server wakes it, so only a date still ahead is a true gate.
  const wake = dateOf(row.wake_at);
  if (row.lane === "scheduled" && wake && wake > today) hold.until = wake;
  return hold;
}

function linksOf(row: FtRow): TaskLink[] {
  const links = deriveLinks(row.title);
  const seen = new Set(links.map((l) => l.url));
  const add = (kind: TaskLink["kind"], url: unknown) => {
    if (typeof url !== "string" || url === "" || seen.has(url)) return;
    seen.add(url);
    links.push({ kind, url });
  };
  add("pr", row.proof_json?.pr_url);
  add("report", row.proof_json?.report_path);
  return links;
}

function metaOf(
  row: FtRow,
  claim: FtClaim | null | undefined,
): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const key of META_COLUMNS) {
    const value = row[key];
    if (value !== null && value !== undefined) meta[key] = value;
  }
  if (claim) meta.claim = { ...claim };
  return meta;
}

function stateOf(lane: string): State {
  if (lane === "active") return "in_flight";
  if (CLOSED_LANES.has(lane)) return "done";
  return "queued";
}

/** Map one Fleet Tasks row (with its claim and edges) onto a tasks-axi Task. */
export function rowToTask(
  row: FtRow,
  extra: { claim?: FtClaim | null; deps?: FtDep[] } = {},
  today: string = currentLocalDate(),
): Task {
  const task: Task = {
    id: row.id,
    title: row.title,
    state: stateOf(row.lane),
    links: linksOf(row),
    deps: [],
  };
  if (row.kind) task.kind = row.kind;
  if (row.repo) task.repo = row.repo;
  if (row.body) task.body = row.body;
  const priority = priorityOf(row.priority);
  if (priority !== undefined) task.priority = priority;
  const created = dateOf(row.created_at);
  if (created) task.created = created;
  const updated = dateOf(row.updated_at);
  if (updated) task.updated = updated;
  const closed = dateOf(row.closed_at);
  if (closed) task.closed = closed;
  const hold = holdOf(row, today);
  if (hold) task.hold = hold;

  if (extra.deps) {
    for (const dep of extra.deps) {
      if (dep.task_id !== row.id) continue;
      const type = REL_TO_DEP[dep.rel_type];
      if (type) task.deps.push({ type, id: dep.depends_on_id });
    }
  } else {
    for (const id of row.blocked_by ?? []) {
      task.deps.push({ type: "blocked-by", id });
    }
  }

  task.meta = metaOf(row, extra.claim !== undefined ? extra.claim : row.claim);
  return task;
}

/** Build the POST /api/tasks body for a tasks-axi create. */
export function taskInputToRow(input: TaskInput): Record<string, unknown> {
  const body: Record<string, unknown> = { id: input.id, title: input.title };
  const linkText = (input.links ?? [])
    .map((l) => l.url)
    .filter((url) => !input.title.includes(url));
  if (linkText.length > 0) body.title = `${input.title} ${linkText.join(" ")}`;
  if (input.body !== undefined) body.body = input.body;
  if (input.kind !== undefined) body.kind = input.kind;
  if (input.repo !== undefined) body.repo = input.repo;
  if (input.priority !== undefined) {
    body.priority = `p${Math.min(Math.max(input.priority, 0), 3)}`;
  }
  if (input.created) body.created_at = `${input.created}T00:00:00Z`;
  for (const key of META_INPUTS) {
    const value = input.meta?.[key];
    if (value !== undefined) body[key] = value;
  }

  if (input.state === "in_flight") body.start_active = true;
  if (input.state === "done") body.lane = "done";

  const hold = input.hold;
  if (hold) {
    const options =
      body.options_json && typeof body.options_json === "object"
        ? { ...(body.options_json as Record<string, unknown>) }
        : {};
    options.note = hold.reason;
    if (hold.kind === "captain") {
      body.owner = "arjun";
      if (!hold.until) body.lane = "captain";
    } else {
      if (hold.kind && hold.kind !== "parked" && hold.kind !== "future") {
        options.hold_kind = hold.kind;
      }
      if (!hold.until) body.lane = "parked";
      if (!hold.until && hold.kind === "future") options.hold_kind = "future";
    }
    if (hold.until) body.wake_at = `${hold.until}T00:00:00Z`;
    body.options_json = options;
    delete body.start_active;
  }
  return body;
}

interface ApiErrorBody {
  error?: string;
  message?: string;
}

export class FleetTasksStore implements Store {
  private readonly base: string;
  private readonly token?: string;
  private readonly actor?: string;
  private readonly claimGeneration?: string;
  private readonly timeoutMs: number;
  private readonly today: () => string;

  constructor(options: FleetTasksStoreOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      throw new AxiError(
        `Invalid Fleet Tasks URL: ${options.url}`,
        "VALIDATION_ERROR",
        ["Set TASKS_AXI_FLEET_TASKS_URL to e.g. http://127.0.0.1:3109"],
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AxiError(
        `Fleet Tasks URL must be http or https: ${options.url}`,
        "VALIDATION_ERROR",
      );
    }
    this.base = options.url.replace(/\/+$/, "");
    if (options.token) this.token = options.token;
    if (options.actor) this.actor = options.actor;
    if (options.claim) this.claimGeneration = options.claim;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FLEET_TASKS_TIMEOUT_MS;
    this.today = options.today ?? currentLocalDate;
  }

  capabilities(): Capabilities {
    return {
      backend: FLEET_TASKS_BACKEND,
      deps: true,
      prune: false,
      remove: false,
      comments: false,
      fullTextSearch: false,
      realtimeSync: true,
      customStates: true,
      serverMintsIds: false,
      publicFollowups: false,
    };
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    payload?: unknown,
  ): Promise<{ status: number; body: T }> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "x-fleet-harness": "tasks-axi",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.actor) headers["x-fleet-actor"] = this.actor;
    if (payload !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new AxiError(
        `Fleet Tasks at ${this.base} is unreachable (${method} ${path}): ${cause}`,
        "UNAVAILABLE",
        [
          "Check that Fleet Tasks is running and TASKS_AXI_FLEET_TASKS_URL points at it",
        ],
      );
    }

    const text = await res.text();
    let body: unknown;
    try {
      body = text === "" ? {} : JSON.parse(text);
    } catch {
      throw new AxiError(
        `Fleet Tasks answered ${method} ${path} with ${res.status} and a non-JSON body`,
        "UNAVAILABLE",
      );
    }
    if (res.ok) return { status: res.status, body: body as T };
    throw this.apiError(method, path, res.status, body as ApiErrorBody);
  }

  private apiError(
    method: string,
    path: string,
    status: number,
    body: ApiErrorBody,
  ): AxiError {
    const detail = `${body.error ?? "error"}: ${body.message ?? "no message"}`;
    const message = `Fleet Tasks refused ${method} ${path} (${status} ${detail})`;
    if (status === 400) return new AxiError(message, "VALIDATION_ERROR");
    if (status === 404) return new AxiError(message, "NOT_FOUND");
    if (status === 409) return new AxiError(message, "CONFLICT");
    if (status === 401 || status === 403) {
      return new AxiError(message, "FORBIDDEN", [
        "Set TASKS_AXI_FLEET_TASKS_TOKEN to a token whose role may do this",
      ]);
    }
    return new AxiError(message, "UNAVAILABLE");
  }

  private taskPath(id: string, action?: string): string {
    const base = `/api/tasks/${encodeURIComponent(id)}`;
    return action ? `${base}/${action}` : base;
  }

  private async show(id: string): Promise<FtShow | null> {
    try {
      return (await this.request<FtShow>("GET", this.taskPath(id))).body;
    } catch (err) {
      if (err instanceof AxiError && err.code === "NOT_FOUND") return null;
      throw err;
    }
  }

  private async requireShow(id: string): Promise<FtShow> {
    const shown = await this.show(id);
    if (!shown) {
      throw new AxiError(`Task "${id}" not found in Fleet Tasks`, "NOT_FOUND");
    }
    return shown;
  }

  private toTask(shown: FtShow, claim?: FtClaim | null): Task {
    return rowToTask(
      shown.task,
      {
        claim: claim !== undefined ? claim : (shown.claim ?? null),
        deps: shown.deps ?? [],
      },
      this.today(),
    );
  }

  private async listRows(
    lane: string | undefined,
    query: TaskQuery,
  ): Promise<FtRow[]> {
    const params = new URLSearchParams({ limit: String(LIST_CAP) });
    if (lane) params.set("lane", lane);
    if (query.repo) params.set("repo", query.repo);
    if (query.kind) params.set("kind", query.kind);
    const { body } = await this.request<{ tasks: FtRow[] }>(
      "GET",
      `/api/tasks?${params.toString()}`,
    );
    const rows = body.tasks ?? [];
    // Closed lanes come newest first, so a capped read only drops the oldest
    // closed rows; a capped read of open work would silently lose live rows.
    if (rows.length >= LIST_CAP && (!lane || !CLOSED_LANES.has(lane))) {
      throw new AxiError(
        `Fleet Tasks returned its ${LIST_CAP}-row cap for open tasks; the list would be incomplete`,
        "UNSUPPORTED",
        ["Narrow the list with --repo or --kind"],
      );
    }
    return rows;
  }

  // -------------------------------------------------------------------------
  // Store
  // -------------------------------------------------------------------------

  async get(id: string): Promise<Task | null> {
    const shown = await this.show(id);
    return shown ? this.toTask(shown) : null;
  }

  async list(query: TaskQuery): Promise<{ items: Task[]; total: number }> {
    const lanes: (string | undefined)[] =
      query.state === "in_flight"
        ? ["active"]
        : query.state === "done"
          ? ["done", "dropped"]
          : query.state === "queued"
            ? [undefined]
            : [undefined, "done", "dropped"];
    const rows: FtRow[] = [];
    for (const lane of lanes) rows.push(...(await this.listRows(lane, query)));
    const today = this.today();
    let items = rows.map((row) => rowToTask(row, {}, today));
    if (query.state) items = items.filter((t) => t.state === query.state);
    const total = items.length;
    if (query.limit !== undefined && query.limit >= 0) {
      items = items.slice(0, query.limit);
    }
    return { items, total };
  }

  async create(input: TaskInput): Promise<Task> {
    if (input.public_followup) {
      throw unsupported("public follow-ups", FLEET_TASKS_BACKEND);
    }
    const { body } = await this.request<{
      task: FtRow;
      claim?: FtClaim | null;
      deduped?: boolean;
    }>("POST", "/api/tasks", taskInputToRow(input));
    if (body.deduped && body.task.id !== input.id) {
      throw new AxiError(
        `Fleet Tasks folded "${input.id}" into open task "${body.task.id}" by dedupe_key`,
        "CONFLICT",
        [`Run \`tasks-axi show ${body.task.id}\``],
      );
    }
    for (const dep of input.deps ?? []) {
      await this.postDep(input.id, dep);
    }
    // Re-read: the server picks the lane (operator filings land in inbox).
    const shown = await this.requireShow(input.id);
    return this.toTask(shown, body.claim ?? shown.claim ?? null);
  }

  async update(id: string, patch: TaskPatch): Promise<TaskUpdateResult> {
    void id;
    void patch;
    throw unsupported(
      "editing a task (the Fleet Tasks API has no update route)",
      FLEET_TASKS_BACKEND,
    );
  }

  async remove(id: string): Promise<Task> {
    void id;
    throw unsupported(
      "removing a task (the Fleet Tasks API has no delete route)",
      FLEET_TASKS_BACKEND,
    );
  }

  async transition(
    id: string,
    to: State,
    opts: TransitionOpts = {},
  ): Promise<Task> {
    const current = await this.requireShow(id);
    const lane = current.task.lane;
    if (stateOf(lane) === to) return this.toTask(current);

    if (to === "in_flight") {
      const { body } = await this.request<{ task: FtRow; claim: FtClaim }>(
        "POST",
        this.taskPath(id, "claim"),
        {},
      );
      return this.toTask(await this.requireShow(id), body.claim);
    }

    if (to === "done") {
      const proof: Record<string, string> = {};
      if (opts.pr) proof.pr_url = opts.pr;
      if (opts.report) proof.report_path = opts.report;
      const payload: Record<string, unknown> = { expected_lane: lane };
      if (Object.keys(proof).length > 0) payload.proof = proof;
      if (opts.note) payload.reason = opts.note;
      if (this.claimGeneration) payload.generation = this.claimGeneration;
      await this.request("POST", this.taskPath(id, "done"), payload);
      return this.toTask(await this.requireShow(id));
    }

    // to === "queued"
    if (CLOSED_LANES.has(lane)) {
      throw unsupported(
        "reopening a closed task (Fleet Tasks closes rows for good)",
        FLEET_TASKS_BACKEND,
      );
    }
    const payload: Record<string, unknown> = {};
    if (this.claimGeneration) payload.generation = this.claimGeneration;
    if (opts.note) payload.reason = opts.note;
    await this.request("POST", this.taskPath(id, "release"), payload);
    return this.toTask(await this.requireShow(id));
  }

  private async postDep(id: string, dep: Dep): Promise<void> {
    await this.request("POST", this.taskPath(id, "deps"), {
      depends_on_id: dep.id,
      rel_type: DEP_TO_REL[dep.type],
    });
  }

  async addDep(id: string, dep: Dep): Promise<boolean> {
    const current = await this.requireShow(id);
    const rel = DEP_TO_REL[dep.type];
    const exists = (current.deps ?? []).some(
      (d) =>
        d.task_id === id && d.depends_on_id === dep.id && d.rel_type === rel,
    );
    if (exists) return false;
    await this.postDep(id, dep);
    return true;
  }

  async removeDep(id: string, dep: Dep): Promise<boolean> {
    void id;
    void dep;
    throw unsupported(
      "removing a dependency (the Fleet Tasks API has no route for it)",
      FLEET_TASKS_BACKEND,
    );
  }

  async updatePublicFollowup(
    id: string,
    mutation: PublicFollowupMutation,
  ): Promise<Task> {
    void id;
    void mutation;
    throw unsupported("public follow-ups", FLEET_TASKS_BACKEND);
  }
}
