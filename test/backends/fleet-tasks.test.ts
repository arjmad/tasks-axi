import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FleetTasksStore,
  rowToTask,
  taskInputToRow,
} from "../../src/backends/fleet-tasks.js";
import {
  ADD_HELP,
  LIST_HELP,
  addCommand,
  listCommand,
  rmCommand,
  showCommand,
  updateCommand,
} from "../../src/commands/crud.js";
import {
  answerCommand,
  evidenceCloseCommand,
} from "../../src/commands/answer.js";
import { publicFollowupCommand } from "../../src/commands/public-followup.js";
import {
  blockCommand,
  doneCommand,
  holdCommand,
  pauseCommand,
  renewCommand,
  resumeCommand,
  mvCommand,
  READY_HELP,
  readyCommand,
  reopenCommand,
  startCommand,
  unblockCommand,
  unholdCommand,
} from "../../src/commands/state.js";
import type { TasksContext } from "../../src/context.js";
import { resolveTasksContext } from "../../src/context.js";

/**
 * A stub Fleet Tasks server: just enough of apps/tasks' HTTP API (lanes,
 * claims with a generation, typed deps, the open-lane list default) to drive
 * the backend end to end. Tests never reach a live Fleet Tasks.
 */
interface StubRow {
  id: string;
  title: string;
  body: string;
  lane: string;
  kind: string;
  repo: string | null;
  priority: string;
  owner: string;
  domain: string;
  wake_at: string | null;
  waiting_on?: string | null;
  action_type?: string | null;
  options_json: Record<string, unknown> | null;
  proof_json: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  /** apps/tasks' firstmate home: null is the main home (`main`). */
  home?: string | null;
}

/** How apps/tasks stores a home it is given: `main` (or none) is null. */
function stubHome(value: unknown): string | null {
  return typeof value === "string" && value && value !== "main" ? value : null;
}

/** Apps' isCaptainTask (policy.js). */
function isStubCaptainRow(row: StubRow): boolean {
  return (
    row.lane === "needs_you" || row.kind === "captain" || row.owner === "arjun"
  );
}

interface StubClaim {
  task_id: string;
  claimed_by: string;
  generation: string;
  lease_expires_at: string;
  /** The open call the holder waits on (apps/tasks' `paused_on`). */
  paused_on?: string | null;
}

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown> | undefined;
}

class StubFleetTasks {
  rows = new Map<string, StubRow>();
  claims = new Map<string, StubClaim>();
  deps: { task_id: string; depends_on_id: string; rel_type: string }[] = [];
  requests: Recorded[] = [];
  /** Fail every GET with a 500 while set (a server that answered a claim, then fell over). */
  failGets = false;
  /** Set failGets as soon as a claim succeeds. */
  failGetsAfterClaim = false;
  /** Set failGets as soon as a create succeeds. */
  failGetsAfterCreate = false;
  failGetsAfterEdit = false;
  /** Another writer's change, landing between a caller's read and its edit. */
  beforeEdit: ((row: StubRow) => void) | undefined;
  /** Set failGets as soon as an evidence close succeeds. */
  failGetsAfterEvidenceClose = false;
  /** Close the row on the request's own evidence, then answer 409, as when another run closed it first. */
  evidenceCloseRace = false;
  /** Send headers and part of the body, then stall. */
  stallBody = false;
  /** Fail every POST /deps with a 500 while set. */
  failDeps = false;
  /** Fail a GET of each of these ids with a 500 (one row's read falls over). */
  failGetIds = new Set<string>();
  /** The caller's role: an operator may not edit rows or move lanes. */
  role: "operator" | "superuser" = "operator";
  private server!: Server;
  private seq = 0;
  url = "";

  row(partial: Partial<StubRow> & { id: string }): StubRow {
    const row: StubRow = {
      title: `title of ${partial.id}`,
      body: "",
      lane: "ready",
      kind: "task",
      repo: null,
      priority: "p2",
      owner: "fleet",
      domain: "fleet",
      wake_at: null,
      options_json: null,
      proof_json: null,
      created_at: localNoon("2026-12-01"),
      updated_at: localNoon("2026-12-02"),
      closed_at: null,
      ...partial,
    };
    this.rows.set(row.id, row);
    return row;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) =>
      this.server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** A superuser's write to an idea that carries none of his words. */
  private ideaNeedsWords(
    row: StubRow,
    input: Record<string, unknown>,
  ): boolean {
    return (
      this.role === "superuser" &&
      row.kind === "idea" &&
      !(typeof input.captain_words === "string" && input.captain_words.trim())
    );
  }

  private blockedBy(id: string): string[] {
    return this.deps
      .filter((d) => d.task_id === id && d.rel_type === "blocks")
      .map((d) => d.depends_on_id)
      .filter((bid) => {
        const blocker = this.rows.get(bid);
        return !blocker || !["done", "dropped"].includes(blocker.lane);
      });
  }

  private redacted(claim: StubClaim | undefined) {
    if (!claim) return null;
    const { generation: _generation, ...rest } = claim;
    void _generation;
    return rest;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    this.requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body,
    });
    if (this.stallBody) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
      setTimeout(() => res.destroy(), 1000);
      return;
    }
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const fail = (status: number, error: string, message: string) =>
      send(status, { error, message });

    if (this.failGets && req.method === "GET") return fail(500, "boom", "down");
    const url = new URL(req.url ?? "/", "http://stub");
    const parts = url.pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    if (
      req.method === "GET" &&
      parts.length === 3 &&
      this.failGetIds.has(parts[2]!)
    )
      return fail(500, "boom", "down");
    if (parts[0] !== "api" || parts[1] !== "tasks")
      return fail(404, "nope", "no route");
    // Like apps/tasks after the lanes v2 cutover, a renamed lane is refused.
    const renamed: Record<string, string[]> = {
      inbox: ["intake", "noticed", "ideas"],
      active: ["running"],
      captain: ["needs_you"],
    };
    for (const named of [
      url.searchParams.get("lane"),
      body?.lane,
      body?.expected_lane,
      (body?.options_json as Record<string, unknown> | null | undefined)
        ?.wake_lane,
    ]) {
      if (typeof named === "string" && named in renamed) {
        return send(400, {
          error: "lane_renamed",
          message: `lane ${named} was renamed`,
          lane: named,
          renamed_to: renamed[named],
        });
      }
    }
    // Like Express, the static ready-list route matches the raw path only.
    if (req.method === "GET" && url.pathname === "/api/tasks/ready")
      return send(200, { tasks: [] });

    if (req.method === "GET" && parts.length === 2) {
      const lane = url.searchParams.get("lane");
      const repo = url.searchParams.get("repo");
      const home = url.searchParams.get("home");
      if (home !== null && !home.trim())
        return fail(400, "invalid_home", "home filter must not be blank");
      const tasks = [...this.rows.values()]
        .filter((t) =>
          lane ? t.lane === lane : !["done", "dropped"].includes(t.lane),
        )
        .filter((t) => !repo || t.repo === repo)
        .filter((t) => home === null || (t.home ?? null) === stubHome(home))
        .slice(0, Number(url.searchParams.get("limit") ?? 2000))
        .map((t) => ({
          ...t,
          blocked_by: this.blockedBy(t.id),
          claim: this.redacted(this.claims.get(t.id)),
        }));
      return send(200, { count: tasks.length, tasks });
    }

    if (
      req.method === "POST" &&
      (parts.length === 2 || url.pathname === "/api/tasks/blocked")
    ) {
      const input = body ?? {};
      const id = String(input.id);
      if (this.rows.has(id))
        return fail(409, "duplicate_id", `task id already exists: ${id}`);
      let lane = typeof input.lane === "string" ? input.lane : "intake";
      const captain = input.owner === "arjun" || input.kind === "captain";
      if (captain && lane === "intake") lane = "needs_you";
      if (input.wake_at && lane !== "needs_you") lane = "scheduled";
      if (input.start_active) lane = "running";
      const row = this.row({
        id,
        title: String(input.title),
        body: typeof input.body === "string" ? input.body : "",
        lane,
        kind: typeof input.kind === "string" ? input.kind : "task",
        repo: typeof input.repo === "string" ? input.repo : null,
        priority: typeof input.priority === "string" ? input.priority : "p2",
        owner: captain
          ? "arjun"
          : typeof input.owner === "string"
            ? input.owner
            : "fleet",
        domain: typeof input.domain === "string" ? input.domain : "fleet",
        wake_at: typeof input.wake_at === "string" ? input.wake_at : null,
        options_json: (input.options_json as Record<string, unknown>) ?? null,
        home: stubHome(input.home),
      });
      let claim: StubClaim | null = null;
      if (lane === "running") {
        claim = this.claim(
          id,
          String(req.headers["x-fleet-actor"] ?? "operator"),
        );
      }
      if (url.pathname === "/api/tasks/blocked") {
        for (const dep of input.initial_blockers as string[]) {
          this.deps.push({
            task_id: id,
            depends_on_id: dep,
            rel_type: "blocks",
          });
        }
      }
      if (this.failGetsAfterCreate) this.failGets = true;
      return send(201, { task: row, claim, deduped: false });
    }

    const row = this.rows.get(parts[2]);
    if (!row) return fail(404, "not_found", `task not found: ${parts[2]}`);

    if (req.method === "GET" && parts.length === 3) {
      return send(200, {
        task: row,
        claim: this.redacted(this.claims.get(row.id)),
        deps: this.deps.filter(
          (d) => d.task_id === row.id || d.depends_on_id === row.id,
        ),
        events: [],
      });
    }

    if (req.method === "POST" && parts.length === 4 && parts[3] === "edit") {
      if (this.role !== "superuser") {
        return fail(
          403,
          "edit_role",
          "only captain or superuser authority may edit a task row",
        );
      }
      const edit = { ...(body ?? {}) };
      if (this.beforeEdit) this.beforeEdit(row);
      if (edit.expected_lane && edit.expected_lane !== row.lane) {
        return fail(409, "lane_mismatch", `task ${row.id} is in ${row.lane}`);
      }
      // Apps keeps its own wake_lane through an edit that does not name it.
      const curOpts = row.options_json;
      if (
        "options_json" in edit &&
        curOpts &&
        "wake_lane" in curOpts &&
        !(edit.options_json && "wake_lane" in (edit.options_json as object))
      ) {
        edit.options_json = {
          ...((edit.options_json as object) ?? {}),
          wake_lane: curOpts.wake_lane,
        };
      }
      for (const key of [
        "title",
        "body",
        "priority",
        "repo",
        "owner",
        "options_json",
      ] as const) {
        if (key in edit)
          (row as unknown as Record<string, unknown>)[key] = edit[key];
      }
      for (const key of [
        "due_at",
        "batch_tag",
        "asked_person",
        "action_type",
      ]) {
        if (key in edit)
          (row as unknown as Record<string, unknown>)[key] = edit[key];
      }
      if ("home" in edit) row.home = stubHome(edit.home);
      if (this.failGetsAfterEdit) this.failGets = true;
      return send(200, { task: row });
    }

    const action = parts[3];
    const input = body ?? {};
    if (action === "answer") {
      if (this.role !== "superuser") {
        return fail(
          403,
          "captain_only",
          "only captain authority may answer a captain call",
        );
      }
      if (
        typeof input.captain_words !== "string" ||
        !input.captain_words.trim()
      ) {
        return fail(400, "captain_words_required", "captain_words required");
      }
      const answer = String(input.action ?? "close");
      if (answer === "defer") {
        row.lane = "scheduled";
        row.owner = "arjun";
        row.wake_at = String(input.wake_at);
      } else if (answer === "release") {
        row.lane = "ready";
        row.owner = "fleet";
        if (row.kind === "captain") row.kind = "task";
      } else {
        row.lane = "done";
        row.closed_at = localNoon("2026-12-10");
      }
      row.proof_json = {
        captain_decision: input.decision,
        captain_words: input.captain_words,
      };
      this.unpause(row.id);
      return send(200, { task: row });
    }
    if (action === "evidence-close") {
      // Apps' evidence close (policy.js assertCanCloseOnEvidence).
      if (this.role !== "superuser") {
        return fail(403, "captain_only", "captain or superuser authority");
      }
      if (["done", "dropped"].includes(row.lane)) {
        return fail(
          409,
          "already_closed",
          `task ${row.id} is already ${row.lane}`,
        );
      }
      if (!isStubCaptainRow(row) || row.kind === "idea") {
        return fail(
          409,
          "not_captain_call",
          `task ${row.id} is not an open captain call`,
        );
      }
      const evidence = (input.evidence ?? {}) as {
        kind?: unknown;
        source?: unknown;
      };
      if (
        !["recorded-answer", "mate-answer", "pr-merged"].includes(
          String(evidence.kind),
        )
      ) {
        return fail(400, "invalid_evidence_kind", "unknown evidence kind");
      }
      const source =
        typeof evidence.source === "string" ? evidence.source.trim() : "";
      if (!source) {
        return fail(
          400,
          "evidence_source_required",
          "evidence.source required",
        );
      }
      row.lane = "done";
      row.closed_at = localNoon("2026-12-10");
      row.proof_json = {
        ...(row.proof_json ?? {}),
        evidence: { kind: evidence.kind, source, recorded_by: "tester" },
      };
      if (this.evidenceCloseRace) {
        return fail(409, "already_closed", `task ${row.id} is already done`);
      }
      if (this.failGetsAfterEvidenceClose) this.failGets = true;
      return send(200, { task: row });
    }
    if (action === "lane") {
      if (this.role !== "superuser") {
        return fail(
          403,
          "gardener_only",
          "only gardener or captain role may move lanes directly",
        );
      }
      if (input.expected_lane && input.expected_lane !== row.lane) {
        return fail(409, "lane_mismatch", `task ${row.id} is in ${row.lane}`);
      }
      const lane = String(input.lane);
      // Apps' captain rule (policy.js assertCanMoveLane): a superuser moves a
      // captain call to any lane but captain only with his words.
      if (
        this.role === "superuser" &&
        isStubCaptainRow(row) &&
        lane !== "needs_you" &&
        !(typeof input.captain_words === "string" && input.captain_words.trim())
      ) {
        return fail(400, "captain_words_required", "captain_words required");
      }
      // Apps' Ideas rule (policy.js assertCanMoveLane): a superuser closes an
      // idea, or readies one he has not approved, only with his words.
      const triage = ["intake", "noticed", "ideas"];
      const unapproved =
        triage.includes(row.lane) ||
        triage.includes(String(row.options_json?.wake_lane));
      if (
        this.ideaNeedsWords(row, input) &&
        (["done", "dropped"].includes(lane) || (lane === "ready" && unapproved))
      ) {
        return fail(400, "captain_words_required", "captain_words required");
      }
      if (lane === "scheduled") {
        if (!input.wake_at && !row.wake_at)
          return fail(400, "wake_at_required", "wake_at required");
        if (input.wake_at) row.wake_at = String(input.wake_at);
      }
      if (lane === "waiting") {
        if (!row.waiting_on)
          return fail(400, "waiting_on_required", "waiting_on required");
        if (input.wake_at) row.wake_at = String(input.wake_at);
      }
      if (lane === "needs_you") {
        row.owner = "arjun";
        // Apps' default (lifecycle.js): the writer's action_type, else the
        // row's own, else a decision.
        row.action_type = String(
          input.action_type ?? row.action_type ?? "decision",
        );
      }
      // Apps resumes every claim paused on a call that leaves his lane.
      if (row.lane === "needs_you" && lane !== "needs_you") {
        this.unpause(row.id);
      }
      // Apps clears its wake_lane stamp when a row reaches ready.
      if (
        lane === "ready" &&
        row.options_json &&
        "wake_lane" in row.options_json
      ) {
        const { wake_lane: _cleared, ...rest } = row.options_json;
        void _cleared;
        row.options_json = Object.keys(rest).length > 0 ? rest : null;
      }
      row.lane = lane;
      return send(200, { task: row });
    }
    if (action === "claim") {
      const held = this.claims.get(row.id);
      if (held && Date.parse(held.lease_expires_at) <= NOW) {
        this.claims.delete(row.id);
        if (row.lane === "running") row.lane = "ready";
      } else if (held) {
        return fail(
          409,
          "already_claimed",
          `task ${row.id} is already claimed by ${held.claimed_by}`,
        );
      }
      if (row.lane !== "ready") {
        return fail(
          409,
          "not_claimable",
          `task ${row.id} is in lane ${row.lane}; only ready tasks can be claimed`,
        );
      }
      row.lane = "running";
      const claim = this.claim(
        row.id,
        String(req.headers["x-fleet-actor"] ?? "operator"),
      );
      if (this.failGetsAfterClaim) this.failGets = true;
      return send(200, { task: row, claim, idempotent: false });
    }
    if (action === "done") {
      const claim = this.claims.get(row.id);
      if (claim && input.generation !== claim.generation) {
        return fail(
          409,
          "claim_generation_mismatch",
          "matching claim generation required",
        );
      }
      if (input.expected_lane && input.expected_lane !== row.lane) {
        return fail(409, "lane_mismatch", `task ${row.id} is in ${row.lane}`);
      }
      // Apps' Ideas rule (policy.js assertCanClose): a superuser closes an
      // idea only with his words, which the close proof records.
      if (this.ideaNeedsWords(row, input)) {
        return fail(400, "captain_words_required", "captain_words required");
      }
      this.claims.delete(row.id);
      row.lane = "done";
      row.closed_at = localNoon("2026-12-10");
      row.proof_json = {
        ...((input.proof as Record<string, unknown>) ?? {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(row.kind === "idea" && typeof input.captain_words === "string"
          ? { captain_words: input.captain_words }
          : {}),
      };
      return send(200, { task: row });
    }
    if (action === "heartbeat") {
      const claim = this.claims.get(row.id);
      if (!claim)
        return fail(409, "not_claimed", `task ${row.id} has no active claim`);
      if (Date.parse(claim.lease_expires_at) <= NOW) {
        return fail(409, "lease_expired", "claim lease has expired");
      }
      if (input.generation !== claim.generation) {
        return fail(
          409,
          "claim_generation_mismatch",
          "claim generation does not match",
        );
      }
      const minutes = Number(input.lease_minutes ?? 60);
      claim.lease_expires_at = new Date(NOW + minutes * 60_000).toISOString();
      // Like apps/tasks, the heartbeat answers with the whole claim row.
      return send(200, { claim: { ...claim, session_ref: "s-1" } });
    }
    if (action === "pause" || action === "resume") {
      // Apps' assertClaimHolder and assertPauseTarget (lifecycle.js).
      const claim = this.claims.get(row.id);
      if (!claim)
        return fail(409, "not_claimed", `task ${row.id} has no active claim`);
      if (Date.parse(claim.lease_expires_at) <= NOW) {
        return fail(409, "lease_expired", "claim lease has expired");
      }
      if (input.generation !== claim.generation) {
        return fail(
          409,
          "claim_generation_mismatch",
          "claim generation does not match",
        );
      }
      if (action === "pause") {
        const target = this.rows.get(String(input.paused_on ?? ""));
        if (!target) return fail(404, "not_found", "pause target not found");
        if (target.id === row.id) {
          return fail(400, "self_pause", "a task cannot pause on itself");
        }
        if (target.lane !== "needs_you") {
          return fail(
            409,
            "not_needs_you",
            `task ${target.id} is in ${target.lane}; a claim pauses only on an open needs_you row`,
          );
        }
        if ((target.home ?? null) !== (row.home ?? null)) {
          return fail(
            409,
            "home_mismatch",
            `task ${target.id} belongs to another home`,
          );
        }
        claim.paused_on = target.id;
      } else {
        claim.paused_on = null;
      }
      return send(200, { claim: { ...claim, session_ref: "s-1" } });
    }
    if (action === "release") {
      const claim = this.claims.get(row.id);
      if (!claim)
        return fail(409, "not_claimed", `task ${row.id} has no active claim`);
      if (input.generation !== claim.generation) {
        return fail(
          409,
          "claim_generation_mismatch",
          "claim generation does not match",
        );
      }
      this.claims.delete(row.id);
      row.lane = "ready";
      return send(200, { task: row });
    }
    if (action === "deps") {
      if (this.failDeps) return fail(500, "boom", "deps down");
      const dependsOn = String(input.depends_on_id);
      if (!this.rows.has(dependsOn)) {
        return fail(
          404,
          "not_found",
          `dependency target not found: ${dependsOn}`,
        );
      }
      const relType = String(input.rel_type ?? "blocks");
      if (
        !this.deps.some(
          (d) =>
            d.task_id === row.id &&
            d.depends_on_id === dependsOn &&
            d.rel_type === relType,
        )
      ) {
        this.deps.push({
          task_id: row.id,
          depends_on_id: dependsOn,
          rel_type: relType,
        });
      }
      return send(201, { ok: true });
    }
    return fail(404, "nope", "no route");
  }

  private claim(id: string, actor: string): StubClaim {
    const claim: StubClaim = {
      task_id: id,
      claimed_by: actor,
      generation: `gen-${++this.seq}`,
      lease_expires_at: "2026-12-10T13:00:00.000Z",
    };
    this.claims.set(id, claim);
    return claim;
  }

  /** Take the pause off every claim that waits on `callId`. */
  private unpause(callId: string): void {
    for (const claim of this.claims.values()) {
      if (claim.paused_on === callId) claim.paused_on = null;
    }
  }

  /** Every write but a row edit (POST /:id/edit), which tests read apart. */
  writes(): Recorded[] {
    return this.requests.filter(
      (r) => r.method === "POST" && !r.url.endsWith("/edit"),
    );
  }
}

let stub: StubFleetTasks;
/** Pinned clock: stub leases expire at 13:00Z, so they are live at noon. */
const NOW = Date.parse("2026-12-10T12:00:00.000Z");

/** Noon local time on a date, so it reads back as that local date in any zone. */
function localNoon(date: string): string {
  return new Date(`${date}T12:00:00`).toISOString();
}

function ctxFor(
  options: { claim?: string; token?: string; leaseMinutes?: number } = {},
): TasksContext {
  const store = new FleetTasksStore({
    url: stub.url,
    actor: "tester",
    ...(options.token ? { token: options.token } : {}),
    ...(options.claim ? { claim: options.claim } : {}),
    ...(options.leaseMinutes !== undefined
      ? { leaseMinutes: options.leaseMinutes }
      : {}),
    today: () => "2026-12-10",
    now: () => NOW,
  });
  return {
    store,
    config: {
      backend: "fleet-tasks",
      path: "/nonexistent/backlog.md",
      doneKeep: 10,
      fleetTasks: { url: stub.url, timeoutMs: 5000 },
    },
  };
}

beforeEach(async () => {
  stub = new StubFleetTasks();
  await stub.start();
});

afterEach(async () => {
  await stub.stop();
});

describe("fleet-tasks read mapping", () => {
  it("maps each lane onto a state and a hold", () => {
    const today = "2026-12-10";
    const base = {
      title: "t",
      kind: "task",
      owner: "fleet",
      created_at: localNoon("2026-12-01"),
    };
    const map = (row: Record<string, unknown>) =>
      rowToTask(
        { id: "x-1", lane: "ready", ...base, ...row } as never,
        {},
        today,
      );

    expect(map({ lane: "ready" })).toMatchObject({ state: "queued" });
    expect(map({ lane: "ready" }).hold).toBeUndefined();
    expect(map({ lane: "running" }).state).toBe("in_flight");
    expect(map({ lane: "done" }).state).toBe("done");
    expect(map({ lane: "dropped" })).toMatchObject({
      state: "done",
      meta: { lane: "dropped" },
    });
    expect(map({ lane: "intake" }).hold).toEqual({
      reason: "in the Fleet Tasks intake lane, awaiting triage",
      kind: "external",
    });
    expect(map({ lane: "noticed", kind: "noticed" })).toMatchObject({
      state: "queued",
      hold: { reason: expect.stringContaining("noticed"), kind: "external" },
    });
    expect(map({ lane: "ideas", kind: "idea" })).toMatchObject({
      state: "queued",
      hold: { reason: expect.stringContaining("ideas"), kind: "external" },
    });
    // A wait is held until its follow-up; a leftover question never masks it.
    expect(
      map({
        lane: "waiting",
        waiting_on: "the carrier",
        wake_at: localNoon("2026-12-17"),
        options_json: { ask: "old question?" },
      }),
    ).toMatchObject({
      state: "queued",
      hold: {
        reason: "waiting on the carrier",
        kind: "external",
        until: "2026-12-17",
      },
      meta: { lane: "waiting", waiting_on: "the carrier" },
    });
    // Due but not yet woken, it is still held.
    expect(
      map({
        lane: "waiting",
        waiting_on: "the carrier",
        wake_at: localNoon("2026-12-09"),
        options_json: { note: "sent the claim" },
      }).hold,
    ).toEqual({ reason: "sent the claim", kind: "external" });
    expect(
      map({ lane: "waiting", owner: "arjun", waiting_on: "the bank" }).hold,
    ).toEqual({ reason: "waiting on the bank", kind: "captain" });
    expect(
      map({ lane: "needs_you", options_json: { ask: "Pay now?", note: "n" } })
        .hold,
    ).toEqual({ reason: "Pay now?", kind: "captain" });
    expect(
      map({
        lane: "scheduled",
        wake_at: localNoon("2027-01-15"),
        options_json: { note: "mid-January" },
      }).hold,
    ).toEqual({ reason: "mid-January", kind: "future", until: "2027-01-15" });
    // A captain call deferred to a date stays a captain hold.
    expect(
      map({
        lane: "scheduled",
        owner: "arjun",
        wake_at: localNoon("2027-01-15"),
      }).hold,
    ).toMatchObject({ kind: "captain", until: "2027-01-15" });
    // A wake date already reached keeps the hold (the lane still holds it).
    expect(
      map({ lane: "scheduled", wake_at: localNoon("2026-12-10") }).hold,
    ).toEqual({ reason: "scheduled", kind: "future" });
    expect(
      map({
        lane: "parked",
        options_json: { note: "vendor", hold_kind: "external" },
      }).hold,
    ).toEqual({ reason: "vendor", kind: "external" });
    expect(map({ lane: "parked" }).hold).toEqual({
      reason: "parked",
      kind: "parked",
    });
  });

  it("refuses a row in a lane it does not know, on every read and before any write", async () => {
    stub.role = "superuser";
    for (const lane of ["inbox", "active", "captain", "someday"]) {
      stub.rows.clear();
      stub.row({ id: "x-1", lane });
      const unknown = {
        code: "UNSUPPORTED",
        message: expect.stringContaining(`"x-1" in lane "${lane}"`),
      };
      for (const run of [
        () => listCommand([], ctxFor()),
        () => readyCommand([], ctxFor()),
        () => showCommand(["x-1"], ctxFor()),
        () => ctxFor().store.transition("x-1", "in_flight"),
        () => ctxFor().store.transition("x-1", "done", { note: "n" }),
        () => ctxFor().store.update("x-1", { hold: null }),
      ]) {
        await expect(run()).rejects.toMatchObject(unknown);
      }
    }
    expect(stub.writes()).toEqual([]);
  });

  it("still confirms a write when another row is in an unknown lane", async () => {
    stub.role = "superuser";
    for (const id of ["a-1", "b-1", "c-1", "d-1"]) stub.row({ id });
    stub.row({ id: "legacy-1", lane: "captain" });
    expect(await doneCommand(["a-1", "--note", "checked"], ctxFor())).toContain(
      "ok: done a-1",
    );
    expect(
      await holdCommand(["b-1", "--reason", "r", "--kind", "parked"], ctxFor()),
    ).toContain("ok: hold b-1");
    expect(await unholdCommand(["b-1"], ctxFor())).toContain("ok: unhold b-1");
    expect(await updateCommand(["b-1", "--title", "new"], ctxFor())).toContain(
      "ok: updated b-1",
    );
    const blocked = JSON.parse(
      await blockCommand(["c-1", "--by", "d-1", "--json"], ctxFor()),
    ) as { task: { blocked: boolean } };
    expect(blocked.task.blocked).toBe(true);
    // Someone else links the same blocker between this command's two reads.
    const ctx = ctxFor();
    const addDep = ctx.store.addDep.bind(ctx.store);
    ctx.store.addDep = (id, dep) => {
      stub.deps.push({
        task_id: id,
        depends_on_id: dep.id,
        rel_type: "blocks",
      });
      return addDep(id, dep);
    };
    expect(
      JSON.parse(await blockCommand(["b-1", "--by", "d-1", "--json"], ctx)),
    ).toMatchObject({
      already: true,
      task: { blocked: true, blocked_by: ["d-1"] },
    });
    // A read of the whole backlog still refuses.
    await expect(listCommand([], ctxFor())).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  it("answers another home's row as absent whatever its lane", async () => {
    stub.row({ id: "mate-1", lane: "captain", home: "secondmate" });
    const store = new FleetTasksStore({ url: stub.url, home: "main" });
    expect(await store.get("mate-1")).toBeNull();
    await expect(store.transition("mate-1", "done")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses an unknown lane in a capped read before splitting it", async () => {
    stub.row({ id: "r-1", lane: "ready" });
    stub.row({ id: "c-1", lane: "captain" });
    const store = new FleetTasksStore({ url: stub.url, listCap: 2 });
    await expect(store.list({ state: "queued" })).rejects.toThrow(
      /"c-1" in lane "captain"/,
    );
  });

  it("keeps a claim's one-time generation in the unknown-lane refusal", () => {
    expect(() =>
      rowToTask(
        { id: "x-1", title: "t", kind: "task", lane: "active" },
        { claim: { claimed_by: "tester", generation: "gen-7" } },
      ),
    ).toThrow(/gen-7/);
  });

  it("shows a renamed lane's new names", async () => {
    await expect(
      addCommand(
        ["w-1", "t", "--meta", 'options_json={"wake_lane":"captain"}'],
        ctxFor(),
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining(
        "lane_renamed: lane captain was renamed",
      ),
      suggestions: expect.arrayContaining(["Lane captain is now needs_you"]),
    });
  });

  it("maps priority, dates, links, deps, claim and Fleet columns", () => {
    const task = rowToTask(
      {
        id: "ship-1",
        title: "ship it https://github.com/o/r/pull/7",
        body: "  indented body\n  kept verbatim",
        lane: "running",
        kind: "ship",
        repo: "apps",
        priority: "p0",
        owner: "fleet",
        domain: "ecomills",
        due_at: "2026-12-31",
        options_json: null,
        proof_json: { report_path: "data/ship-1/report.md" },
        created_at: localNoon("2026-12-01"),
        updated_at: localNoon("2026-12-03"),
        closed_at: null,
      },
      {
        claim: { claimed_by: "cade", lease_expires_at: "2026-12-10T13:00:00Z" },
        deps: [
          { task_id: "ship-1", depends_on_id: "a-1", rel_type: "blocks" },
          { task_id: "ship-1", depends_on_id: "p-1", rel_type: "parent" },
          {
            task_id: "ship-1",
            depends_on_id: "d-1",
            rel_type: "discovered_from",
          },
          { task_id: "ship-1", depends_on_id: "s-1", rel_type: "supersedes" },
          { task_id: "other", depends_on_id: "ship-1", rel_type: "blocks" },
        ],
      },
      "2026-12-10",
      NOW,
    );
    expect(task).toMatchObject({
      id: "ship-1",
      state: "in_flight",
      kind: "ship",
      repo: "apps",
      priority: 0,
      created: "2026-12-01",
      updated: "2026-12-03",
      body: "  indented body\n  kept verbatim",
    });
    expect(task.closed).toBeUndefined();
    expect(task.links).toEqual([
      { kind: "pr", url: "https://github.com/o/r/pull/7" },
      { kind: "report", url: "data/ship-1/report.md" },
    ]);
    expect(task.deps).toEqual([
      { type: "blocked-by", id: "a-1" },
      { type: "parent", id: "p-1" },
      { type: "discovered-from", id: "d-1" },
    ]);
    expect(task.meta).toMatchObject({
      lane: "running",
      domain: "ecomills",
      due_at: "2026-12-31",
      claim: { claimed_by: "cade" },
    });
  });

  it("lists open and closed lanes, with blockers from blocked_by", async () => {
    stub.row({ id: "blocker-1", lane: "ready" });
    stub.row({ id: "work-1", lane: "ready", repo: "apps" });
    stub.row({ id: "triage-1", lane: "intake", kind: "noticed" });
    stub.row({
      id: "shipped-1",
      lane: "done",
      closed_at: localNoon("2026-12-09"),
    });
    stub.deps.push({
      task_id: "work-1",
      depends_on_id: "blocker-1",
      rel_type: "blocks",
    });

    const store = ctxFor().store;
    const all = (await store.list({})).items;
    expect(all.map((t) => [t.id, t.state])).toEqual([
      ["blocker-1", "queued"],
      ["work-1", "queued"],
      ["triage-1", "queued"],
      ["shipped-1", "done"],
    ]);
    // blocked_by names open blockers only, so each listed edge is marked open.
    expect(all.find((t) => t.id === "work-1")?.deps).toEqual([
      { type: "blocked-by", id: "blocker-1", open: true },
    ]);
    expect(
      (await store.list({ state: "done" })).items.map((t) => t.id),
    ).toEqual(["shipped-1"]);
    expect((await store.list({ repo: "apps" })).items.map((t) => t.id)).toEqual(
      ["work-1"],
    );
    // Only reads went out, and every one carried the actor and harness.
    expect(stub.writes()).toEqual([]);
    expect(stub.requests[0].headers["x-fleet-actor"]).toBe("tester");
    expect(stub.requests[0].headers["x-fleet-harness"]).toBe("tasks-axi");
  });

  it("derives ready and held like Fleet Tasks' own lanes", async () => {
    stub.row({ id: "blocker-1", lane: "ready" });
    stub.row({ id: "work-1", lane: "ready" });
    stub.row({ id: "triage-1", lane: "intake", kind: "noticed" });
    stub.row({
      id: "call-1",
      lane: "needs_you",
      kind: "captain",
      owner: "arjun",
    });
    stub.deps.push({
      task_id: "work-1",
      depends_on_id: "blocker-1",
      rel_type: "blocks",
    });

    const out = await readyCommand([], ctxFor());
    expect(out).toContain("blocker-1");
    expect(out).not.toContain("work-1");
    expect(out).not.toContain("triage-1");
    expect(out).not.toContain("call-1");

    const held = await listCommand(["--state", "held"], ctxFor());
    expect(held).toContain("triage-1");
    expect(held).toContain("call-1");
  });

  it("shows a row with its edges and returns null for a missing one", async () => {
    stub.row({ id: "blocker-1", lane: "ready" });
    stub.row({ id: "work-1", lane: "ready", body: "notes" });
    stub.deps.push({
      task_id: "work-1",
      depends_on_id: "blocker-1",
      rel_type: "blocks",
    });
    const store = ctxFor().store;
    expect(await store.get("missing-1")).toBeNull();
    const out = await showCommand(["work-1", "--full"], ctxFor());
    expect(out).toContain("blocked_by: blocker-1");
    expect(out).toContain("body: notes");
  });

  it("sends the bearer token only in the Authorization header", async () => {
    stub.row({ id: "work-1" });
    await ctxFor({ token: "s3cret" }).store.list({});
    expect(stub.requests[0].headers.authorization).toBe("Bearer s3cret");
    expect(stub.requests[0].url).not.toContain("s3cret");
  });
});

describe("fleet-tasks writes", () => {
  it("creates a row, links its blockers and returns the server's lane", async () => {
    stub.row({ id: "blocker-1", lane: "ready" });
    const task = await ctxFor().store.create({
      id: "new-1",
      title: "New work",
      kind: "ship",
      repo: "apps",
      priority: 1,
      body: "why",
      deps: [{ type: "blocked-by", id: "blocker-1" }],
    });
    // Operator filings land in intake, so the new row reads as held.
    expect(task).toMatchObject({
      id: "new-1",
      state: "queued",
      kind: "ship",
      priority: 1,
      hold: { kind: "external" },
      deps: [{ type: "blocked-by", id: "blocker-1" }],
    });
    const [create, dep] = stub.writes();
    expect(create.body).toEqual({
      id: "new-1",
      title: "New work",
      body: "why",
      kind: "ship",
      repo: "apps",
      priority: "p1",
    });
    expect(dep.url).toBe("/api/tasks/new-1/deps");
    expect(dep.body).toEqual({
      depends_on_id: "blocker-1",
      rel_type: "blocks",
    });
  });

  it("files a captain call with its choices through add --meta", async () => {
    const options = {
      tier: "arjun-only",
      ask: "Which host?",
      options: ["thor", "fafnir"],
      recommended: "thor",
      note: "the build box is full",
    };
    const out = await addCommand(
      [
        "call-1",
        "Pick a build host",
        "--kind",
        "captain",
        "--meta",
        `options_json=${JSON.stringify(options)}`,
        "--meta",
        "domain=ecomills",
        "--meta",
        "due_at=2026-12-20",
        "--json",
      ],
      ctxFor(),
    );
    const [create] = stub.writes();
    expect(create.body).toEqual({
      id: "call-1",
      title: "Pick a build host",
      kind: "captain",
      domain: "ecomills",
      due_at: "2026-12-20",
      options_json: options,
    });
    const parsed = JSON.parse(out) as {
      task: { hold: unknown; meta: Record<string, unknown> };
    };
    expect(parsed.task.hold).toEqual({
      reason: "Which host?",
      kind: "captain",
      until: null,
    });
    expect(parsed.task.meta).toMatchObject({
      lane: "needs_you",
      owner: "arjun",
      domain: "ecomills",
      options_json: options,
    });
  });

  it("refuses an --meta key or value it cannot send, before any write", async () => {
    await expect(
      addCommand(["x-1", "t", "--meta", "lane=ready"], ctxFor()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      addCommand(["x-1", "t", "--meta", "options_json={nope"], ctxFor()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      addCommand(
        ["x-1", "t", "--meta", "domain=fleet", "--meta", "domain=kempf"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stub.writes()).toEqual([]);
  });

  it("reads rows in full with list --json and show --json", async () => {
    stub.row({ id: "blocker-1", lane: "ready" });
    stub.row({
      id: "work-1",
      lane: "ready",
      body: "Owner: fleet",
      domain: "kempf",
    });
    stub.row({
      id: "call-1",
      lane: "needs_you",
      kind: "captain",
      owner: "arjun",
      options_json: { ask: "A or B?", options: ["A", "B"] },
    });
    stub.deps.push({
      task_id: "work-1",
      depends_on_id: "blocker-1",
      rel_type: "blocks",
    });
    const listed = JSON.parse(await listCommand(["--json"], ctxFor())) as {
      count: number;
      total: number;
      tasks: Record<string, unknown>[];
    };
    expect(listed.count).toBe(3);
    expect(listed.total).toBe(3);
    const byId = new Map(listed.tasks.map((t) => [t.id, t]));
    expect(byId.get("work-1")).toMatchObject({
      body: "Owner: fleet",
      blocked: true,
      blocked_by: ["blocker-1"],
      held: false,
      meta: { lane: "ready", domain: "kempf" },
    });
    expect(byId.get("call-1")).toMatchObject({
      held: true,
      hold: { reason: "A or B?", kind: "captain" },
      meta: { options_json: { ask: "A or B?", options: ["A", "B"] } },
    });
    const shown = JSON.parse(
      await showCommand(["work-1", "--json"], ctxFor()),
    ) as { task: Record<string, unknown> };
    expect(shown.task).toMatchObject({
      id: "work-1",
      deps: [{ type: "blocked-by", id: "blocker-1" }],
      blocked: true,
    });
  });

  it("maps holds and start onto the create body", () => {
    const base = { id: "h-1", title: "t" };
    expect(taskInputToRow({ ...base, state: "in_flight" })).toMatchObject({
      start_active: true,
    });
    expect(
      taskInputToRow({
        ...base,
        hold: { reason: "his call", kind: "captain" },
      }),
    ).toMatchObject({
      owner: "arjun",
      lane: "needs_you",
      options_json: { note: "his call", ask: "his call" },
    });
    expect(
      taskInputToRow({
        ...base,
        hold: { reason: "later", kind: "future", until: "2027-01-02" },
      }),
    ).toMatchObject({
      wake_at: new Date("2027-01-02T00:00:00").toISOString(),
      options_json: { note: "later" },
    });
    expect(
      taskInputToRow({ ...base, hold: { reason: "vendor", kind: "external" } }),
    ).toMatchObject({
      lane: "parked",
      options_json: { note: "vendor", hold_kind: "external" },
    });
    expect(taskInputToRow({ ...base, priority: 3 })).toMatchObject({
      priority: "p3",
    });
    expect(() => taskInputToRow({ ...base, priority: 4 })).toThrow(/p0-p3/);
    expect(
      taskInputToRow({
        ...base,
        links: [{ kind: "pr", url: "https://github.com/o/r/pull/1" }],
      }),
    ).toMatchObject({ title: "t https://github.com/o/r/pull/1" });
  });

  it("hints at the hold after add and at the claim after start", async () => {
    const added = await addCommand(["triage-9", "Look at this"], ctxFor());
    expect(added).toContain("tasks-axi show triage-9");
    expect(added).not.toContain("tasks-axi start triage-9");

    stub.row({ id: "work-9", lane: "ready" });
    const started = await startCommand(["work-9"], ctxFor());
    expect(started).toContain(
      "Run `tasks-axi done work-9 --pr <url>` with TASKS_AXI_FLEET_TASKS_CLAIM=gen-1 set when it ships",
    );
  });

  it("claims on start and hands the generation back once", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    const out = JSON.parse(await startCommand(["work-1", "--json"], ctxFor()));
    expect(out).toMatchObject({
      ok: true,
      action: "start",
      task: {
        state: "in_flight",
        meta: {
          lane: "running",
          claim: { claimed_by: "tester", generation: "gen-1" },
        },
      },
    });
    // Reads never carry the generation.
    const shown = await ctxFor().store.get("work-1");
    expect(shown?.meta?.claim).toMatchObject({ claimed_by: "tester" });
    expect(
      (shown?.meta?.claim as Record<string, unknown>).generation,
    ).toBeUndefined();
  });

  it("asks for the configured lease on start and on add --start only", async () => {
    stub.row({ id: "plain-1", lane: "ready" });
    await startCommand(["plain-1"], ctxFor());
    stub.row({ id: "long-1", lane: "ready" });
    await startCommand(["long-1"], ctxFor({ leaseMinutes: 1440 }));
    await addCommand(
      ["new-1", "New", "--start"],
      ctxFor({ leaseMinutes: 1440 }),
    );
    await addCommand(["new-2", "Queued"], ctxFor({ leaseMinutes: 1440 }));
    const bodies = stub.writes().map((w) => [w.url, w.body?.lease_minutes]);
    expect(bodies).toEqual([
      ["/api/tasks/plain-1/claim", undefined],
      ["/api/tasks/long-1/claim", 1440],
      ["/api/tasks", 1440],
      ["/api/tasks", undefined],
    ]);
  });

  it("renews this session's own lease through the heartbeat route", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    await startCommand(["work-1"], ctxFor());
    const before = stub.requests.length;
    const out = await renewCommand(
      ["work-1"],
      ctxFor({ claim: "gen-1", leaseMinutes: 1440 }),
    );
    expect(out).toContain(
      "ok: renew work-1 -> lease until 2026-12-11T12:00:00.000Z",
    );
    // The generation is printed once, at start, and never again.
    expect(out).not.toContain("gen-1");
    // The heartbeat's receipt is the result: renew makes no other request.
    expect(
      stub.requests.slice(before).map((r) => [r.method, r.url, r.body]),
    ).toEqual([
      [
        "POST",
        "/api/tasks/work-1/heartbeat",
        { generation: "gen-1", lease_minutes: 1440 },
      ],
    ]);
    stub.failGets = true;
    const json = JSON.parse(
      await renewCommand(["work-1", "--json"], ctxFor({ claim: "gen-1" })),
    );
    expect(json).toMatchObject({
      ok: true,
      action: "renew",
      id: "work-1",
      claim: { claimed_by: "tester", lease_expires_at: expect.any(String) },
    });
    expect(json.claim.generation).toBeUndefined();
    expect(json.claim.session_ref).toBeUndefined();
    expect(stub.writes().at(-1)?.body).toEqual({ generation: "gen-1" });
  });

  it("refuses a renew with no generation, or a lapsed or stale one", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    await startCommand(["work-1"], ctxFor());
    const writes = stub.writes().length;
    await expect(renewCommand(["work-1"], ctxFor())).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(stub.writes().length).toBe(writes);
    await expect(
      renewCommand(["work-1"], ctxFor({ claim: "gen-old" })),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("claim_generation_mismatch"),
    });
    (stub.claims.get("work-1") as StubClaim).lease_expires_at =
      "2026-12-10T11:00:00.000Z";
    await expect(
      renewCommand(["work-1"], ctxFor({ claim: "gen-1" })),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("lease_expired"),
    });
  });

  it("pauses this session's own claim on an open call, and resumes it", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    stub.row({ id: "call-1", lane: "needs_you", kind: "captain" });
    await startCommand(["work-1"], ctxFor());
    const before = stub.requests.length;
    const out = await pauseCommand(
      ["work-1", "--on", "call-1"],
      ctxFor({ claim: "gen-1" }),
    );
    expect(out).toContain("ok: pause work-1 -> paused on call-1");
    expect(out).not.toContain("gen-1");
    // One read for the no-op signal, then the pause, whose own receipt is
    // the result.
    expect(
      stub.requests.slice(before).map((r) => [r.method, r.url, r.body]),
    ).toEqual([
      ["GET", "/api/tasks/work-1", undefined],
      [
        "POST",
        "/api/tasks/work-1/pause",
        { paused_on: "call-1", generation: "gen-1" },
      ],
    ]);
    expect(stub.claims.get("work-1")?.paused_on).toBe("call-1");
    // The same pause again changes nothing and says so.
    const again = await pauseCommand(
      ["work-1", "--on", "call-1"],
      ctxFor({ claim: "gen-1" }),
    );
    expect(again).toContain("ok: pause work-1 already paused on call-1");
    expect(again).toContain("already: true");
    // While reads fail the pause still lands; only the no-op signal is lost.
    stub.failGets = true;
    expect(
      await pauseCommand(
        ["work-1", "--on", "call-1"],
        ctxFor({ claim: "gen-1" }),
      ),
    ).toContain("ok: pause work-1 -> paused on call-1");
    stub.failGets = false;

    // A paused claim still renews: the lease runs while its holder waits.
    await renewCommand(["work-1"], ctxFor({ claim: "gen-1" }));
    expect(stub.claims.get("work-1")?.paused_on).toBe("call-1");

    // The paused state shows wherever the claim does.
    const shown = await showCommand(["work-1"], ctxFor());
    expect(shown).toContain("state: in_flight");
    expect(shown).toContain("paused_on: call-1");
    const shownJson = JSON.parse(
      await showCommand(["work-1", "--json"], ctxFor()),
    );
    expect(shownJson.task.meta.claim.paused_on).toBe("call-1");
    const listed = await listCommand(
      ["--state", "in_flight", "--fields", "paused_on"],
      ctxFor(),
    );
    expect(listed).toContain("paused_on");
    expect(listed).toContain("call-1");

    const json = JSON.parse(
      await resumeCommand(["work-1", "--json"], ctxFor({ claim: "gen-1" })),
    );
    expect(json).toMatchObject({
      ok: true,
      action: "resume",
      id: "work-1",
      claim: { claimed_by: "tester", paused_on: null },
    });
    expect(json.claim.generation).toBeUndefined();
    expect(json.claim.session_ref).toBeUndefined();
    expect(stub.writes().at(-1)?.body).toEqual({ generation: "gen-1" });
    // An unpaused task's detail carries no paused_on line.
    expect(await showCommand(["work-1"], ctxFor())).not.toContain("paused_on");
    expect(json.already).toBeUndefined();
    // A second resume changes nothing and says so.
    const second = await resumeCommand(["work-1"], ctxFor({ claim: "gen-1" }));
    expect(second).toContain("ok: resume work-1 already active");
    expect(second).toContain("already: true");
    // While reads fail a resume still reaches the store.
    await pauseCommand(
      ["work-1", "--on", "call-1"],
      ctxFor({ claim: "gen-1" }),
    );
    stub.failGets = true;
    expect(
      await resumeCommand(["work-1"], ctxFor({ claim: "gen-1" })),
    ).toContain("ok: resume work-1 -> active");
    stub.failGets = false;
    expect(stub.claims.get("work-1")?.paused_on).toBeNull();
  });

  it("shows no pause on a claim whose lease lapsed", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    stub.row({ id: "call-1", lane: "needs_you", kind: "captain" });
    await startCommand(["work-1"], ctxFor());
    await pauseCommand(
      ["work-1", "--on", "call-1"],
      ctxFor({ claim: "gen-1" }),
    );
    // The holder died: the lease lapsed and the store has not reaped it yet.
    (stub.claims.get("work-1") as StubClaim).lease_expires_at =
      "2026-12-10T11:00:00.000Z";
    const shown = await showCommand(["work-1"], ctxFor());
    expect(shown).toContain("state: queued");
    expect(shown).not.toContain("paused_on");
    const listed = await listCommand(
      ["--state", "queued", "--fields", "paused_on"],
      ctxFor(),
    );
    expect(listed).toMatch(/work-1,queued,.*,"?-"?$/m);
  });

  it("refuses a pause or resume the store would not take", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    stub.row({ id: "call-1", lane: "needs_you", kind: "captain" });
    stub.row({ id: "queued-1", lane: "ready" });
    stub.row({
      id: "far-call",
      lane: "needs_you",
      kind: "captain",
      home: "mate-1",
    });
    await startCommand(["work-1"], ctxFor());
    const writes = stub.writes().length;
    // No generation, no call, or the task itself: refused before any request.
    await expect(
      pauseCommand(["work-1", "--on", "call-1"], ctxFor()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(resumeCommand(["work-1"], ctxFor())).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(
      pauseCommand(["work-1"], ctxFor({ claim: "gen-1" })),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      pauseCommand(["work-1", "--on", "work-1"], ctxFor({ claim: "gen-1" })),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stub.writes().length).toBe(writes);
    // The store refuses a stale generation, and a target that is not an open
    // call in the claimed row's own home.
    await expect(
      pauseCommand(["work-1", "--on", "call-1"], ctxFor({ claim: "gen-old" })),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("claim_generation_mismatch"),
    });
    await expect(
      pauseCommand(["work-1", "--on", "queued-1"], ctxFor({ claim: "gen-1" })),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("not_needs_you"),
    });
    await expect(
      pauseCommand(["work-1", "--on", "far-call"], ctxFor({ claim: "gen-1" })),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("home_mismatch"),
    });
    expect(stub.claims.get("work-1")?.paused_on ?? null).toBeNull();
  });

  it("shows a claim the store resumed when the call was answered", async () => {
    stub.role = "superuser";
    stub.row({ id: "work-1", lane: "ready" });
    stub.row({ id: "call-1", lane: "needs_you", kind: "captain" });
    await startCommand(["work-1"], ctxFor());
    await pauseCommand(
      ["work-1", "--on", "call-1"],
      ctxFor({ claim: "gen-1" }),
    );
    const words = join(mkdtempSync(join(tmpdir(), "pause-")), "words");
    writeFileSync(words, "go with A\n");
    await answerCommand(
      ["call-1", "--words-file", words, "--decision", "A"],
      ctxFor(),
    );
    const shown = JSON.parse(await showCommand(["work-1", "--json"], ctxFor()));
    expect(shown.task.state).toBe("in_flight");
    expect(shown.task.meta.claim.paused_on).toBeNull();
  });

  it("keeps the generation when the server fails right after the claim", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    stub.failGetsAfterClaim = true;
    const out = await startCommand(["work-1"], ctxFor());
    expect(stub.failGets).toBe(true);
    expect(out).toContain("ok: start work-1 -> In flight (claim gen-1)");

    stub.failGets = false;
    stub.failGetsAfterClaim = false;
    stub.row({ id: "blocker-1", lane: "ready" });
    stub.failGetsAfterCreate = true;
    const added = JSON.parse(
      await addCommand(
        ["new-1", "New", "--start", "--blocked-by", "blocker-1", "--json"],
        ctxFor(),
      ),
    );
    expect(stub.failGets).toBe(true);
    expect(added.task.meta.claim.generation).toMatch(/^gen-/);
    expect(added.task.deps).toEqual([{ type: "blocked-by", id: "blocker-1" }]);
  });

  it("treats an expired lease as queued, ready and reclaimable", async () => {
    stub.row({ id: "stale-1", lane: "running" });
    stub.claims.set("stale-1", {
      task_id: "stale-1",
      claimed_by: "gone",
      generation: "gen-old",
      lease_expires_at: "2026-12-10T11:00:00.000Z",
    });
    const ctx = ctxFor();
    expect((await ctx.store.get("stale-1"))?.state).toBe("queued");
    expect(await readyCommand([], ctx)).toContain("stale-1");
    const started = JSON.parse(await startCommand(["stale-1", "--json"], ctx));
    expect(started.already).toBeUndefined();
    expect(started.task.meta.claim).toMatchObject({
      claimed_by: "tester",
      generation: "gen-1",
    });
    expect(stub.writes().map((w) => w.url)).toEqual([
      "/api/tasks/stale-1/claim",
    ]);
  });

  it("lets the server refuse a live lease another worker holds", async () => {
    stub.row({ id: "theirs-1", lane: "running" });
    stub.claims.set("theirs-1", {
      task_id: "theirs-1",
      claimed_by: "someone-else",
      generation: "gen-theirs",
      lease_expires_at: "2026-12-10T13:00:00.000Z",
    });
    await expect(startCommand(["theirs-1"], ctxFor())).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("already claimed by someone-else"),
    });

    // This actor's own live lease is an idempotent `already`, with no write.
    stub.row({ id: "mine-1", lane: "ready" });
    await startCommand(["mine-1"], ctxFor());
    const writes = stub.writes().length;
    const again = JSON.parse(
      await startCommand(["mine-1", "--json"], ctxFor()),
    );
    expect(again.already).toBe(true);
    expect(stub.writes().length).toBe(writes);
  });

  it("refuses to start a row the server will not claim", async () => {
    stub.row({ id: "triage-1", lane: "intake" });
    await expect(startCommand(["triage-1"], ctxFor())).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("only ready tasks can be claimed"),
    });
  });

  it("closes a claimed row with its generation and proof", async () => {
    stub.row({ id: "work-1", lane: "ready", kind: "ship" });
    const started = JSON.parse(
      await startCommand(["work-1", "--json"], ctxFor()),
    );
    const generation = started.task.meta.claim.generation as string;
    await expect(
      doneCommand(
        ["work-1", "--pr", "https://github.com/o/r/pull/9"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const args = [
      "work-1",
      "--pr",
      "https://github.com/o/r/pull/9",
      "--note",
      "landed",
    ];
    const out = await doneCommand(args, ctxFor({ claim: generation }));
    expect(out).toContain("ok: done work-1 -> Done");
    const done = stub.writes().at(-1)!;
    expect(done.url).toBe("/api/tasks/work-1/done");
    expect(done.body).toEqual({
      expected_lane: "running",
      proof: { pr_url: "https://github.com/o/r/pull/9" },
      reason: "landed",
      generation,
    });
    expect((await ctxFor().store.get("work-1"))?.links).toContainEqual({
      kind: "pr",
      url: "https://github.com/o/r/pull/9",
    });

    // A retry with the same proof is idempotent; a new proof is refused.
    const writes = stub.writes().length;
    expect(await doneCommand(args, ctxFor())).toContain("already");
    await expect(
      doneCommand(
        ["work-1", "--pr", "https://github.com/o/r/pull/10"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(stub.writes().length).toBe(writes);
  });

  it("matches a retried close against the stored proof, not the prose", async () => {
    stub.row({
      id: "closed-1",
      lane: "done",
      title: "Ship it https://github.com/o/r/pull/3",
      body: "landed",
      proof_json: { pr_url: "https://github.com/o/r/pull/4", reason: "merged" },
    });
    for (const args of [
      ["closed-1", "--pr", "https://github.com/o/r/pull/3"],
      ["closed-1", "--note", "landed"],
    ]) {
      await expect(doneCommand(args, ctxFor())).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    }
    expect(
      await doneCommand(
        [
          "closed-1",
          "--pr",
          "https://github.com/o/r/pull/4",
          "--note",
          "merged",
        ],
        ctxFor(),
      ),
    ).toContain("already");
    expect(stub.writes()).toEqual([]);
  });

  it("refuses a malformed --pr before the permanent close", async () => {
    stub.row({ id: "ship-1", lane: "ready", kind: "ship" });
    await expect(
      doneCommand(["ship-1", "--pr", "123"], ctxFor()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stub.writes()).toEqual([]);
  });

  it("releases a claim on reopen and refuses to reopen a closed row", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    const line = await startCommand(["work-1"], ctxFor());
    expect(line).toContain("ok: start work-1 -> In flight (claim gen-1)");
    const generation = /\(claim ([^)]+)\)/.exec(line)?.[1];
    expect(generation).toBeDefined();
    const out = await reopenCommand(["work-1"], ctxFor({ claim: generation }));
    expect(out).toContain("ok: reopen work-1 -> Queued");
    expect(stub.rows.get("work-1")?.lane).toBe("ready");

    stub.row({ id: "shipped-1", lane: "done" });
    const before = stub.writes().length;
    await expect(reopenCommand(["shipped-1"], ctxFor())).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(stub.writes().length).toBe(before);
  });

  it("names the created row and its missing edges when linking fails", async () => {
    stub.row({ id: "blocker-1" });
    stub.failDeps = true;
    await expect(
      ctxFor().store.create({
        id: "new-1",
        title: "New",
        deps: [{ type: "blocked-by", id: "blocker-1" }],
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining(
        'Created "new-1" but could not link blocker-1',
      ),
      suggestions: [
        "Run `tasks-axi block new-1 --by blocker-1 --backend fleet-tasks`",
      ],
    });
    expect(stub.rows.has("new-1")).toBe(true);

    // A started row's one-time generation survives the partial failure.
    await expect(
      addCommand(
        ["new-2", "New", "--start", "--blocked-by", "blocker-1"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(
        /^Created "new-2" \(claim gen-\d+\) but could not link blocker-1/,
      ),
    });
  });

  it("reads and claims a row whose id is the ready route's name", async () => {
    stub.row({ id: "ready", lane: "ready", title: "Named ready" });
    const ctx = ctxFor();
    expect((await ctx.store.get("ready"))?.title).toBe("Named ready");
    const started = JSON.parse(await startCommand(["ready", "--json"], ctx));
    expect(started.task.meta.claim.generation).toMatch(/^gen-/);
  });

  it("adds a dependency once", async () => {
    stub.row({ id: "a-1" });
    stub.row({ id: "b-1" });
    const store = ctxFor().store;
    expect(await store.addDep("a-1", { type: "blocked-by", id: "b-1" })).toBe(
      true,
    );
    expect(await store.addDep("a-1", { type: "blocked-by", id: "b-1" })).toBe(
      false,
    );
    expect(stub.deps).toEqual([
      { task_id: "a-1", depends_on_id: "b-1", rel_type: "blocks" },
    ]);
  });

  it("refuses verbs the API has no route for, before any write", async () => {
    stub.row({ id: "a-1" });
    stub.row({ id: "b-1" });
    stub.deps.push({
      task_id: "a-1",
      depends_on_id: "b-1",
      rel_type: "blocks",
    });
    const ctx = ctxFor();
    const refusals = [
      () => unblockCommand(["a-1", "--by", "b-1"], ctx),
      () => rmCommand(["a-1"], ctx),
      () => mvCommand(["a-1", "--to", "/nonexistent/other.md"], ctx),
      () => ctx.store.update("a-1", { kind: "ship" }),
      () => publicFollowupCommand(["list"], ctx),
    ];
    for (const run of refusals) {
      await expect(run()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    }
    expect(stub.writes()).toEqual([]);
  });
});

describe("fleet-tasks edits and holds", () => {
  it("leaves edits and lane moves to the server's role", async () => {
    stub.row({ id: "a-1" });
    const ctx = ctxFor();
    await expect(
      holdCommand(["a-1", "--reason", "wait", "--kind", "parked"], ctx),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      updateCommand(["a-1", "--title", "new"], ctx),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(stub.rows.get("a-1")?.lane).toBe("ready");
  });

  it("edits fields and columns through the edit route", async () => {
    stub.role = "superuser";
    const seeded = stub.row({ id: "a-1", body: "old", priority: "p2" });
    (seeded as unknown as Record<string, unknown>).batch_tag = "b1";
    const out = JSON.parse(
      await updateCommand(
        [
          "a-1",
          "--title",
          "renamed",
          "--body",
          "Owner: fleet",
          "--priority",
          "1",
          "--repo",
          "apps",
          "--meta",
          "due_at=2026-12-20",
          "--meta",
          "batch_tag=",
          "--meta",
          'options_json={"ask":"A?"}',
          "--json",
        ],
        ctxFor(),
      ),
    ) as { changed: string[]; task: { title: string; body: string } };
    const [edit] = stub.requests.filter(
      (r) => r.method === "POST" && r.url.endsWith("/edit"),
    );
    expect(edit.url).toBe("/api/tasks/a-1/edit");
    expect(edit.body).toEqual({
      title: "renamed",
      body: "Owner: fleet",
      repo: "apps",
      priority: "p1",
      due_at: "2026-12-20",
      batch_tag: null,
      options_json: { ask: "A?" },
    });
    expect(out.changed).toEqual(["title", "body", "repo", "priority", "meta"]);
    expect(out.task).toMatchObject({ title: "renamed", body: "Owner: fleet" });
  });

  it("is idempotent when an edit changes nothing", async () => {
    stub.role = "superuser";
    stub.row({ id: "a-1", title: "same" });
    const out = await updateCommand(["a-1", "--title", "same"], ctxFor());
    expect(out).toContain("already");
    expect(stub.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("holds a row by moving its lane, after recording the reason", async () => {
    stub.role = "superuser";
    stub.row({ id: "a-1", options_json: { ask: "kept" } });
    stub.row({ id: "b-1" });
    stub.row({ id: "c-1" });
    await holdCommand(
      ["a-1", "--reason", "wait for B", "--kind", "parked"],
      ctxFor(),
    );
    await holdCommand(
      [
        "b-1",
        "--reason",
        "vendor",
        "--kind",
        "external",
        "--until",
        "2026-12-20",
      ],
      ctxFor(),
    );
    await holdCommand(
      ["c-1", "--reason", "his call", "--kind", "captain"],
      ctxFor(),
    );
    const moves = stub.writes().map((r) => [r.url, r.body]);
    expect(moves).toEqual([
      [
        "/api/tasks/a-1/lane",
        { lane: "parked", expected_lane: "ready", reason: "wait for B" },
      ],
      [
        "/api/tasks/b-1/lane",
        {
          lane: "scheduled",
          expected_lane: "ready",
          reason: "vendor",
          wake_at: new Date("2026-12-20T00:00:00").toISOString(),
        },
      ],
      [
        "/api/tasks/c-1/lane",
        { lane: "needs_you", expected_lane: "ready", reason: "his call" },
      ],
    ]);
    const edits = stub.requests
      .filter((r) => r.method === "POST" && r.url.endsWith("/edit"))
      .map((r) => r.body);
    expect(edits).toEqual([
      { options_json: { ask: "kept", note: "wait for B" } },
      { options_json: { note: "vendor", hold_kind: "external" } },
      { options_json: { note: "his call", ask: "his call" }, owner: "arjun" },
    ]);
    const store = ctxFor().store;
    // The new note, not the leftover question, is the hold's reason.
    expect((await store.get("a-1"))?.hold).toEqual({
      reason: "wait for B",
      kind: "parked",
    });
    expect((await store.get("b-1"))?.hold).toEqual({
      reason: "vendor",
      kind: "external",
      until: "2026-12-20",
    });
    expect((await store.get("c-1"))?.hold).toEqual({
      reason: "his call",
      kind: "captain",
    });
  });

  it("re-dates a wait in place, and parks it once no date is given", async () => {
    stub.role = "superuser";
    const hold = (id: string, ...extra: string[]) =>
      holdCommand(
        [id, "--reason", "claim filed", "--kind", "external", ...extra],
        ctxFor(),
      );
    stub.row({
      id: "w-1",
      lane: "waiting",
      waiting_on: "the carrier",
      wake_at: localNoon("2026-12-12"),
    });
    // Woken to ready, the row still names whom it waits on.
    stub.row({ id: "w-2", lane: "ready", waiting_on: "the carrier" });
    stub.row({ id: "w-3", lane: "ready", waiting_on: "the carrier" });
    await hold("w-1", "--until", "2026-12-20");
    await hold("w-2", "--until", "2026-12-20");
    // The server pushes a wait's past date a week out; scheduled wakes on it.
    await hold("w-3", "--until", "2026-12-10");
    const store = ctxFor().store;
    for (const id of ["w-1", "w-2"]) {
      const task = await store.get(id);
      expect(task?.meta?.lane).toBe("waiting");
      expect(task?.hold).toEqual({
        reason: "claim filed",
        kind: "external",
        until: "2026-12-20",
      });
    }
    expect(stub.rows.get("w-3")?.lane).toBe("scheduled");

    // Overdue, the wait shows no date, yet an undated hold still parks it.
    stub.rows.get("w-1")!.wake_at = localNoon("2026-12-09");
    await hold("w-1");
    expect(stub.rows.get("w-1")?.lane).toBe("parked");

    // Parked by someone else after the read, it keeps that hold's reason.
    stub.row({ id: "w-4", lane: "ready", waiting_on: "the carrier" });
    stub.beforeEdit = (row) => {
      row.lane = "parked";
      row.options_json = { note: "load", hold_kind: "load" };
    };
    await expect(hold("w-4", "--until", "2026-12-20")).rejects.toThrow(
      /parked/,
    );
    stub.beforeEdit = undefined;
    expect((await store.get("w-4"))?.hold?.reason).toBe("load");
    await unholdCommand(["w-2"], ctxFor());
    expect(stub.rows.get("w-2")?.lane).toBe("ready");
  });

  it("brings a waiting captain call back, and leaves its answer to him", async () => {
    stub.role = "superuser";
    stub.row({
      id: "w-1",
      lane: "waiting",
      owner: "arjun",
      waiting_on: "the bank",
      wake_at: localNoon("2026-12-09"),
      options_json: { ask: "A or B?" },
    });
    await expect(unholdCommand(["w-1"], ctxFor())).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    await holdCommand(
      ["w-1", "--reason", "A or B?", "--kind", "captain"],
      ctxFor(),
    );
    expect(stub.rows.get("w-1")?.lane).toBe("needs_you");
  });

  it("keeps an intake hold at the front door and brings a triaged one back to its shelf", async () => {
    stub.role = "superuser";
    const reason = "intake: waits for the Monday triage, call: pick one";
    const hold = (id: string, ...extra: string[]) =>
      holdCommand(
        [id, "--reason", reason, "--kind", "external", ...extra],
        ctxFor(),
      );
    stub.row({ id: "a-1", lane: "intake", kind: "idea" });
    await hold("a-1");
    expect(
      stub.requests
        .filter((r) => r.method === "POST")
        .map((r) => [r.url, r.body]),
    ).toEqual([
      // One write: the store checks the lane and records the note together.
      [
        "/api/tasks/a-1/edit",
        { options_json: { note: reason }, expected_lane: "intake" },
      ],
    ]);
    const again = await hold("a-1");
    expect(again).toContain("already held");

    // A row already triaged goes back to the shelf that holds its kind.
    stub.row({ id: "b-1", lane: "ready", kind: "noticed" });
    stub.row({
      id: "c-1",
      lane: "parked",
      kind: "idea",
      options_json: { note: reason, hold_kind: "external" },
    });
    stub.row({ id: "g-1", lane: "ready" });
    stub.row({ id: "h-1", lane: "ideas", kind: "idea" });
    for (const id of ["b-1", "c-1", "g-1", "h-1"]) await hold(id);
    const store = ctxFor().store;
    for (const [id, lane] of [
      ["a-1", "intake"],
      ["b-1", "noticed"],
      ["c-1", "ideas"],
      ["g-1", "intake"],
      ["h-1", "ideas"],
    ]) {
      const task = await store.get(id);
      expect(task?.meta?.lane).toBe(lane);
      expect(task?.hold).toEqual({ reason, kind: "external" });
      expect(await hold(id)).toContain("already held");
    }

    // A vendor hold that lands after the read keeps its lane and its reason.
    stub.row({ id: "f-1", lane: "intake", kind: "idea" });
    stub.beforeEdit = (row) => {
      row.lane = "scheduled";
      row.options_json = { note: "vendor", hold_kind: "external" };
    };
    await expect(hold("f-1")).rejects.toThrow(/scheduled/);
    stub.beforeEdit = undefined;
    expect((await store.get("f-1"))?.hold?.reason).toBe("vendor");

    // Only the undated intake hold belongs there.
    stub.row({ id: "d-1", lane: "intake", kind: "noticed" });
    stub.row({ id: "e-1", lane: "intake", kind: "noticed" });
    await hold("d-1", "--until", "2099-01-01");
    await holdCommand(
      ["e-1", "--reason", "waits on the vendor", "--kind", "external"],
      ctxFor(),
    );
    expect((await store.get("d-1"))?.meta?.lane).toBe("scheduled");
    expect((await store.get("e-1"))?.meta?.lane).toBe("parked");
  });

  it("unholds a parked or intake row into ready, dropping the hold note", async () => {
    stub.role = "superuser";
    stub.row({
      id: "a-1",
      lane: "parked",
      options_json: { note: "wait", hold_kind: "load" },
    });
    stub.row({ id: "n-1", lane: "intake", kind: "noticed" });
    // A row parked out of intake carries Apps' wake_lane stamp.
    stub.row({
      id: "w-1",
      lane: "parked",
      options_json: { note: "later", wake_lane: "intake" },
    });
    await unholdCommand(["a-1"], ctxFor());
    await unholdCommand(["n-1"], ctxFor());
    await unholdCommand(["w-1"], ctxFor());
    expect(stub.rows.get("a-1")).toMatchObject({
      lane: "ready",
      options_json: null,
    });
    // The edit after the move must not put back the stamp Apps cleared.
    expect(stub.rows.get("w-1")).toMatchObject({
      lane: "ready",
      options_json: null,
    });
    expect(stub.rows.get("n-1")?.lane).toBe("ready");
    expect(stub.writes().map((r) => r.body)).toEqual([
      { lane: "ready", expected_lane: "parked", reason: "unhold" },
      { lane: "ready", expected_lane: "intake", reason: "unhold" },
      { lane: "ready", expected_lane: "parked", reason: "unhold" },
    ]);
  });

  it("keeps a dated parked hold parked, and an undated future hold future", async () => {
    stub.role = "superuser";
    stub.row({ id: "p-1" });
    stub.row({ id: "f-1" });
    await holdCommand(
      ["p-1", "--reason", "r", "--kind", "parked", "--until", "2026-12-20"],
      ctxFor(),
    );
    await holdCommand(["f-1", "--reason", "r", "--kind", "future"], ctxFor());
    const store = ctxFor().store;
    expect((await store.get("p-1"))?.hold?.kind).toBe("parked");
    expect((await store.get("f-1"))?.hold?.kind).toBe("future");
  });

  it("keeps an empty options_json distinct from null", async () => {
    stub.role = "superuser";
    stub.row({ id: "e-1", options_json: null });
    await updateCommand(["e-1", "--meta", "options_json={}"], ctxFor());
    const edits = stub.requests
      .filter((r) => r.method === "POST" && r.url.endsWith("/edit"))
      .map((r) => r.body);
    expect(edits).toEqual([{ options_json: {} }]);
  });

  it("sees no change in options_json whose keys come back reordered", async () => {
    stub.role = "superuser";
    stub.row({
      id: "o-1",
      lane: "needs_you",
      kind: "captain",
      owner: "arjun",
      options_json: { options: ["A", "B"], ask: "A or B?" },
    });
    await updateCommand(
      ["o-1", "--meta", 'options_json={"ask":"A or B?","options":["A","B"]}'],
      ctxFor(),
    );
    expect(
      stub.requests.filter(
        (r) => r.method === "POST" && r.url.endsWith("/edit"),
      ),
    ).toEqual([]);
  });

  it("refuses to hold or unhold a captain call, before any write", async () => {
    stub.role = "superuser";
    stub.row({
      id: "call-1",
      lane: "needs_you",
      kind: "captain",
      owner: "arjun",
    });
    stub.row({
      id: "later-1",
      lane: "scheduled",
      owner: "arjun",
      wake_at: localNoon("2026-12-20"),
    });
    for (const run of [
      () => unholdCommand(["call-1"], ctxFor()),
      () =>
        holdCommand(["call-1", "--reason", "x", "--kind", "parked"], ctxFor()),
      () => unholdCommand(["later-1"], ctxFor()),
      () =>
        holdCommand(
          [
            "call-1",
            "--reason",
            "x",
            "--kind",
            "captain",
            "--until",
            "2026-12-20",
          ],
          ctxFor(),
        ),
      () => doneCommand(["call-1", "--note", "closed"], ctxFor()),
      // A deferred call comes back early only as a live captain call: lifting,
      // re-kinding or re-dating it is still his answer.
      () =>
        holdCommand(["later-1", "--reason", "x", "--kind", "parked"], ctxFor()),
      () =>
        holdCommand(
          [
            "later-1",
            "--reason",
            "x",
            "--kind",
            "future",
            "--until",
            "2027-01-05",
          ],
          ctxFor(),
        ),
      () =>
        holdCommand(
          [
            "later-1",
            "--reason",
            "x",
            "--kind",
            "captain",
            "--until",
            "2027-01-05",
          ],
          ctxFor(),
        ),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    }
    expect(stub.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("brings a deferred captain call back before its date, without his words", async () => {
    stub.role = "superuser";
    stub.row({
      id: "later-1",
      lane: "scheduled",
      kind: "captain",
      owner: "arjun",
      wake_at: localNoon("2026-12-20"),
      options_json: { ask: "A or B?", options: ["A", "B"] },
    });
    const out = await holdCommand(
      ["later-1", "--reason", "captain call", "--kind", "captain"],
      ctxFor(),
    );
    expect(out).toContain("ok: hold later-1");
    // One lane move into needs_you: no wake date and no captain words.
    expect(stub.writes().map((r) => [r.url, r.body])).toEqual([
      [
        "/api/tasks/later-1/lane",
        {
          lane: "needs_you",
          expected_lane: "scheduled",
          reason: "captain call",
        },
      ],
    ]);
    const row = stub.rows.get("later-1");
    expect(row?.lane).toBe("needs_you");
    expect(row?.owner).toBe("arjun");
    // As on a live call, the hold's reason becomes the question; firstmate
    // writes its own options_json right after.
    expect(row?.options_json).toEqual({
      ask: "captain call",
      note: "captain call",
      options: ["A", "B"],
    });
    expect((await ctxFor().store.get("later-1"))?.hold).toEqual({
      reason: "captain call",
      kind: "captain",
    });
  });

  it("brings back a deferred captain call whose date has passed but has not woken", async () => {
    stub.role = "superuser";
    stub.row({
      id: "later-1",
      lane: "scheduled",
      owner: "arjun",
      wake_at: localNoon("2026-12-09"),
      options_json: { ask: "A or B?" },
    });
    await holdCommand(
      ["later-1", "--reason", "captain call", "--kind", "captain"],
      ctxFor(),
    );
    expect(stub.rows.get("later-1")?.lane).toBe("needs_you");
  });

  it("brings back a woken-date call even when its shown hold matches", async () => {
    stub.role = "superuser";
    // A passed wake date reads as no date, so this deferred call shows the
    // same hold as the request; the row still has to move.
    stub.row({
      id: "later-1",
      lane: "scheduled",
      owner: "arjun",
      wake_at: localNoon("2026-12-09"),
      options_json: { ask: "A or B?", note: "A or B?" },
    });
    const moved = JSON.parse(
      await holdCommand(
        ["later-1", "--reason", "A or B?", "--kind", "captain", "--json"],
        ctxFor(),
      ),
    ) as { already?: boolean };
    expect(moved.already).toBeUndefined();
    expect(stub.rows.get("later-1")?.lane).toBe("needs_you");
  });

  it("answers already, with no write, for a hold equal to the one shown", async () => {
    stub.role = "superuser";
    // A live call's own note survives a replay of its shown hold.
    stub.row({
      id: "call-1",
      lane: "needs_you",
      owner: "arjun",
      options_json: { ask: "A or B?", note: "Keep the original quote" },
    });
    stub.row({ id: "intake-1", lane: "intake" });
    // An overdue non-captain row stays on the scheduled wake path.
    stub.row({
      id: "overdue-1",
      lane: "scheduled",
      wake_at: localNoon("2026-12-09"),
      options_json: { note: "after the sale" },
    });
    stub.row({
      id: "later-1",
      lane: "scheduled",
      owner: "arjun",
      wake_at: localNoon("2026-12-20"),
      options_json: { ask: "A or B?" },
    });
    stub.row({
      id: "parked-call",
      lane: "parked",
      owner: "arjun",
      options_json: { ask: "Which vendor?" },
    });
    stub.row({
      id: "soon-1",
      lane: "scheduled",
      wake_at: localNoon("2026-12-20"),
      options_json: { note: "after the sale" },
    });
    for (const args of [
      [
        "later-1",
        "--reason",
        "A or B?",
        "--kind",
        "captain",
        "--until",
        "2026-12-20",
      ],
      ["parked-call", "--reason", "Which vendor?", "--kind", "captain"],
      ["call-1", "--reason", "A or B?", "--kind", "captain"],
      [
        "intake-1",
        "--reason",
        "in the Fleet Tasks intake lane, awaiting triage",
        "--kind",
        "external",
      ],
      ["overdue-1", "--reason", "after the sale", "--kind", "future"],
      [
        "soon-1",
        "--reason",
        "after the sale",
        "--kind",
        "future",
        "--until",
        "2026-12-20",
      ],
    ]) {
      const out = JSON.parse(
        await holdCommand([...args, "--json"], ctxFor()),
      ) as { already?: boolean };
      expect(out.already).toBe(true);
    }
    expect(stub.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(stub.rows.get("soon-1")?.wake_at).toBe(localNoon("2026-12-20"));
    expect(stub.rows.get("call-1")?.options_json?.note).toBe(
      "Keep the original quote",
    );
    expect(stub.rows.get("intake-1")?.lane).toBe("intake");
    expect(stub.rows.get("overdue-1")?.lane).toBe("scheduled");
  });

  it("leaves the early bring-back to the server's role check", async () => {
    stub.role = "operator";
    stub.row({
      id: "later-1",
      lane: "scheduled",
      owner: "arjun",
      wake_at: localNoon("2026-12-20"),
    });
    await expect(
      holdCommand(
        ["later-1", "--reason", "captain call", "--kind", "captain"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining("gardener_only"),
    });
    expect(stub.rows.get("later-1")?.lane).toBe("scheduled");
  });

  it("re-holds a live captain call with a new reason, without a lane move", async () => {
    stub.role = "superuser";
    stub.row({
      id: "call-1",
      lane: "needs_you",
      kind: "captain",
      owner: "arjun",
      options_json: { ask: "A or B?", note: "old" },
    });
    await holdCommand(
      ["call-1", "--reason", "new reason", "--kind", "captain"],
      ctxFor(),
    );
    expect(stub.writes()).toEqual([]);
    const edits = stub.requests.filter(
      (r) => r.method === "POST" && r.url.endsWith("/edit"),
    );
    // A captain call's reason is its question, so the new reason replaces it.
    expect(edits.map((r) => r.body)).toEqual([
      { options_json: { ask: "new reason", note: "new reason" } },
    ]);
    expect(stub.rows.get("call-1")?.lane).toBe("needs_you");
    expect((await ctxFor().store.get("call-1"))?.hold?.reason).toBe(
      "new reason",
    );
  });

  it("sends a captain hold's action type with the move into his lane", async () => {
    stub.role = "superuser";
    stub.row({ id: "c-1", lane: "ready" });
    stub.row({ id: "c-2", lane: "ready" });
    const out = JSON.parse(
      await holdCommand(
        [
          "c-1",
          "--reason",
          "sign the form",
          "--kind",
          "captain",
          "--action-type",
          "hands",
          "--json",
        ],
        ctxFor(),
      ),
    );
    expect(out.task.meta.action_type).toBe("hands");
    // Omitted, the request names none and the store decides.
    await holdCommand(
      ["c-2", "--reason", "A or B?", "--kind", "captain"],
      ctxFor(),
    );
    expect(stub.writes().map((r) => [r.url, r.body])).toEqual([
      [
        "/api/tasks/c-1/lane",
        {
          lane: "needs_you",
          expected_lane: "ready",
          reason: "sign the form",
          action_type: "hands",
        },
      ],
      [
        "/api/tasks/c-2/lane",
        { lane: "needs_you", expected_lane: "ready", reason: "A or B?" },
      ],
    ]);
    expect(stub.rows.get("c-2")?.action_type).toBe("decision");
    // The same hold again is a no-op; a new action type on the live call is
    // an edit, since the row does not move.
    const requests = stub.requests.filter((r) => r.method === "POST").length;
    const again = JSON.parse(
      await holdCommand(
        [
          "c-1",
          "--reason",
          "sign the form",
          "--kind",
          "captain",
          "--action-type",
          "hands",
          "--json",
        ],
        ctxFor(),
      ),
    );
    expect(again.already).toBe(true);
    expect(stub.requests.filter((r) => r.method === "POST").length).toBe(
      requests,
    );
    await holdCommand(
      [
        "c-2",
        "--reason",
        "A or B?",
        "--kind",
        "captain",
        "--action-type",
        "interrupt",
      ],
      ctxFor(),
    );
    expect(
      stub.requests
        .filter((r) => r.method === "POST" && r.url === "/api/tasks/c-2/edit")
        .at(-1)?.body,
    ).toEqual({ action_type: "interrupt", expected_lane: "needs_you" });
    expect(stub.rows.get("c-2")?.action_type).toBe("interrupt");
    expect(stub.writes().length).toBe(2);
  });

  it("changes only the action type of a hold already in place", async () => {
    stub.role = "superuser";
    stub.row({
      id: "call-1",
      lane: "needs_you",
      kind: "captain",
      owner: "arjun",
      action_type: "decision",
      options_json: { ask: "A or B?", note: "Keep the original quote" },
    });
    const args = [
      "call-1",
      "--reason",
      "A or B?",
      "--kind",
      "captain",
      "--action-type",
      "interrupt",
      "--json",
    ];
    const out = JSON.parse(await holdCommand(args, ctxFor()));
    expect(out.ok).toBe(true);
    expect(out.task.meta.action_type).toBe("interrupt");
    expect(stub.writes()).toEqual([]);
    const edits = () =>
      stub.requests
        .filter((r) => r.method === "POST" && r.url.endsWith("/edit"))
        .map((r) => r.body);
    // The question and its note are not rewritten.
    expect(edits()).toEqual([
      { action_type: "interrupt", expected_lane: "needs_you" },
    ]);
    expect(stub.rows.get("call-1")?.options_json).toEqual({
      ask: "A or B?",
      note: "Keep the original quote",
    });

    // A new reason with the action type it already has is one guarded edit.
    await holdCommand(
      [
        "call-1",
        "--reason",
        "A, B or C?",
        "--kind",
        "captain",
        "--action-type",
        "interrupt",
      ],
      ctxFor(),
    );
    expect(edits().at(-1)).toEqual({
      options_json: { ask: "A, B or C?", note: "A, B or C?" },
      expected_lane: "needs_you",
    });

    // He answers between the read and the edit: the store refuses the edit,
    // and a call already answered is refused before any write.
    stub.beforeEdit = (row) => {
      row.lane = "ready";
      row.owner = "fleet";
    };
    await expect(
      ctxFor().store.update("call-1", { actionType: "hands" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("lane_mismatch"),
    });
    stub.beforeEdit = undefined;
    const posts = stub.requests.filter((r) => r.method === "POST").length;
    await expect(
      ctxFor().store.update("call-1", { actionType: "hands" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(stub.requests.filter((r) => r.method === "POST").length).toBe(posts);
    expect(stub.rows.get("call-1")?.lane).toBe("ready");
    expect(stub.rows.get("call-1")?.action_type).toBe("interrupt");
  });

  it("refuses an action type that names no live captain call", async () => {
    stub.role = "superuser";
    stub.row({ id: "c-1", lane: "ready" });
    for (const args of [
      ["c-1", "--reason", "x", "--kind", "captain", "--action-type", "soon"],
      ["c-1", "--reason", "x", "--kind", "parked", "--action-type", "hands"],
      ["c-1", "--reason", "x", "--action-type", "hands"],
      [
        "c-1",
        "--reason",
        "x",
        "--kind",
        "captain",
        "--until",
        "2026-12-20",
        "--action-type",
        "hands",
      ],
    ]) {
      await expect(holdCommand(args, ctxFor())).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    expect(stub.requests.filter((r) => r.method === "POST").length).toBe(0);
  });

  it("refuses to hold a row in flight", async () => {
    stub.role = "superuser";
    stub.row({ id: "a-1", lane: "running" });
    stub.claims.set("a-1", {
      task_id: "a-1",
      claimed_by: "tester",
      generation: "g",
      lease_expires_at: "2026-12-10T13:00:00.000Z",
    });
    await expect(
      holdCommand(["a-1", "--reason", "x", "--kind", "parked"], ctxFor()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("fleet-tasks captain answers", () => {
  let dir: string;
  let words: string;
  beforeEach(() => {
    stub.role = "superuser";
    dir = mkdtempSync(join(tmpdir(), "tasks-axi-answer-"));
    words = join(dir, "words.txt");
    writeFileSync(words, "Yes, ship it.\n");
  });
  const answers = () => stub.requests.filter((r) => r.url.endsWith("/answer"));

  it("closes a captain call with his words and the decision", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    const out = JSON.parse(
      await answerCommand(
        ["c-1", "--words-file", words, "--decision", "Ship", "--json"],
        ctxFor(),
      ),
    ) as { answer: string; task: { state: string } };
    expect(out.answer).toBe("close");
    expect(out.task.state).toBe("done");
    expect(answers().map((r) => r.body)).toEqual([
      { decision: "Ship", captain_words: "Yes, ship it.", action: "close" },
    ]);
  });

  it("takes a retried relay of an answer the store already took as done", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    stub.row({ id: "c-2", lane: "needs_you", kind: "captain", owner: "arjun" });
    stub.row({ id: "c-3", lane: "needs_you", kind: "captain", owner: "arjun" });
    const close = ["c-1", "--words-file", words, "--decision", "Ship"];
    const release = [
      "c-2",
      "--words-file",
      words,
      "--decision",
      "Fleet",
      "--release",
    ];
    const defer = [
      "c-3",
      "--words-file",
      words,
      "--decision",
      "Later",
      "--until",
      "2026-12-20",
    ];
    for (const args of [close, release, defer]) {
      await answerCommand(args, ctxFor());
      expect(await answerCommand(args, ctxFor())).toContain("already");
    }
    expect(answers()).toHaveLength(3);
    // Other words on a closed call are still refused.
    writeFileSync(words, "Actually, wait.\n");
    await expect(answerCommand(close, ctxFor())).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("names answer, not unhold, after a captain hold", async () => {
    stub.row({ id: "c-1" });
    const out = await holdCommand(
      ["c-1", "--reason", "his call", "--kind", "captain"],
      ctxFor(),
    );
    expect(out).toContain("tasks-axi answer c-1 --words-file");
    expect(out).not.toContain("tasks-axi unhold c-1");
  });

  it("releases and defers through the answer route", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    stub.row({ id: "c-2", lane: "needs_you", kind: "captain", owner: "arjun" });
    await answerCommand(
      ["c-1", "--words-file", words, "--decision", "Fleet", "--release"],
      ctxFor(),
    );
    await answerCommand(
      [
        "c-2",
        "--words-file",
        words,
        "--decision",
        "Later",
        "--until",
        "2026-12-20",
      ],
      ctxFor(),
    );
    const [release, defer] = answers();
    expect(release.body).toMatchObject({ action: "release" });
    expect(defer.body).toMatchObject({
      action: "defer",
      wake_at: new Date("2026-12-20T00:00:00").toISOString(),
    });
    expect(stub.rows.get("c-1")?.lane).toBe("ready");
    expect(stub.rows.get("c-2")?.lane).toBe("scheduled");
  });

  it("answers a deferred call that left the needs_you lane", async () => {
    stub.row({
      id: "c-1",
      lane: "scheduled",
      kind: "task",
      owner: "arjun",
      wake_at: localNoon("2026-12-20"),
    });
    await answerCommand(
      ["c-1", "--words-file", words, "--decision", "Drop it"],
      ctxFor(),
    );
    expect(stub.rows.get("c-1")?.lane).toBe("done");
  });

  it("refuses an answer without his words, before any write", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    const empty = join(dir, "empty.txt");
    writeFileSync(empty, "  \n");
    await expect(
      answerCommand(
        ["c-1", "--words-file", empty, "--decision", "Ship"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      answerCommand(["c-1", "--decision", "Ship"], ctxFor()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      answerCommand(["c-1", "--words-file", words], ctxFor()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(answers()).toEqual([]);
  });

  it("refuses a row that is not a captain call, or is closed", async () => {
    stub.row({ id: "t-1" });
    stub.row({ id: "c-9", lane: "done", kind: "captain", owner: "arjun" });
    await expect(
      answerCommand(
        ["t-1", "--words-file", words, "--decision", "x"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      answerCommand(
        ["c-9", "--words-file", words, "--decision", "x"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(answers()).toEqual([]);
  });

  it("keeps done and unhold refused on a captain call, naming answer", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    await expect(doneCommand(["c-1"], ctxFor())).rejects.toMatchObject({
      code: "UNSUPPORTED",
      suggestions: [
        expect.stringContaining("tasks-axi answer c-1"),
        expect.stringContaining("tasks-axi evidence-close c-1"),
      ],
    });
    await expect(unholdCommand(["c-1"], ctxFor())).rejects.toMatchObject({
      code: "UNSUPPORTED",
      suggestions: [expect.stringContaining("tasks-axi answer c-1")],
    });
  });

  it("keeps a captain call refused even with his words, naming answer", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    for (const run of [
      () => doneCommand(["c-1", "--words-file", words], ctxFor()),
      () => unholdCommand(["c-1", "--words-file", words], ctxFor()),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "UNSUPPORTED",
        suggestions: expect.arrayContaining([
          expect.stringContaining("tasks-axi answer c-1"),
        ]),
      });
    }
    expect(stub.rows.get("c-1")?.lane).toBe("needs_you");
  });
});

describe("fleet-tasks evidence closes", () => {
  beforeEach(() => {
    stub.role = "superuser";
  });
  const closes = () =>
    stub.requests.filter((r) => r.url.endsWith("/evidence-close"));
  const PR = "https://github.com/arjmad/apps/pull/7";

  it("closes an open captain call on each evidence kind, with no words, and reads it back", async () => {
    const cases = [
      ["c-1", "recorded-answer", "reconcile request: board answer"],
      ["c-2", "mate-answer", "secondmate sm1 call captain-hold-c-2-1"],
      ["c-3", "pr-merged", PR],
    ] as const;
    for (const [id, kind, source] of cases) {
      stub.row({ id, lane: "needs_you", kind: "captain", owner: "arjun" });
      const out = JSON.parse(
        await evidenceCloseCommand(
          [id, "--evidence", kind, "--source", source, "--json"],
          ctxFor(),
        ),
      ) as {
        action: string;
        evidence: { kind: string; source: string };
        task: { state: string };
      };
      expect(out.action).toBe("evidence-close");
      expect(out.evidence).toEqual({ kind, source });
      expect(out.task.state).toBe("done");
      const shown = JSON.parse(await showCommand([id, "--json"], ctxFor())) as {
        task: { meta: { proof_json: Record<string, unknown> } };
      };
      expect(shown.task.meta.proof_json.evidence).toMatchObject({
        kind,
        source,
      });
      expect(shown.task.meta.proof_json.captain_words).toBeUndefined();
    }
    expect(closes().map((r) => r.body)).toEqual(
      cases.map(([, kind, source]) => ({ evidence: { kind, source } })),
    );
  });

  it("takes a retried close the store already took as done, and refuses other evidence on it", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    const args = ["c-1", "--evidence", "pr-merged", "--source", PR];
    expect(await evidenceCloseCommand(args, ctxFor())).toContain(
      "-> closed on pr-merged",
    );
    expect(await evidenceCloseCommand(args, ctxFor())).toContain("already");
    expect(closes()).toHaveLength(1);
    await expect(
      evidenceCloseCommand(
        ["c-1", "--evidence", "recorded-answer", "--source", "x"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("refuses an unknown kind, a missing or blank source, and a non-PR pr-merged source, before any request", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    for (const args of [
      ["c-1", "--evidence", "hunch", "--source", "chat"],
      ["c-1", "--source", "chat"],
      ["c-1", "--evidence", "pr-merged"],
      ["c-1", "--evidence", "mate-answer", "--source", "   "],
      ["c-1", "--evidence", "mate-answer", "--source", "a\nb"],
      ["c-1", "--evidence", "pr-merged", "--source", `${PR}\n`],
      ["c-1", "--evidence", "mate-answer", "--source", "x".repeat(1001)],
      ["c-1", "--evidence", "pr-merged", "--source", "merged yesterday"],
    ]) {
      await expect(evidenceCloseCommand(args, ctxFor())).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });
    }
    expect(stub.requests.filter((r) => r.method === "POST")).toEqual([]);
    expect(stub.rows.get("c-1")?.lane).toBe("needs_you");
  });

  it("takes a close another run made first on the same evidence as already done", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    stub.evidenceCloseRace = true;
    const out = await evidenceCloseCommand(
      ["c-1", "--evidence", "pr-merged", "--source", PR],
      ctxFor(),
    );
    expect(out).toContain("already closed on pr-merged");
  });

  it("reports a close the store took even when the read after it fails", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    stub.failGetsAfterEvidenceClose = true;
    const store = ctxFor().store;
    const { task, already } = await store.closeOnEvidence!("c-1", {
      kind: "pr-merged",
      source: PR,
    });
    expect(already).toBe(false);
    expect(task.state).toBe("done");
  });

  it("names done --words-file, not a bare done, when the row is an idea", async () => {
    stub.row({ id: "i-1", lane: "needs_you", kind: "idea", owner: "arjun" });
    await expect(
      evidenceCloseCommand(
        ["i-1", "--evidence", "recorded-answer", "--source", "x"],
        ctxFor(),
      ),
    ).rejects.toMatchObject({
      suggestions: [expect.stringContaining("done i-1 --words-file")],
    });
  });

  it("refuses a row that is not an open captain call, an idea, or a closed call", async () => {
    stub.row({ id: "t-1" });
    stub.row({ id: "i-1", lane: "needs_you", kind: "idea", owner: "arjun" });
    stub.row({ id: "c-9", lane: "done", kind: "captain", owner: "arjun" });
    const run = (id: string) =>
      evidenceCloseCommand(
        [id, "--evidence", "recorded-answer", "--source", "x"],
        ctxFor(),
      );
    await expect(run("t-1")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(run("i-1")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(run("c-9")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(closes()).toEqual([]);
  });

  it("keeps a plain close of a captain call refused", async () => {
    stub.row({ id: "c-1", lane: "needs_you", kind: "captain", owner: "arjun" });
    await expect(doneCommand(["c-1"], ctxFor())).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(stub.rows.get("c-1")?.lane).toBe("needs_you");
  });
});

describe("fleet-tasks idea answers relayed with his words", () => {
  let dir: string;
  let words: string;
  beforeEach(() => {
    stub.role = "superuser";
    dir = mkdtempSync(join(tmpdir(), "tasks-axi-idea-words-"));
    words = join(dir, "words.txt");
    writeFileSync(words, "Skip it, not worth it.\n");
  });
  const posts = (action: string) =>
    stub.requests.filter(
      (r) => r.method === "POST" && r.url.endsWith(`/${action}`),
    );

  it("closes an intake idea with done --words-file, carrying his words", async () => {
    stub.row({ id: "idea-1", lane: "intake", kind: "idea" });
    // Without his words the superuser's close is refused (the Ideas rule).
    await expect(doneCommand(["idea-1"], ctxFor())).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("captain_words_required"),
    });
    const out = JSON.parse(
      await doneCommand(["idea-1", "--words-file", words, "--json"], ctxFor()),
    ) as { task: { state: string } };
    expect(out.task.state).toBe("done");
    expect(posts("done").at(-1)?.body).toEqual({
      expected_lane: "intake",
      captain_words: "Skip it, not worth it.",
    });
    expect(stub.rows.get("idea-1")?.proof_json).toMatchObject({
      captain_words: "Skip it, not worth it.",
    });
    // A retried relay of the same close is already done, with no new write.
    const again = await doneCommand(
      ["idea-1", "--words-file", words],
      ctxFor(),
    );
    expect(again).toContain("already");
    expect(posts("done")).toHaveLength(2);
    // Other words, or a row closed without his words, are refused, not
    // reported as already stored.
    writeFileSync(words, "Actually, build it.\n");
    stub.row({ id: "idea-9", lane: "done", kind: "idea" });
    for (const id of ["idea-1", "idea-9"]) {
      await expect(
        doneCommand([id, "--words-file", words], ctxFor()),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }
    expect(posts("done")).toHaveLength(2);
  });

  it("readies an intake idea with unhold --words-file, carrying his words", async () => {
    stub.row({ id: "idea-2", lane: "intake", kind: "idea" });
    await expect(unholdCommand(["idea-2"], ctxFor())).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("captain_words_required"),
    });
    expect(stub.rows.get("idea-2")?.lane).toBe("intake");
    writeFileSync(words, "Build it.\n");
    const out = await unholdCommand(
      ["idea-2", "--words-file", words],
      ctxFor(),
    );
    expect(out).toContain("ok: unhold idea-2 -> cleared");
    expect(stub.rows.get("idea-2")?.lane).toBe("ready");
    expect(posts("lane").at(-1)?.body).toEqual({
      lane: "ready",
      expected_lane: "intake",
      reason: "unhold",
      captain_words: "Build it.",
    });
  });

  it("refuses an empty --words-file before any write", async () => {
    stub.row({ id: "idea-3", lane: "intake", kind: "idea" });
    const empty = join(dir, "empty.txt");
    writeFileSync(empty, " \n");
    for (const run of [
      () => doneCommand(["idea-3", "--words-file", empty], ctxFor()),
      () => unholdCommand(["idea-3", "--words-file", empty], ctxFor()),
      () =>
        doneCommand(["idea-3", "--words-file", join(dir, "none")], ctxFor()),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(posts("done")).toEqual([]);
    expect(posts("lane")).toEqual([]);
  });
});

describe("fleet-tasks homes", () => {
  /** A context resolved as firstmate resolves one, from the environment. */
  const homeCtx = (home: string | undefined): TasksContext => {
    const ctx = resolveTasksContext({
      backend: "fleet-tasks",
      cwd: "/nonexistent",
      home: "/nonexistent",
      env: {
        TASKS_AXI_FLEET_TASKS_URL: stub.url,
        ...(home !== undefined ? { TASKS_AXI_FLEET_TASKS_HOME: home } : {}),
      },
    });
    return ctx;
  };
  const seed = () => {
    stub.row({ id: "main-1", lane: "ready" });
    stub.row({ id: "mate-1", lane: "ready", home: "secondmate" });
    stub.row({ id: "mate-done", lane: "done", home: "secondmate" });
    stub.row({ id: "main-done", lane: "done" });
  };
  const ids = async (ctx: TasksContext) =>
    (await ctx.store.list({})).items.map((t) => t.id).sort();
  const listUrls = () =>
    stub.requests
      .filter((r) => r.method === "GET" && r.url.startsWith("/api/tasks?"))
      .map((r) => new URL(r.url, "http://stub").searchParams.get("home"));

  it("lists and readies only the home it is given, on every list request", async () => {
    seed();
    expect(await ids(homeCtx("secondmate"))).toEqual(["mate-1", "mate-done"]);
    expect(await ids(homeCtx("main"))).toEqual(["main-1", "main-done"]);
    const ready = await readyCommand([], homeCtx("secondmate"));
    expect(ready).toContain("mate-1");
    expect(ready).not.toContain("main-1");
    expect(new Set(listUrls())).toEqual(new Set(["secondmate", "main"]));
    // unset reads every home and names none, as before
    stub.requests.length = 0;
    expect(await ids(homeCtx(undefined))).toEqual([
      "main-1",
      "main-done",
      "mate-1",
      "mate-done",
    ]);
    expect(listUrls().every((h) => h === null)).toBe(true);
  });

  it("files a new row in its home unless --meta home= names another, and shows any home's row with its home", async () => {
    seed();
    await addCommand(["mate-2", "a mate row"], homeCtx("secondmate"));
    expect(stub.writes().at(-1)?.body).toMatchObject({ home: "secondmate" });
    expect(stub.rows.get("mate-2")?.home).toBe("secondmate");
    await addCommand(["main-2", "a main row"], homeCtx("main"));
    expect(stub.writes().at(-1)?.body).toMatchObject({ home: "main" });
    expect(stub.rows.get("main-2")?.home).toBeNull();
    await addCommand(
      ["over-1", "filed for main", "--meta", "home=main"],
      homeCtx("secondmate"),
    );
    expect(stub.rows.get("over-1")?.home).toBeNull();
    await addCommand(["any-1", "no home"], homeCtx(undefined));
    expect(stub.writes().at(-1)?.body).not.toHaveProperty("home");
    // show by id sees only this home's row, unless --any-home, and an
    // unscoped store sees every home's; each carries the row's home
    await expect(
      showCommand(["mate-1", "--json"], homeCtx("main")),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const [args, ctx] of [
      [["mate-1", "--json", "--any-home"], homeCtx("main")],
      [["mate-1", "--json"], homeCtx(undefined)],
      [["mate-1", "--json"], homeCtx("secondmate")],
    ] as const) {
      const shown = JSON.parse(await showCommand([...args], ctx));
      expect(shown.task.meta.home).toBe("secondmate");
    }
  });

  it("acts by id only on its own home's row, refusing another home's before any write", async () => {
    seed();
    stub.role = "superuser";
    stub.row({
      id: "mate-call",
      lane: "scheduled",
      kind: "task",
      owner: "arjun",
      home: "secondmate",
      wake_at: "2026-12-20T17:00:00.000Z",
    });
    const dir = mkdtempSync(join(tmpdir(), "tasks-axi-homes-"));
    const words = join(dir, "words.txt");
    writeFileSync(words, "Ship it.\n");
    const main = homeCtx("main");
    const attempts: (() => Promise<unknown>)[] = [
      () => startCommand(["mate-1"], main),
      () => doneCommand(["mate-1"], main),
      () => main.store.transition("mate-1", "queued"),
      () => updateCommand(["mate-1", "--title", "renamed"], main),
      () => updateCommand(["mate-1", "--meta", "home=main"], main),
      () => holdCommand(["mate-1", "--reason", "wait"], main),
      () => unholdCommand(["mate-1"], main),
      () => blockCommand(["mate-1", "--by", "main-1"], main),
      () =>
        answerCommand(
          ["mate-call", "--words-file", words, "--decision", "Ship"],
          main,
        ),
    ];
    for (const attempt of attempts) {
      stub.requests.length = 0;
      await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(stub.requests.filter((r) => r.method === "POST")).toEqual([]);
    }
    // The home that holds the row acts on it, and its closes and answers
    // name that home, so a row moved meanwhile is refused by the store.
    const mate = homeCtx("secondmate");
    await doneCommand(["mate-1"], mate);
    await answerCommand(
      ["mate-call", "--words-file", words, "--decision", "Ship"],
      mate,
    );
    const named = stub.requests.filter(
      (r) => r.method === "POST" && /\/(done|answer)$/.test(r.url),
    );
    expect(named.map((r) => r.body?.expected_home)).toEqual([
      "secondmate",
      "secondmate",
    ]);
  });

  it("checks a blocker and mints an id in every home", async () => {
    seed();
    const main = homeCtx("main");
    await blockCommand(["main-1", "--by", "mate-1"], main);
    expect(stub.deps).toContainEqual(
      expect.objectContaining({ task_id: "main-1", depends_on_id: "mate-1" }),
    );
    // The add's receipt reads that blocker by id, as show does.
    const filed = JSON.parse(
      await addCommand(
        ["main-3", "blocked", "--blocked-by", "mate-1", "--json"],
        main,
      ),
    );
    expect(filed.task.blocked).toBe(true);
    expect(filed.task.blocked_by).toEqual(["mate-1"]);
    // A filing into another home is retried there, cannot take an id another
    // home holds, and cannot be started from here, so no home keeps a claim
    // on another home's row.
    await addCommand(["far-1", "Far", "--meta", "home=secondmate"], main);
    const again = JSON.parse(
      await addCommand(
        ["far-1", "Far", "--meta", "home=secondmate", "--json"],
        main,
      ),
    );
    expect(again.already).toBe(true);
    await expect(
      addCommand(["far-1", "Far", "--meta", "home=main"], main),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    stub.requests.length = 0;
    await expect(
      addCommand(
        ["far-2", "Far", "--start", "--meta", "home=secondmate"],
        main,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stub.requests.filter((r) => r.method === "POST")).toEqual([]);
    // Every request names this home, so the server refuses a write to a row
    // a handoff moved meanwhile; a link on a row filed into another home names
    // that home.
    stub.requests.length = 0;
    await addCommand(
      ["far-3", "Far", "--blocked-by", "main-1", "--meta", "home=secondmate"],
      main,
    );
    const sent = (path: string) =>
      stub.requests.find((r) => r.method === "POST" && r.url === path)?.headers[
        "x-fleet-expected-home"
      ];
    expect(sent("/api/tasks/blocked")).toBe("main");
    expect(stub.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(stub.deps).toContainEqual({
      task_id: "far-3",
      depends_on_id: "main-1",
      rel_type: "blocks",
    });
    await expect(
      addCommand(
        ["far-3", "Far", "--start", "--meta", "home=secondmate"],
        main,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(stub.requests.every((r) => r.headers["x-fleet-expected-home"])).toBe(
      true,
    );
    // A store has one id space: an id another home holds is not minted again.
    const mint = async (ctx: TasksContext) =>
      JSON.parse(await addCommand(["Pick a host", "--mint", "--json"], ctx))
        .task.id as string;
    const taken = await mint(homeCtx("secondmate"));
    const fresh = await mint(main);
    expect(fresh).not.toBe(taken);
    expect(stub.rows.get(taken)?.home).toBe("secondmate");
    expect(stub.rows.get(fresh)?.home).toBeNull();
  });

  it("reads across homes without a list and keeps a confirmed transfer when reads fail", async () => {
    seed();
    stub.role = "superuser";
    const main = homeCtx("main");
    await showCommand(["mate-1", "--any-home", "--json"], main);
    expect(stub.requests.some((r) => r.url.startsWith("/api/tasks?"))).toBe(
      false,
    );
    stub.failGetsAfterEdit = true;
    const result = JSON.parse(
      await updateCommand(
        ["main-1", "--meta", "home=secondmate", "--json"],
        main,
      ),
    );
    expect(result.task.meta.home).toBe("secondmate");
    expect(stub.failGets).toBe(true);
  });

  it("hands a row to another home with one edit, and back", async () => {
    seed();
    stub.role = "superuser";
    await updateCommand(
      ["main-1", "--meta", "home=secondmate"],
      homeCtx("main"),
    );
    const edits = stub.requests.filter(
      (r) => r.method === "POST" && r.url.endsWith("/edit"),
    );
    expect(edits.at(-1)?.body).toEqual({ home: "secondmate" });
    expect(await ids(homeCtx("main"))).toEqual(["main-done"]);
    expect(await ids(homeCtx("secondmate"))).toContain("main-1");
    // Once moved, the row is the receiving home's to hand back.
    await expect(
      updateCommand(["main-1", "--meta", "home=main"], homeCtx("main")),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await updateCommand(
      ["main-1", "--meta", "home=main"],
      homeCtx("secondmate"),
    );
    expect(await ids(homeCtx("main"))).toEqual(["main-1", "main-done"]);
  });

  it("refuses a blank or malformed home when the store is built, before any request", () => {
    seed();
    for (const bad of ["", "  ", "-x", "a b", "x".repeat(65)]) {
      stub.requests.length = 0;
      // A list would read every home, and a by-id write would land before
      // anything checked the home, so no command gets a store at all.
      expect(() => homeCtx(bad)).toThrow(
        expect.objectContaining({ code: "VALIDATION_ERROR" }),
      );
      expect(stub.requests).toEqual([]);
    }
  });

  it("hands a row to main twice with one edit: main is the stored null", async () => {
    seed();
    stub.role = "superuser";
    await updateCommand(
      ["mate-1", "--meta", "home=main"],
      homeCtx("secondmate"),
    );
    expect(stub.rows.get("mate-1")?.home).toBeNull();
    const edits = () =>
      stub.requests.filter(
        (r) => r.method === "POST" && r.url.endsWith("/edit"),
      );
    expect(edits().at(-1)?.body).toEqual({ home: null });
    const before = edits().length;
    const again = JSON.parse(
      await updateCommand(
        ["mate-1", "--meta", "home=main", "--json"],
        homeCtx("main"),
      ),
    );
    expect(edits().length).toBe(before);
    expect(again.already).toBe(true);
  });

  it("keeps work blocked by an open blocker another home holds", async () => {
    stub.row({ id: "work", lane: "ready" });
    stub.row({ id: "blocker", lane: "ready", home: "secondmate" });
    stub.row({ id: "free", lane: "ready" });
    stub.deps.push({
      task_id: "work",
      depends_on_id: "blocker",
      rel_type: "blocks",
    });
    const ready = await readyCommand([], homeCtx("main"));
    expect(ready).toContain("free");
    expect(ready).not.toContain("work");
    const blocked = await listCommand(["--blocked"], homeCtx("main"));
    expect(blocked).toContain("work");
    const shown = JSON.parse(
      await showCommand(["work", "--json"], homeCtx("main")),
    );
    expect(shown.task.blocked).toBe(true);
    expect(shown.task.blocked_by).toEqual(["blocker"]);
    // Once the blocker closes, the work is ready again.
    stub.rows.get("blocker")!.lane = "done";
    expect(await readyCommand([], homeCtx("main"))).toContain("work");
  });

  it("reads another home's open blocker the same way on an any-home read and a no-op update", async () => {
    stub.row({ id: "work", lane: "ready" });
    stub.row({ id: "blocker", lane: "ready", home: "secondmate" });
    stub.deps.push({
      task_id: "work",
      depends_on_id: "blocker",
      rel_type: "blocks",
    });
    stub.role = "superuser";
    const anyHome = JSON.parse(
      await showCommand(
        ["work", "--json", "--any-home"],
        homeCtx("secondmate"),
      ),
    );
    expect(anyHome.task.blocked).toBe(true);
    await updateCommand(["work", "--title", "Work", "--json"], homeCtx("main"));
    const again = JSON.parse(
      await updateCommand(
        ["work", "--title", "Work", "--json"],
        homeCtx("main"),
      ),
    );
    expect(again.already).toBe(true);
    expect(again.task.blocked).toBe(true);
  });

  it("keeps a claim's generation when a blocker read fails after the claim", async () => {
    stub.row({ id: "gated", lane: "ready" });
    stub.row({ id: "gate", lane: "done" });
    stub.deps.push({
      task_id: "gated",
      depends_on_id: "gate",
      rel_type: "blocks",
    });
    stub.failGetIds.add("gate");
    const out = await startCommand(["gated"], homeCtx("main"));
    // homeCtx runs on the real clock, so the stub's lease reads lapsed; the
    // generation is what must not be lost
    expect(out).toContain("ok: start gated -> ");
    expect(out).toContain("(claim gen-");
  });

  it("refuses to hand off a row under a live claim, before any edit", async () => {
    seed();
    stub.role = "superuser";
    stub.rows.get("main-1")!.lane = "running";
    stub.claims.set("main-1", {
      task_id: "main-1",
      claimed_by: "worker",
      generation: "gen-live",
      lease_expires_at: "2999-01-01T00:00:00.000Z",
    });
    const before = stub.requests.length;
    await expect(
      updateCommand(["main-1", "--meta", "home=secondmate"], homeCtx("main")),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      stub.requests
        .slice(before)
        .filter((r) => r.method === "POST" && r.url.endsWith("/edit")),
    ).toEqual([]);
  });

  it("names no follow-up the caller's home cannot run after filing or handing a row elsewhere", async () => {
    seed();
    stub.role = "superuser";
    const filed = await addCommand(
      ["far-1", "Far work", "--meta", "home=secondmate"],
      homeCtx("main"),
    );
    expect(filed).not.toMatch(/tasks-axi (start|show) far-1/);
    expect(filed).not.toContain("--full");
    const moved = await updateCommand(
      ["main-1", "--meta", "home=secondmate"],
      homeCtx("main"),
    );
    expect(moved).not.toContain("show main-1 --full");
  });

  it("blocks its own row by another home's blocker, with a receipt", async () => {
    seed();
    const out = JSON.parse(
      await blockCommand(
        ["main-1", "--by", "mate-1", "--json"],
        homeCtx("main"),
      ),
    );
    expect(out.ok).toBe(true);
    expect(out.task.id).toBe("main-1");
    expect(out.task.blocked).toBe(true);
    expect(out.task.blocked_by).toEqual(["mate-1"]);
  });

  it("names the home in the help of list, ready and add", () => {
    for (const help of [LIST_HELP, READY_HELP, ADD_HELP]) {
      expect(help).toContain("TASKS_AXI_FLEET_TASKS_HOME");
    }
  });
});

describe("fleet-tasks errors and wiring", () => {
  it("reports an unreachable server as UNAVAILABLE", async () => {
    const url = stub.url;
    await stub.stop();
    const store = new FleetTasksStore({ url, timeoutMs: 2000 });
    await expect(store.list({})).rejects.toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining("unreachable"),
    });
    // Restart so afterEach can stop it again.
    stub = new StubFleetTasks();
    await stub.start();
  });

  it("reports a body that stalls past the timeout as UNAVAILABLE", async () => {
    stub.stallBody = true;
    const store = new FleetTasksStore({ url: stub.url, timeoutMs: 200 });
    await expect(store.list({})).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  });

  it("splits a capped read of open work by lane, and refuses a capped lane", async () => {
    stub.row({ id: "r-1", lane: "ready" });
    stub.row({ id: "r-2", lane: "ready" });
    stub.row({ id: "c-1", lane: "needs_you" });
    const store = new FleetTasksStore({
      url: stub.url,
      listCap: 2,
      today: () => "2026-12-10",
      now: () => NOW,
    });
    const err = await store.list({ state: "queued" }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "UNSUPPORTED",
      message: expect.stringContaining("cap for the ready lane"),
    });
    stub.rows.delete("r-2");
    stub.row({ id: "s-1", lane: "scheduled" });
    const ids = (await store.list({ state: "queued" })).items.map((t) => t.id);
    expect(ids.sort()).toEqual(["c-1", "r-1", "s-1"]);
  });

  it("rejects a non-http URL", () => {
    expect(() => new FleetTasksStore({ url: "file:///etc/passwd" })).toThrow(
      /http or https/,
    );
  });

  it("resolves --backend fleet-tasks with URL and token from the environment", async () => {
    stub.row({ id: "work-1" });
    const ctx = resolveTasksContext({
      backend: "fleet-tasks",
      cwd: "/nonexistent",
      home: "/nonexistent",
      env: {
        TASKS_AXI_FLEET_TASKS_URL: stub.url,
        TASKS_AXI_FLEET_TASKS_TOKEN: "tok",
        TASKS_AXI_FLEET_TASKS_ACTOR: "env-actor",
        TASKS_AXI_FLEET_TASKS_SESSION: "claude:abc",
        TASKS_AXI_FLEET_TASKS_HARNESS: "claude",
        TASKS_AXI_FLEET_TASKS_HOST: "fafnir",
      },
    });
    expect(ctx.store.capabilities().backend).toBe("fleet-tasks");
    expect((await ctx.store.list({})).items.map((t) => t.id)).toEqual([
      "work-1",
    ]);
    expect(stub.requests[0].headers.authorization).toBe("Bearer tok");
    expect(stub.requests[0].headers["x-fleet-actor"]).toBe("env-actor");
    expect(stub.requests[0].headers["x-fleet-session"]).toBe("claude:abc");
    expect(stub.requests[0].headers["x-fleet-harness"]).toBe("claude");
    expect(stub.requests[0].headers["x-fleet-host"]).toBe("fafnir");
  });

  it("reads the lease length from the environment, and refuses one the server would change", async () => {
    stub.row({ id: "work-1", lane: "ready" });
    const env = (minutes: string) =>
      resolveTasksContext({
        backend: "fleet-tasks",
        cwd: "/nonexistent",
        home: "/nonexistent",
        env: {
          TASKS_AXI_FLEET_TASKS_URL: stub.url,
          TASKS_AXI_FLEET_TASKS_LEASE_MINUTES: minutes,
        },
      });
    await startCommand(["work-1"], env(" 1440 "));
    expect(stub.writes().at(-1)?.body).toEqual({ lease_minutes: 1440 });
    expect(() => env("")).not.toThrow();
    stub.row({ id: "work-2", lane: "ready" });
    for (const bad of ["4", "1441", "90.5", "1e3", "day"]) {
      // A bad length refuses only the calls that send a lease, before any write.
      const writes = stub.writes().length;
      await expect(startCommand(["work-2"], env(bad))).rejects.toThrow(
        /5 to 1440 whole minutes/,
      );
      expect(stub.writes().length).toBe(writes);
      expect((await env(bad).store.list({})).items.length).toBe(2);
    }
  });

  it("sends the tasks-axi harness and no session or host by default", async () => {
    stub.row({ id: "work-1" });
    await ctxFor().store.list({});
    expect(stub.requests[0].headers["x-fleet-harness"]).toBe("tasks-axi");
    expect(stub.requests[0].headers["x-fleet-session"]).toBeUndefined();
    expect(stub.requests[0].headers["x-fleet-host"]).toBeUndefined();
  });

  it("still refuses an unknown backend", () => {
    expect(() =>
      resolveTasksContext({
        backend: "sqlite",
        cwd: "/nonexistent",
        home: "/nonexistent",
        env: {},
      }),
    ).toThrow(/Unsupported backend "sqlite"/);
  });
});
