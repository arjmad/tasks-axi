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
  TaskUpdateChange,
  TaskUpdateResult,
  TransitionOpts,
} from "../model.js";
import { HOLD_KINDS } from "../model.js";
import type { PublicFollowupMutation } from "../public-followup.js";
import { PR_URL_EXPECTED } from "../pr-url.js";
import type {
  Capabilities,
  CaptainAnswer,
  ClaimMark,
  CloseEvidence,
  GetOptions,
  Store,
} from "../store.js";
import { deriveLinks } from "./markdown-grammar.js";

/**
 * The fleet-tasks backend: a remote Store over the Fleet Tasks HTTP API
 * (a PostgreSQL-backed shared backlog with lanes, leases and typed deps).
 *
 * Fleet Tasks has eleven lanes; tasks-axi has three states plus structured
 * holds. Reads map each lane onto a state and, where the lane keeps the row
 * out of dispatch, a hold, so `ready` / `held` derive the same answer Fleet
 * Tasks would:
 *
 *   ready              -> queued
 *   intake             -> queued, held (external: awaiting triage)
 *   noticed | ideas    -> queued, held (external: on its discovery shelf)
 *   needs_you          -> queued, held (captain)
 *   waiting            -> queued, held until wake_at (captain when owned by
 *                         the captain, else external: waiting on waiting_on)
 *   scheduled          -> queued, held until wake_at (captain when owned by
 *                         the captain, else options_json.hold_kind or future)
 *   parked             -> queued, held (captain when owned by the captain,
 *                         else options_json.hold_kind or parked)
 *   running            -> in_flight (the lease rides in meta.claim); a lease
 *                         already expired reads as queued, since the server
 *                         lets anyone reclaim it and lists it as ready
 *   done | dropped     -> done (meta.lane keeps which)
 *
 * Any other lane is an error (laneOf), never a guessed state: the server and
 * this client must speak the same lane names.
 *
 * The lane and the other Fleet Tasks columns ride in `meta`, verbatim.
 *
 * Writes use only the routes the API exposes: create, claim (start), done,
 * heartbeat (renew: extend this session's own lease, named by its claim
 * generation), pause and resume (mark that claim as waiting on one of the
 * captain's open calls, or take the mark off; the lease runs either way),
 * release (in flight back to queued), add-dependency, the row
 * edit (POST /api/tasks/:id/edit) behind `update`, and the lane move behind `hold` and
 * `unhold`. The server's role decides which of them a token may use: the
 * edit and the lane move need a role above operator. A captain call's hold
 * changes only through its answer route, which needs his words, so `hold`
 * and `unhold` refuse a captain-owned row, except a `hold --kind captain`
 * with no date: it re-asks a live call or brings a deferred one back before
 * its date, which the store allows without words. An idea is the captain's build or
 * skip, so a superuser token closes one (`done`) or lifts its triage hold
 * (`unhold`) only with his words: `--words-file` carries them as the
 * `captain_words` of the done or lane-move call. The API has no route to
 * delete a row, drop an edge or reopen a closed row, so those verbs return a
 * structured UNSUPPORTED error before any write.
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
  /** Sent as x-fleet-session: the caller's session, recorded on its claims. */
  session?: string;
  /** Sent as x-fleet-harness (default `tasks-axi`): the agent harness. */
  harness?: string;
  /** Sent as x-fleet-host: the machine the caller runs on. */
  host?: string;
  /**
   * The claim generation a previous `start` returned. `done` and `reopen`
   * of a claimed row need it; reads never return it.
   */
  claim?: string;
  /**
   * Lease length in minutes that `start` asks for and `renew` extends to
   * (the server clamps it to 5..1440; its default is 60). Omit for the
   * server's default.
   */
  leaseMinutes?: number;
  /**
   * The firstmate home this caller works for: sent as `home` on every list
   * (so `list` and `ready` read only that home's rows) and on create (the new
   * row's home). `main` is the main home; a secondmate home is its id. Omit to
   * read every home, as before.
   */
  home?: string;
  timeoutMs?: number;
  /** Local YYYY-MM-DD for date-gated holds (tests pin it). */
  today?: () => string;
  /** Current time in ms, for claim lease expiry (tests pin it). */
  now?: () => number;
  /** Rows per list request; the server's maximum (tests lower it). */
  listCap?: number;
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
  /** The secondmate home that holds the row; null (or absent) is the main home. */
  home?: string | null;
  blocked_by?: string[];
  claim?: FtClaim | null;
  [key: string]: unknown;
}

interface FtClaim {
  claimed_by: string;
  generation?: string;
  lease_expires_at?: string;
  /** The open captain call this claim's holder waits on, when paused. */
  paused_on?: string | null;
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
const OPEN_LANES = [
  "intake",
  "ready",
  "running",
  "needs_you",
  "waiting",
  "scheduled",
  "parked",
  "noticed",
  "ideas",
];

/** Lanes that hold a `wake_at` and wake on it. */
const DATED_LANES = new Set(["scheduled", "waiting"]);

/** Open rows nobody has put on the fleet's queue: the front door and the two discovery shelves. */
const TRIAGE_LANES = new Set(["intake", "noticed", "ideas"]);

/**
 * Refuse a row whose lane this client does not know. Reading it as queued
 * would dispatch it and reading it as done would lose it, so a server that
 * speaks other lane names stops the command. A claim's generation is shown
 * only once, so the refusal carries it.
 */
function requireKnownLane(row: FtRow, claim?: FtClaim | null): void {
  if (OPEN_LANES.includes(row.lane) || CLOSED_LANES.has(row.lane)) return;
  const claimed = claim?.generation ? ` (claim ${claim.generation})` : "";
  throw new AxiError(
    `Fleet Tasks has "${row.id}"${claimed} in lane "${row.lane}", which this tasks-axi does not know`,
    "UNSUPPORTED",
    [
      `Known lanes: ${[...OPEN_LANES, ...CLOSED_LANES].join(", ")}`,
      "Update tasks-axi or the Fleet Tasks server, whichever is older",
    ],
  );
}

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
  "waiting_on",
  "action_type",
  "due_at",
  "expires_at",
  "batch_tag",
  "asked_person",
  "asked_ref",
  "options_json",
  "proof_json",
  "home",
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
  "home",
] as const;

/** Columns the row edit (POST /api/tasks/:id/edit) takes through `update --meta`. */
const META_EDITS = [
  "owner",
  "due_at",
  "batch_tag",
  "asked_person",
  "options_json",
  "home",
] as const;

/** A firstmate home as Fleet Tasks takes one: `main` or a secondmate's id. */
const HOME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The main home's name; the store keeps it as a null `home`. */
const MAIN_HOME = "main";

/**
 * The configured home, refused when the store is built, before any request:
 * a malformed one would otherwise read every home on a list, and a by-id
 * write could land before anything checked it.
 */
function validHome(home: string): string {
  if (!HOME_RE.test(home)) {
    throw new AxiError(
      `Invalid Fleet Tasks home: ${home}`,
      "VALIDATION_ERROR",
      [
        "Set TASKS_AXI_FLEET_TASKS_HOME to main or a secondmate id (letters, digits, '.', '_', '-'), or unset it to read every home",
      ],
    );
  }
  return home;
}

/** A `home` edit as the store keeps it: the main home is null. */
function storedHome(value: unknown): unknown {
  return value === MAIN_HOME ? null : value;
}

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
  intake: "in the Fleet Tasks intake lane, awaiting triage",
  noticed: "on the Fleet Tasks noticed shelf, awaiting review",
  ideas: "on the Fleet Tasks ideas shelf, awaiting a build or skip",
  needs_you: "captain call",
  waiting: "waiting on someone outside",
  scheduled: "scheduled",
  parked: "parked",
};

function isHoldKind(value: unknown): value is HoldKind {
  return (
    typeof value === "string" &&
    (HOLD_KINDS as readonly string[]).includes(value)
  );
}

/** The local calendar date of a server timestamp, as markdown dates are. */
function dateOf(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value.slice(0, 10);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

function priorityOf(value: string | null | undefined): number | undefined {
  const m = value?.match(/^p([0-3])$/);
  return m ? Number(m[1]) : undefined;
}

/** Whether the row already shows <answer>: his words stored and its lane. */
function answerApplied(row: FtRow, answer: CaptainAnswer): boolean {
  if (row.proof_json?.captain_words !== answer.words) return false;
  if (answer.action === "close") return row.lane === "done";
  if (answer.action === "release") {
    return !CLOSED_LANES.has(row.lane) && !isCaptainRow(row);
  }
  return row.lane === "scheduled" && dateOf(row.wake_at) === answer.until;
}

/** Whether the row is already closed on <evidence>: done, with that kind and source. */
function evidenceApplied(row: FtRow, evidence: CloseEvidence): boolean {
  const recorded = row.proof_json?.evidence as
    | { kind?: unknown; source?: unknown }
    | null
    | undefined;
  return (
    row.lane === "done" &&
    recorded?.kind === evidence.kind &&
    recorded?.source === evidence.source
  );
}

function isCaptainRow(row: FtRow): boolean {
  return (
    row.lane === "needs_you" || row.kind === "captain" || row.owner === "arjun"
  );
}

function holdOf(row: FtRow, today: string): Hold | undefined {
  if (!(row.lane in LANE_HOLD_FALLBACK)) return undefined;
  const opts = row.options_json ?? {};
  const waitingOn =
    row.lane === "waiting" && row.waiting_on
      ? `waiting on ${row.waiting_on}`
      : undefined;
  // A captain call's reason is its question; any other hold's is the note
  // `hold` wrote, else whom it waits on, so a leftover question never masks a
  // newer hold.
  const order = isCaptainRow(row)
    ? [opts.ask, opts.note, waitingOn]
    : [opts.note, waitingOn, opts.ask];
  const text = order.find(
    (v): v is string => typeof v === "string" && v.trim() !== "",
  );
  const hold: Hold = { reason: text ?? LANE_HOLD_FALLBACK[row.lane] };
  if (TRIAGE_LANES.has(row.lane)) {
    hold.kind = "external";
  } else if (isCaptainRow(row)) {
    hold.kind = "captain";
  } else if (row.lane === "waiting") {
    hold.kind = "external";
  } else if (isHoldKind(opts.hold_kind)) {
    hold.kind = opts.hold_kind;
  } else {
    hold.kind = row.lane === "scheduled" ? "future" : "parked";
  }
  // A hold-until date ends the hold on that day, but the lane holds the row
  // until the server wakes it, so only a date still ahead is a true gate.
  const wake = dateOf(row.wake_at);
  if (DATED_LANES.has(row.lane) && wake && wake > today) hold.until = wake;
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

function stateOf(
  lane: string,
  claim?: FtClaim | null,
  nowMs = Date.now(),
): State {
  if (lane === "running") {
    const expires = claim?.lease_expires_at
      ? Date.parse(claim.lease_expires_at)
      : Number.NaN;
    return expires <= nowMs ? "queued" : "in_flight";
  }
  if (CLOSED_LANES.has(lane)) return "done";
  return "queued";
}

/** The server's lease bounds, in minutes. */
export const FLEET_TASKS_LEASE_MIN = 5;
export const FLEET_TASKS_LEASE_MAX = 1440;

/** A whole number of lease minutes the server accepts as given, else an error. */
export function validLeaseMinutes(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < FLEET_TASKS_LEASE_MIN ||
    value > FLEET_TASKS_LEASE_MAX
  ) {
    throw new AxiError(
      `A Fleet Tasks lease is ${FLEET_TASKS_LEASE_MIN} to ${FLEET_TASKS_LEASE_MAX} whole minutes, not ${value}`,
      "VALIDATION_ERROR",
      [
        `Set TASKS_AXI_FLEET_TASKS_LEASE_MINUTES to a whole number from ${FLEET_TASKS_LEASE_MIN} to ${FLEET_TASKS_LEASE_MAX}, or unset it`,
      ],
    );
  }
  return value;
}

/** Map one Fleet Tasks row (with its claim and edges) onto a tasks-axi Task. */
export function rowToTask(
  row: FtRow,
  extra: { claim?: FtClaim | null; deps?: FtDep[] } = {},
  today: string = currentLocalDate(),
  nowMs: number = Date.now(),
): Task {
  const claim = extra.claim !== undefined ? extra.claim : row.claim;
  requireKnownLane(row, claim);
  const task: Task = {
    id: row.id,
    title: row.title,
    state: stateOf(row.lane, claim, nowMs),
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
    // A listed row's blocked_by names only open blockers, from every home,
    // so a blocker another home holds (absent from a home-scoped list) still
    // blocks.
    for (const id of row.blocked_by ?? []) {
      task.deps.push({ type: "blocked-by", id, open: true });
    }
  }

  task.meta = metaOf(row, claim);
  return task;
}

/** A tasks-axi priority as a Fleet Tasks one (p0-p3). */
function ftPriority(priority: number): string {
  if (priority > 3) {
    throw new AxiError(
      `Fleet Tasks priorities are p0-p3; ${priority} has no lane`,
      "VALIDATION_ERROR",
      ["Pass --priority 0, 1, 2 or 3"],
    );
  }
  return `p${Math.max(priority, 0)}`;
}

/** Where a structured hold puts a row: its lane, wake time, owner and options. */
interface HoldPlacement {
  lane:
    | "needs_you"
    | "intake"
    | "noticed"
    | "ideas"
    | "waiting"
    | "parked"
    | "scheduled";
  wake_at?: string;
  owner?: "arjun";
  /**
   * The options_json keys the hold sets; a null hold_kind leaves none. A
   * captain hold's reason is its question, so it also sets ask.
   */
  options: { note: string; hold_kind: HoldKind | null; ask?: string };
}

/**
 * The reason prefix of firstmate's intake hold: an undated external hold that
 * means the row waits for triage. That is what the triage lanes are (and how
 * their rows read back), so the hold places the row there, not in parked.
 */
const INTAKE_REASON_PREFIX = "intake: ";

function isIntakeHold(hold: Hold): boolean {
  return (
    hold.kind === "external" &&
    !hold.until &&
    hold.reason.startsWith(INTAKE_REASON_PREFIX)
  );
}

/** The columns of a row that decide where a hold places it. */
type HeldRow = Pick<FtRow, "kind"> & { lane?: string; waiting_on?: unknown };

/**
 * The triage lane an intake hold keeps a row in. A new row and one still at
 * the front door belong in intake, where triage routes them; any other row
 * was triaged once, so it goes to the shelf that holds its kind.
 */
function triageLane(row: HeldRow): "intake" | "noticed" | "ideas" {
  if (row.lane === undefined || row.lane === "intake") return "intake";
  if (row.kind === "noticed") return "noticed";
  return row.kind === "idea" ? "ideas" : "intake";
}

function holdPlacement(
  hold: Hold,
  row: HeldRow,
  today: string = currentLocalDate(),
): HoldPlacement {
  const options: HoldPlacement["options"] = {
    note: hold.reason,
    hold_kind: null,
  };
  let placement: HoldPlacement;
  if (hold.kind === "captain") {
    options.ask = hold.reason;
    placement = {
      lane: hold.until ? "scheduled" : "needs_you",
      owner: "arjun",
      options,
    };
  } else if (isIntakeHold(hold)) {
    placement = { lane: triageLane(row), options };
  } else if (
    hold.kind === "external" &&
    hold.until &&
    hold.until > today &&
    row.waiting_on
  ) {
    // The row names whom it waits on, so a date ahead is its next follow-up.
    // The server moves any other date of a wait a week out, so a date already
    // here goes to scheduled, which wakes on it.
    placement = { lane: "waiting", options };
  } else {
    // The lane implies future (scheduled) or parked; store any other kind.
    const laneKind = hold.until ? "future" : "parked";
    if (hold.kind && hold.kind !== laneKind) options.hold_kind = hold.kind;
    placement = { lane: hold.until ? "scheduled" : "parked", options };
  }
  // Local midnight, so the row wakes on the date the caller named.
  if (hold.until) {
    placement.wake_at = new Date(`${hold.until}T00:00:00`).toISOString();
  }
  return placement;
}

/** options_json with a hold's keys merged in, or taken out for null. */
function optionsWithHold(
  current: Record<string, unknown> | null | undefined,
  hold: HoldPlacement["options"] | null,
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...(current ?? {}) };
  delete next.note;
  delete next.hold_kind;
  if (hold) {
    next.note = hold.note;
    if (hold.hold_kind) next.hold_kind = hold.hold_kind;
    if (hold.ask !== undefined) next.ask = hold.ask;
  }
  return Object.keys(next).length > 0 ? next : null;
}

/**
 * options_json as an edit sends it: wake_lane is the server's (it stamps and
 * clears it on lane moves, and keeps it through an edit that does not name
 * it), so an edit never names it.
 */
function withoutWakeLane(options: unknown): unknown {
  if (
    !options ||
    typeof options !== "object" ||
    Array.isArray(options) ||
    !("wake_lane" in options)
  ) {
    return options ?? null;
  }
  const next = { ...(options as Record<string, unknown>) };
  delete next.wake_lane;
  return Object.keys(next).length > 0 ? next : null;
}

/** JSON text with object keys sorted, so a jsonb read's key order is no change. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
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
  if (input.priority !== undefined) body.priority = ftPriority(input.priority);
  if (input.created) body.created_at = `${input.created}T00:00:00Z`;
  for (const key of META_INPUTS) {
    const value = input.meta?.[key];
    if (value !== undefined) body[key] = value;
  }

  if (input.state === "in_flight") body.start_active = true;
  if (input.state === "done") body.lane = "done";

  const hold = input.hold;
  if (hold) {
    const placement = holdPlacement(hold, { kind: input.kind ?? "task" });
    if (placement.owner) body.owner = placement.owner;
    // A dated hold reaches `scheduled` through wake_at; the server picks it.
    if (!hold.until) body.lane = placement.lane;
    if (placement.wake_at) body.wake_at = placement.wake_at;
    body.options_json = optionsWithHold(
      body.options_json && typeof body.options_json === "object"
        ? (body.options_json as Record<string, unknown>)
        : null,
      placement.options,
    );
    delete body.start_active;
  }
  return body;
}

/** Closing is permanent, so check --pr / --report the way markdown does. */
function requireTypedLink(kind: "pr" | "report", url: string): string {
  if (deriveLinks(url).some((l) => l.kind === kind && l.url === url))
    return url;
  const expected =
    kind === "pr" ? PR_URL_EXPECTED : "a data/<id>/report.md path";
  throw new AxiError(
    `Task ${kind} link must be ${expected}`,
    "VALIDATION_ERROR",
  );
}

/** True when every change the patch asks for is already on the row. */
function patchIsSatisfied(row: FtRow, patch: TaskPatch): boolean {
  // The only patch callers send here is a retried `done` on a closed row, so
  // it is checked against the close proof Fleet Tasks stored, not the prose.
  const proof = row.proof_json ?? {};
  const asked = Object.entries(patch).filter(([, v]) => v !== undefined);
  return asked.every(([key, value]) => {
    if (key === "addLinks") {
      return (value as TaskLink[]).every((link) =>
        link.kind === "pr"
          ? proof.pr_url === link.url
          : link.kind === "report" && proof.report_path === link.url,
      );
    }
    if (key === "addBodyLines") {
      return (value as string[]).every((line) => proof.reason === line);
    }
    if (key === "captainWords") return proof.captain_words === value;
    return false;
  });
}

interface ApiErrorBody {
  error?: string;
  message?: string;
  /** With `lane_renamed`: the old lane name the request used, and its new ones. */
  lane?: string;
  renamed_to?: string[];
}

export class FleetTasksStore implements Store {
  private readonly base: string;
  private readonly token?: string;
  private readonly actor?: string;
  private readonly session?: string;
  private readonly harness: string;
  private readonly host?: string;
  private readonly claimGeneration?: string;
  private readonly leaseMinutes?: number;
  private readonly home?: string;
  private readonly timeoutMs: number;
  private readonly today: () => string;
  private readonly now: () => number;
  private readonly listCap: number;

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
    if (options.session) this.session = options.session;
    this.harness = options.harness || "tasks-axi";
    if (options.host) this.host = options.host;
    if (options.claim) this.claimGeneration = options.claim;
    if (options.leaseMinutes !== undefined) {
      this.leaseMinutes = options.leaseMinutes;
    }
    if (options.home !== undefined) this.home = validHome(options.home);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FLEET_TASKS_TIMEOUT_MS;
    this.today = options.today ?? currentLocalDate;
    this.now = options.now ?? Date.now;
    this.listCap = options.listCap ?? LIST_CAP;
  }

  capabilities(): Capabilities {
    return {
      backend: FLEET_TASKS_BACKEND,
      ...(this.home ? { home: this.home } : {}),
      deps: true,
      prune: false,
      remove: false,
      claims: true,
      comments: false,
      fullTextSearch: false,
      realtimeSync: true,
      customStates: true,
      serverMintsIds: false,
      publicFollowups: false,
      createMeta: META_INPUTS,
      updateMeta: META_EDITS,
      answers: true,
      evidenceCloses: true,
      actionTypes: true,
    };
  }

  /**
   * Relay a captain call's answer through POST /api/tasks/:id/answer, with
   * his quoted words as `captain_words` (the store refuses an answer without
   * them from any role but captain). `close` closes the row, `release` puts it
   * back in ready as fleet work, and `defer` schedules it to come back to him
   * at local midnight on `until`.
   */
  async answer(
    id: string,
    answer: CaptainAnswer,
  ): Promise<{ task: Task; already: boolean }> {
    const current = await this.requireShow(id);
    // A retried relay whose answer the store already took is a no-op.
    if (answerApplied(current.task, answer)) {
      return { task: await this.receipt(current), already: true };
    }
    if (CLOSED_LANES.has(current.task.lane)) {
      throw new AxiError(
        `Task "${id}" is already ${current.task.lane}`,
        "CONFLICT",
      );
    }
    if (!isCaptainRow(current.task)) {
      throw new AxiError(
        `Task "${id}" is not a captain call`,
        "VALIDATION_ERROR",
        [
          `Close it with \`tasks-axi done ${id}\` or lift its hold with \`tasks-axi unhold ${id}\``,
        ],
      );
    }
    const payload: Record<string, unknown> = {
      decision: answer.decision,
      captain_words: answer.words,
      action: answer.action,
    };
    if (answer.action === "defer") {
      if (!answer.until) {
        throw new AxiError(
          "a deferred answer needs its date",
          "VALIDATION_ERROR",
        );
      }
      payload.wake_at = new Date(`${answer.until}T00:00:00`).toISOString();
    }
    this.expectedHome(payload);
    await this.request("POST", this.taskPath(id, "answer"), payload);
    return {
      task: await this.receipt(await this.requireShow(id, true)),
      already: false,
    };
  }

  /**
   * Close an open captain call on typed, recorded evidence through
   * POST /api/tasks/:id/evidence-close, with no captain_words: the store's
   * one close of a captain call that needs none (Arjun 2026-12-11). The
   * evidence reads back as `meta.proof_json.evidence`. A retried close the
   * store already took is a no-op.
   */
  async closeOnEvidence(
    id: string,
    evidence: CloseEvidence,
  ): Promise<{ task: Task; already: boolean }> {
    const current = await this.requireShow(id);
    if (evidenceApplied(current.task, evidence)) {
      return { task: await this.receipt(current), already: true };
    }
    if (CLOSED_LANES.has(current.task.lane)) {
      throw new AxiError(
        `Task "${id}" is already ${current.task.lane}`,
        "CONFLICT",
      );
    }
    if (!isCaptainRow(current.task) || current.task.kind === "idea") {
      throw new AxiError(
        `Task "${id}" is not an open captain call`,
        "VALIDATION_ERROR",
        [
          current.task.kind === "idea"
            ? `An idea stays his build or skip: close it with \`tasks-axi done ${id} --words-file <his words>\``
            : `Close it with \`tasks-axi done ${id}\``,
        ],
      );
    }
    const payload: Record<string, unknown> = {
      evidence: { kind: evidence.kind, source: evidence.source },
    };
    this.expectedHome(payload);
    let body: { task: FtRow };
    try {
      body = await this.request<{ task: FtRow }>(
        "POST",
        this.taskPath(id, "evidence-close"),
        payload,
      );
    } catch (err) {
      // Another run closed it first: on the same evidence this close is done.
      if (err instanceof AxiError && err.code === "CONFLICT") {
        const now = await this.requireShow(id, true);
        if (evidenceApplied(now.task, evidence)) {
          return { task: await this.receipt(now), already: true };
        }
      }
      throw err;
    }
    // Build the receipt from the close's own response, so a failed re-read
    // never hides a close the store already took.
    return {
      task: await this.receipt({ ...current, task: body.task, claim: null }),
      already: false,
    };
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  /**
   * One request to the server. A scoped home names itself on every request as
   * `x-fleet-expected-home`, so the server refuses a by-id write to a row
   * another home holds, checked on the locked row: a handoff that lands
   * between this call's read and its write is never written over. `home`
   * overrides it for a write to a row this call itself filed into another
   * home.
   */
  private async request<T>(
    method: "GET" | "POST",
    path: string,
    payload?: unknown,
    home: string | undefined = this.home,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "x-fleet-harness": this.harness,
    };
    if (home !== undefined) headers["x-fleet-expected-home"] = home;
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.actor) headers["x-fleet-actor"] = this.actor;
    if (this.session) headers["x-fleet-session"] = this.session;
    if (this.host) headers["x-fleet-host"] = this.host;
    if (payload !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    let text: string;
    try {
      // The timeout covers the body too, so it is read inside the same guard.
      res = await fetch(`${this.base}${path}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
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

    let body: unknown;
    try {
      body = text === "" ? {} : JSON.parse(text);
    } catch {
      throw new AxiError(
        `Fleet Tasks answered ${method} ${path} with ${res.status} and a non-JSON body`,
        "UNAVAILABLE",
      );
    }
    if (res.ok) return body as T;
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
    if (status === 400 && body.error === "lane_renamed") {
      const names = Array.isArray(body.renamed_to) ? body.renamed_to : [];
      return new AxiError(message, "VALIDATION_ERROR", [
        ...(body.lane && names.length > 0
          ? [`Lane ${body.lane} is now ${names.join(" or ")}`]
          : []),
        "If you did not name the old lane, this tasks-axi is out of date: check `tasks-axi --version`",
      ]);
    }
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
    // GET /api/tasks/ready is the ready list; percent-encoding one letter keeps
    // a row named "ready" on the /:id routes (Express decodes the parameter).
    const segment = id === "ready" ? "%72eady" : encodeURIComponent(id);
    const base = `/api/tasks/${segment}`;
    return action ? `${base}/${action}` : base;
  }

  private async show(id: string): Promise<FtShow | null> {
    try {
      const shown = await this.request<FtShow>("GET", this.taskPath(id));
      return shown.task ? shown : null;
    } catch (err) {
      if (err instanceof AxiError && err.code === "NOT_FOUND") return null;
      throw err;
    }
  }

  /**
   * Whether this store's home holds the row: always, unscoped. A store scoped
   * to a home reads, writes and dispatches by id only its own rows, so a row
   * another home holds is answered as absent; only a blocker check, a
   * receipt after a write and `show --any-home` read past it.
   */
  private holds(row: FtRow): boolean {
    return this.home === undefined || (row.home ?? MAIN_HOME) === this.home;
  }

  /**
   * The row by id, refused as absent when another home holds it unless
   * `anyHome` (a write already checked it, and its re-read may find it moved
   * on, as a home edit does).
   */
  private async requireShow(id: string, anyHome = false): Promise<FtShow> {
    const shown = await this.show(id);
    if (!shown) {
      throw new AxiError(`Task "${id}" not found in Fleet Tasks`, "NOT_FOUND");
    }
    if (!anyHome && !this.holds(shown.task)) {
      throw new AxiError(
        `Task "${id}" is in home ${shown.task.home ?? MAIN_HOME}'s backlog, not this home's (${this.home})`,
        "NOT_FOUND",
        [`Act on it from home ${shown.task.home ?? MAIN_HOME}, which holds it`],
      );
    }
    // Before any write, so a row in a lane this client misreads stays put.
    requireKnownLane(shown.task);
    return shown;
  }

  /** A write's own view of the home it was made from, checked by the store. */
  private expectedHome(payload: Record<string, unknown>): void {
    if (this.home !== undefined) payload.expected_home = this.home;
  }

  private toTask(shown: FtShow, claim?: FtClaim | null): Task {
    return rowToTask(
      shown.task,
      {
        claim: claim !== undefined ? claim : (shown.claim ?? null),
        deps: shown.deps ?? [],
      },
      this.today(),
      this.now(),
    );
  }

  private async listRows(
    lane: string | undefined,
    query: TaskQuery,
  ): Promise<FtRow[]> {
    const params = new URLSearchParams({ limit: String(this.listCap) });
    const home = this.homeParam();
    if (home) params.set("home", home);
    if (lane) params.set("lane", lane);
    if (query.repo) params.set("repo", query.repo);
    if (query.kind) params.set("kind", query.kind);
    const body = await this.request<{ tasks: FtRow[] }>(
      "GET",
      `/api/tasks?${params.toString()}`,
    );
    const rows = body.tasks ?? [];
    // Closed lanes come newest first, so a capped read only drops the oldest
    // closed rows; a capped read of open work would silently lose live rows.
    if (rows.length < this.listCap || (lane && CLOSED_LANES.has(lane))) {
      return rows;
    }
    // The API has no paging, so a capped read of all open work is split by
    // lane, which lifts the cap to one per lane.
    if (!lane) {
      // The split asks for known lanes only, so it would drop any other row.
      for (const row of rows) requireKnownLane(row, row.claim);
      const perLane: FtRow[] = [];
      for (const open of OPEN_LANES) {
        perLane.push(...(await this.listRows(open, query)));
      }
      return perLane;
    }
    throw new AxiError(
      `Fleet Tasks returned its ${this.listCap}-row cap for the ${lane} lane, so the list would be incomplete`,
      "UNSUPPORTED",
      [`Close or drop rows in the ${lane} lane, then retry`],
    );
  }

  // -------------------------------------------------------------------------
  // Store
  // -------------------------------------------------------------------------

  async get(id: string, opts: GetOptions = {}): Promise<Task | null> {
    const shown = await this.show(id);
    if (!shown) return null;
    if (!opts.anyHome && !this.holds(shown.task)) return null;
    return this.receipt(shown);
  }

  /**
   * A row this home read or wrote, as a task: scoped, each blocker is read by
   * id, since the home's list may lack it (markOpenBlockers).
   */
  private async receipt(shown: FtShow, claim?: FtClaim | null): Promise<Task> {
    const task = this.toTask(shown, claim);
    if (this.home !== undefined) await this.markOpenBlockers(task);
    return task;
  }

  /**
   * A home-scoped list omits other homes' rows, and a shown row's deps carry
   * no blocker state, so each blocker is read by id: an open one is marked
   * `open` and still blocks this row wherever it lives. A blocker that cannot
   * be read counts as open, so a write's receipt (a claim's one-time
   * generation among it) is never lost to a failed blocker read.
   */
  private async markOpenBlockers(task: Task): Promise<void> {
    for (const dep of task.deps) {
      if (dep.type !== "blocked-by") continue;
      let blocker: FtShow | null;
      try {
        blocker = await this.show(dep.id);
      } catch {
        dep.open = true;
        continue;
      }
      if (blocker && !CLOSED_LANES.has(blocker.task.lane)) dep.open = true;
    }
  }

  async list(query: TaskQuery): Promise<{ items: Task[]; total: number }> {
    const lanes: (string | undefined)[] =
      query.state === "in_flight"
        ? ["running"]
        : query.state === "done"
          ? ["done", "dropped"]
          : query.state === "queued"
            ? [undefined]
            : [undefined, "done", "dropped"];
    const rows: FtRow[] = [];
    for (const lane of lanes) rows.push(...(await this.listRows(lane, query)));
    const today = this.today();
    const nowMs = this.now();
    let items = rows.map((row) => rowToTask(row, {}, today, nowMs));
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
    const payload = this.createBody(input);
    const deps = input.deps ?? [];
    // Never expose a row to another dispatcher before its blockers are linked.
    // The dedicated route fails closed if the server predates atomic filing.
    const atomic =
      (this.home !== undefined || payload.home !== undefined) &&
      deps.some((d) => d.type === "blocked-by");
    if (atomic)
      payload.initial_blockers = deps
        .filter((d) => d.type === "blocked-by")
        .map((d) => d.id);
    const body = await this.request<{
      task: FtRow;
      claim?: FtClaim | null;
      deduped?: boolean;
    }>("POST", atomic ? "/api/tasks/blocked" : "/api/tasks", payload);
    if (body.deduped && body.task.id !== input.id) {
      throw new AxiError(
        `Fleet Tasks folded "${input.id}" into open task "${body.task.id}" by dedupe_key`,
        "CONFLICT",
        [`Run \`tasks-axi show ${body.task.id} --any-home\``],
      );
    }
    const remaining = atomic
      ? deps.filter((d) => d.type !== "blocked-by")
      : deps;
    // its links are written as the home the row was filed into
    const filedHome =
      this.home === undefined ? undefined : (body.task.home ?? MAIN_HOME);
    for (const [index, dep] of remaining.entries()) {
      try {
        await this.postDep(input.id, dep, filedHome);
      } catch (err) {
        const missing = remaining.slice(index).map((d) => d.id);
        const cause = err instanceof Error ? err.message : String(err);
        const claimed = body.claim?.generation
          ? ` (claim ${body.claim.generation})`
          : "";
        // A row filed into another home is linked from that home.
        const rowHome = body.task.home ?? MAIN_HOME;
        const scope =
          this.home !== undefined && rowHome !== this.home
            ? `TASKS_AXI_FLEET_TASKS_HOME=${rowHome} `
            : "";
        throw new AxiError(
          `Created "${input.id}"${claimed} but could not link ${missing.join(", ")}: ${cause}`,
          "CONFLICT",
          missing.map(
            (m) =>
              `Run \`${scope}tasks-axi block ${input.id} --by ${m} --backend ${FLEET_TASKS_BACKEND}\``,
          ),
        );
      }
    }
    // Re-read: the server picks the lane (operator filings land in intake). A
    // failed re-read falls back to the create response, which alone carries a
    // start-active claim's one-time generation.
    let shown: FtShow;
    try {
      shown = await this.requireShow(input.id, true);
    } catch (err) {
      if (!body.claim) throw err;
      shown = {
        task: body.task,
        deps: deps.map((dep) => ({
          task_id: input.id,
          depends_on_id: dep.id,
          rel_type: DEP_TO_REL[dep.type],
        })),
      };
    }
    return this.receipt(shown, body.claim ?? shown.claim ?? null);
  }

  async update(id: string, patch: TaskPatch): Promise<TaskUpdateResult> {
    const current = await this.requireShow(id);
    const row = current.task;
    const task = this.toTask(current);
    // A retried `done --pr/--report/--note` on a closed row is checked against
    // the close proof Fleet Tasks stored, so it stays idempotent.
    if (patchIsSatisfied(row, patch)) {
      return { task: await this.receipt(current), changed: [] };
    }
    // A live claim is its holder's, and that holder's home could no longer
    // close or release the row once it moves, so a claimed row changes home
    // only after its claim is released.
    const home = patch.meta?.home;
    const claim = current.claim;
    if (
      home !== undefined &&
      canonicalJson(storedHome(home)) !== canonicalJson(row.home ?? null) &&
      claim &&
      !(
        claim.lease_expires_at &&
        Date.parse(claim.lease_expires_at) <= this.now()
      )
    ) {
      throw new AxiError(
        `Task "${id}" is claimed by ${claim.claimed_by}, so it cannot move to another home`,
        "CONFLICT",
        [`Its holder releases it first: \`tasks-axi reopen ${id}\``],
      );
    }
    if (
      CLOSED_LANES.has(row.lane) &&
      patch.captainWords !== undefined &&
      row.proof_json?.captain_words !== patch.captainWords
    ) {
      throw new AxiError(
        `Task "${id}" is already ${row.lane}, and its close proof does not hold these captain words`,
        "CONFLICT",
      );
    }
    if (CLOSED_LANES.has(row.lane) && (patch.addLinks || patch.addBodyLines)) {
      throw unsupported(
        "adding links or notes to a closed task (its close proof is final)",
        FLEET_TASKS_BACKEND,
      );
    }
    if (patch.kind !== undefined && patch.kind !== row.kind) {
      throw unsupported(
        "changing a task's kind (the row edit has no kind)",
        FLEET_TASKS_BACKEND,
      );
    }
    if (patch.archiveBody) {
      throw unsupported(
        "--archive-body (Fleet Tasks keeps no note archive)",
        FLEET_TASKS_BACKEND,
      );
    }

    const changed = new Set<TaskUpdateChange>();
    const edit: Record<string, unknown> = {};
    let title = row.title;
    if (patch.title !== undefined && patch.title !== task.title) {
      title = patch.title;
      changed.add("title");
    }
    // Links live in the prose, as on create.
    const links = (patch.addLinks ?? []).filter(
      (link) => !task.links.some((l) => l.url === link.url),
    );
    if (links.length > 0) {
      title = `${title} ${links.map((l) => l.url).join(" ")}`;
      changed.add("links");
    }
    if (title !== row.title) edit.title = title;

    // addBodyLines comes only from a retried `done --note` on a closed row,
    // which patchIsSatisfied or the closed-row refusal above has answered.
    if (patch.body !== undefined && patch.body !== (row.body ?? "")) {
      edit.body = patch.body;
      changed.add("body");
    }
    if (patch.repo !== undefined && patch.repo !== (row.repo ?? undefined)) {
      edit.repo = patch.repo;
      changed.add("repo");
    }
    if (patch.priority !== undefined) {
      const priority = ftPriority(patch.priority);
      if (priority !== row.priority) {
        edit.priority = priority;
        changed.add("priority");
      }
    }
    for (const [key, value] of Object.entries(patch.meta ?? {})) {
      if (!(META_EDITS as readonly string[]).includes(key)) {
        throw new AxiError(
          `Fleet Tasks cannot edit ${key}`,
          "VALIDATION_ERROR",
          [`Editable: ${META_EDITS.join(", ")}`],
        );
      }
      // The store keeps the main home as null, so `home=main` sends null and
      // a rerun finds nothing to change.
      const sent =
        key === "options_json"
          ? withoutWakeLane(value)
          : key === "home"
            ? storedHome(value)
            : value;
      const stored =
        key === "options_json"
          ? withoutWakeLane(row.options_json)
          : row[key as keyof FtRow];
      if (canonicalJson(sent) !== canonicalJson(stored)) {
        edit[key] = sent;
        changed.add("meta");
      }
    }

    // A hold is a lane: the edit carries its reason and kind in options_json
    // (and the owner for a captain hold), then the lane move places the row.
    let move: Record<string, unknown> | undefined;
    if (patch.hold !== undefined) {
      move = this.holdMove(row, task, patch.hold);
      if (move && patch.captainWords) move.captain_words = patch.captainWords;
      if (move) this.expectedHome(move);
      if (move) {
        const placement = patch.hold
          ? holdPlacement(patch.hold, row, this.today())
          : undefined;
        const options = optionsWithHold(
          (edit.options_json ?? row.options_json) as
            | Record<string, unknown>
            | null
            | undefined,
          placement?.options ?? null,
        );
        const sent = withoutWakeLane(options);
        if (
          canonicalJson(sent) !==
          canonicalJson(withoutWakeLane(row.options_json))
        ) {
          edit.options_json = sent;
        }
        if (placement?.owner && row.owner !== placement.owner) {
          edit.owner = placement.owner;
        }
        // A live captain call says what it asks of him. The lane move carries
        // it when the row enters his lane; a row already there takes it as an
        // edit, since no move is sent.
        if (patch.actionType !== undefined) {
          if (placement?.lane !== "needs_you") {
            throw new AxiError(
              "An action type belongs to a live captain call (an undated captain hold)",
              "VALIDATION_ERROR",
            );
          }
          if (move.lane !== row.lane) {
            move.action_type = patch.actionType;
          } else {
            if (row.action_type !== patch.actionType) {
              edit.action_type = patch.actionType;
            }
            // The call is live, so the store refuses its edit (409
            // lane_mismatch) if he answered it meanwhile.
            if (Object.keys(edit).length > 0) edit.expected_lane = "needs_you";
          }
        }
        // An intake hold means nothing outside triage, nor a wait's outside
        // waiting, so the store refuses its reason (409 lane_mismatch) if the
        // row left since.
        if (
          placement &&
          (TRIAGE_LANES.has(placement.lane) || placement.lane === "waiting") &&
          Object.keys(edit).length > 0
        ) {
          edit.expected_lane = placement.lane;
        }
        changed.add("hold");
      }
    }

    // An action type with no hold changes only what a live call asks of him:
    // its question and note stay, and a call he answered since is refused,
    // here or by the store (409 lane_mismatch), never moved back to him.
    if (patch.actionType !== undefined && patch.hold === undefined) {
      if (row.lane !== "needs_you") {
        throw new AxiError(
          `Task "${id}" is in ${row.lane}, so it is not a live captain call and takes no action type`,
          "CONFLICT",
        );
      }
      if (row.action_type !== patch.actionType) {
        edit.action_type = patch.actionType;
        edit.expected_lane = "needs_you";
        changed.add("meta");
      }
    }

    // The lane moves first: an edit that made the row captain-owned before a
    // failed move would leave a row both hold verbs then refuse. A row already
    // in the hold's lane moves only to take a new wake date.
    if (
      move &&
      (move.lane !== row.lane ||
        (move.wake_at !== undefined &&
          Date.parse(String(move.wake_at)) !== Date.parse(row.wake_at ?? "")))
    ) {
      await this.request("POST", this.taskPath(id, "lane"), move);
    }
    if (Object.keys(edit).length > 0) {
      const result = await this.request<{ task: FtRow }>(
        "POST",
        this.taskPath(id, "edit"),
        edit,
      );
      // The edit response is a receipt from the transaction. The old home
      // may no longer be able to read the row after a successful handoff.
      if ("home" in edit && result.task) {
        return {
          task: await this.receipt({ ...current, task: result.task }),
          changed: [...changed],
        };
      }
    }
    if (changed.size === 0) {
      return { task: await this.receipt(current), changed: [] };
    }
    return {
      task: await this.receipt(await this.requireShow(id, true)),
      changed: [...changed],
    };
  }

  /**
   * A deferred or waiting captain call whose wake date has passed shows the
   * same hold as a live one until the gardener wakes it, so an undated captain
   * hold on a row still in a dated lane is not yet in place: it brings the
   * call back. No undated hold is in place in waiting, which always wakes. An
   * intake hold an older build parked is not in place until the row is in its
   * triage lane.
   */
  holdInPlace(task: Task, hold: Hold): boolean {
    const lane = String(task.meta?.lane);
    if (isIntakeHold(hold)) {
      return lane === triageLane({ lane, kind: task.kind ?? "task" });
    }
    if (hold.until) return true;
    return (
      lane !== "waiting" && !(lane === "scheduled" && hold.kind === "captain")
    );
  }

  /**
   * The lane move a hold change needs, or undefined when there is no hold to
   * change. A move whose lane is the row's own only edits options_json.
   * Refuses a closed row, a row in flight, and any change to a captain call
   * other than a live captain hold (a new reason, or an early bring-back).
   */
  private holdMove(
    row: FtRow,
    task: Task,
    hold: Hold | null,
  ): Record<string, unknown> | undefined {
    if (CLOSED_LANES.has(row.lane)) {
      throw unsupported("holding a closed task", FLEET_TASKS_BACKEND);
    }
    // A live captain call may take a new reason, and a deferred or waiting one
    // may come back before its date (the store lets a superuser move a captain
    // call into needs_you without words); either way it stays a live captain
    // hold. Deferring, lifting or re-kinding it is his answer, which needs his
    // words.
    const liveCaptainHold =
      (row.lane === "needs_you" || DATED_LANES.has(row.lane)) &&
      hold !== null &&
      hold.kind === "captain" &&
      !hold.until;
    if (isCaptainRow(row) && !liveCaptainHold) {
      throw new AxiError(
        `Task "${row.id}" is a captain call; its hold changes only through his answer, with his words`,
        "UNSUPPORTED",
        [
          `Relay his answer with \`tasks-axi answer ${row.id} --words-file <his words> --decision <text> [--release | --until YYYY-MM-DD]\``,
        ],
      );
    }
    if (task.state === "in_flight") {
      throw new AxiError(
        `Task "${row.id}" is in flight; release its claim before holding it`,
        "CONFLICT",
      );
    }
    if (hold === null) {
      if (!task.hold) return undefined;
      return { lane: "ready", expected_lane: row.lane, reason: "unhold" };
    }
    const placement = holdPlacement(hold, row, this.today());
    const move: Record<string, unknown> = {
      lane: placement.lane,
      expected_lane: row.lane,
      reason: hold.reason,
    };
    if (placement.wake_at) move.wake_at = placement.wake_at;
    return move;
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
    if (stateOf(lane, current.claim, this.now()) === to) {
      // A live lease is only "already" ours when this actor holds it; any
      // other holder is the server's call (409 already_claimed).
      const ownLease =
        to !== "in_flight" ||
        (this.actor !== undefined && current.claim?.claimed_by === this.actor);
      if (ownLease) return this.receipt(current);
    }

    if (to === "in_flight") {
      const body = await this.request<{ task: FtRow; claim: FtClaim }>(
        "POST",
        this.taskPath(id, "claim"),
        this.withLease({}),
      );
      // Build the result from the claim response itself: its generation is
      // shown only once, so a failed re-read must not lose it.
      return this.receipt({ ...current, task: body.task }, body.claim);
    }

    if (to === "done") {
      if (isCaptainRow(current.task)) {
        throw new AxiError(
          `Task "${id}" is a captain call; it closes only through his answer, with his words, or on recorded evidence`,
          "UNSUPPORTED",
          [
            `Relay his answer with \`tasks-axi answer ${id} --words-file <his words> --decision <text>\``,
            `Or, when a record already settled it, \`tasks-axi evidence-close ${id} --evidence <recorded-answer|mate-answer|pr-merged> --source <where>\``,
          ],
        );
      }
      const proof: Record<string, string> = {};
      if (opts.pr) proof.pr_url = requireTypedLink("pr", opts.pr);
      if (opts.report)
        proof.report_path = requireTypedLink("report", opts.report);
      const payload: Record<string, unknown> = { expected_lane: lane };
      if (Object.keys(proof).length > 0) payload.proof = proof;
      if (opts.note) payload.reason = opts.note;
      if (opts.captainWords) payload.captain_words = opts.captainWords;
      if (this.claimGeneration) payload.generation = this.claimGeneration;
      this.expectedHome(payload);
      await this.request("POST", this.taskPath(id, "done"), payload);
      return this.receipt(await this.requireShow(id, true));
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
    return this.receipt(await this.requireShow(id, true));
  }

  /**
   * Extend this session's own claim through POST /api/tasks/:id/heartbeat,
   * named by the generation `start` printed (TASKS_AXI_FLEET_TASKS_CLAIM), to
   * the configured lease length from now. The server refuses an expired,
   * released or reaped claim and another holder's (CONFLICT or FORBIDDEN), so
   * a lapsed lease is never silently renewed into a second owner.
   */
  async renew(id: string): Promise<Record<string, unknown>> {
    if (!this.claimGeneration) {
      throw new AxiError(
        `renew ${id} needs the claim generation start printed`,
        "VALIDATION_ERROR",
        [
          "Set TASKS_AXI_FLEET_TASKS_CLAIM to the generation from `tasks-axi start`",
        ],
      );
    }
    const body = await this.request<{ claim: FtClaim }>(
      "POST",
      this.taskPath(id, "heartbeat"),
      this.withLease({ generation: this.claimGeneration }),
    );
    // The heartbeat's own receipt is the result: a later read that failed
    // would report a renewed lease as not renewed. The caller already holds
    // the generation; it is printed only once, at start.
    const claim: Record<string, unknown> = { ...body.claim };
    delete claim.generation;
    delete claim.session_ref;
    return claim;
  }

  /**
   * Mark this session's own claim as waiting on one of the captain's open
   * calls through POST /api/tasks/:id/pause. The lease runs as before, so the
   * holder keeps renewing it and a crashed one is still reaped. The server
   * takes the mark off when the call leaves his lane, and refuses a target
   * that is not an open call in the claimed row's own home.
   */
  async pause(id: string, on: string): Promise<ClaimMark> {
    return this.claimMark(id, "pause", { paused_on: on }, on);
  }

  /**
   * Take the pause off this session's own claim through
   * POST /api/tasks/:id/resume. A claim the server already resumed (the call
   * was answered) changes nothing.
   */
  async resume(id: string): Promise<ClaimMark> {
    return this.claimMark(id, "resume", {}, null);
  }

  /**
   * A pause or resume of this session's own claim, named by the generation
   * `start` printed. The route's own receipt is the result, as with `renew`,
   * and the generation is never printed again. The store answers a repeat
   * the same way and does not say whether the mark changed, so `already`
   * comes from one read just before the call: true when the claim already
   * read that way. That read only feeds the signal, so a failed one never
   * stops the call and leaves `already` false.
   */
  private async claimMark(
    id: string,
    action: "pause" | "resume",
    payload: Record<string, unknown>,
    want: string | null,
  ): Promise<ClaimMark> {
    if (!this.claimGeneration) {
      throw new AxiError(
        `${action} ${id} needs the claim generation start printed`,
        "VALIDATION_ERROR",
        [
          "Set TASKS_AXI_FLEET_TASKS_CLAIM to the generation from `tasks-axi start`",
        ],
      );
    }
    let already = false;
    try {
      const before = (await this.show(id))?.claim;
      already = Boolean(before) && (before?.paused_on ?? null) === want;
    } catch {
      // Only the no-op signal is lost; the store still judges the call.
    }
    const body = await this.request<{ claim: FtClaim }>(
      "POST",
      this.taskPath(id, action),
      { ...payload, generation: this.claimGeneration },
    );
    const claim: Record<string, unknown> = { ...body.claim };
    delete claim.generation;
    delete claim.session_ref;
    return { claim, already };
  }

  /**
   * The create body; a row created in flight asks for the lease length, and a
   * caller scoped to a home files the row there unless `--meta home=` names
   * another.
   */
  private createBody(input: TaskInput): Record<string, unknown> {
    const row = taskInputToRow(input);
    const home = this.homeParam();
    if (home && row.home === undefined) row.home = home;
    // A home holds claims only on its own rows, so it never renews, closes or
    // releases another home's work by a generation it kept.
    if (
      home &&
      row.start_active === true &&
      (storedHome(row.home) ?? MAIN_HOME) !== home
    ) {
      throw new AxiError(
        `A row filed into home ${String(storedHome(row.home) ?? MAIN_HOME)} cannot be started from home ${home}`,
        "VALIDATION_ERROR",
        ["File it without --start; the home that holds it starts it"],
      );
    }
    return row.start_active === true ? this.withLease(row) : row;
  }

  /** The home every list and create names (checked when the store is built). */
  private homeParam(): string | undefined {
    return this.home;
  }

  /**
   * A claim, start-active create or heartbeat body, with the lease length.
   * The length is checked only here, so a bad setting refuses the calls that
   * send it and never a read, close or release.
   */
  private withLease(payload: Record<string, unknown>): Record<string, unknown> {
    if (this.leaseMinutes === undefined) return payload;
    return { ...payload, lease_minutes: validLeaseMinutes(this.leaseMinutes) };
  }

  private async postDep(
    id: string,
    dep: Dep,
    home: string | undefined = this.home,
  ): Promise<void> {
    await this.request(
      "POST",
      this.taskPath(id, "deps"),
      {
        depends_on_id: dep.id,
        rel_type: DEP_TO_REL[dep.type],
      },
      home,
    );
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
