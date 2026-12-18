import { isAbsolute, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import { MarkdownStore } from "../backends/markdown.js";
import {
  parseNonNegativeIntegerFlag,
  requireNoUnknownFlags,
  requireNonEmptyFlagValue,
  requireNonEmptySingleLineFlagValue,
  requirePositionals,
  requireId,
  takeBoolFlag,
  takeFlag,
} from "../args.js";
import {
  claimGeneration,
  claimNote,
  listAfterWrite,
  renderMutation,
  stateLabel,
  taskToJson,
} from "../confirm.js";
import { relayedCaptainWords } from "../captain-words.js";
import { requireCtx, type TasksContext } from "../context.js";
import {
  blockedIds,
  heldTasks,
  readyPublicFollowups,
  readyTasks,
} from "../derive.js";
import { AxiError, notFound, unsupported } from "../errors.js";
import { formatCountLine } from "../format.js";
import { validateDependencyId } from "../id.js";
import type {
  Dep,
  Hold,
  HoldKind,
  Task,
  TaskInput,
  TaskLink,
  TaskPatch,
  TransitionOpts,
} from "../model.js";
import { ACTION_TYPES, HOLD_KINDS } from "../model.js";
import type { ActionType } from "../model.js";
import {
  PUBLIC_FOLLOWUP_KIND,
  clonePublicFollowup,
} from "../public-followup.js";
import type { Store } from "../store.js";
import { getSuggestions } from "../suggestions.js";
import { renderHelp, renderOutput } from "../toon.js";
import { renderTaskDetail, renderTaskList, showFullTextHint } from "../view.js";

export const START_HELP = `usage: tasks-axi start <id>
Move a task to In flight (idempotent).
flags:
  --json   print the resulting task as a JSON object
examples:
  tasks-axi start firstmate-treehouse-lease-adopt`;

export const RENEW_HELP = `usage: tasks-axi renew <id>
Extend this session's own claim lease on an in-flight task (fleet-tasks).
Needs TASKS_AXI_FLEET_TASKS_CLAIM, the generation start printed; the lease
runs TASKS_AXI_FLEET_TASKS_LEASE_MINUTES from now (else the server's default).
An expired, released or reaped claim, or another holder's, is refused.
flags:
  --json   print the renewed claim (without its generation) as a JSON object
examples:
  TASKS_AXI_FLEET_TASKS_CLAIM=<generation> tasks-axi renew fm-x --backend fleet-tasks`;

export const PAUSE_HELP = `usage: tasks-axi pause <id> --on <call-id>
Mark this session's own claim on an in-flight task as waiting on one of the
captain's open calls (fleet-tasks; idempotent). The lease still runs, so keep renewing it.
The store takes the mark off when the call is answered; \`resume\` takes it
off sooner. Needs TASKS_AXI_FLEET_TASKS_CLAIM, the generation start printed.
The call must be open and in the same home as the task.
flags:
  --on <call-id>  the captain call the work waits on (required)
  --json   print the paused claim (without its generation) as a JSON object
examples:
  TASKS_AXI_FLEET_TASKS_CLAIM=<generation> tasks-axi pause fm-x --on fm-x-call --backend fleet-tasks`;

export const RESUME_HELP = `usage: tasks-axi resume <id>
Take the pause off this session's own claim on an in-flight task
(fleet-tasks; idempotent). Needs TASKS_AXI_FLEET_TASKS_CLAIM, the generation
start printed.
flags:
  --json   print the resumed claim (without its generation) as a JSON object
examples:
  TASKS_AXI_FLEET_TASKS_CLAIM=<generation> tasks-axi resume fm-x --backend fleet-tasks`;

export const DONE_HELP = `usage: tasks-axi done <id> [flags]
aliases: close
Re-running on an already Done task backfills links/notes without changing the close date.
flags:
  --pr <url>, --report <path>, --note "<text>"
  --words-file <path>  the captain's quoted words, verbatim, when the close
                       relays his answer (an idea he skipped); needs a backend
                       that records his words (fleet-tasks)
  --keep <n> (default from config), --no-prune
  --json   print the resulting task as a JSON object
examples:
  tasks-axi done sm-idle-handoff-q8 --pr https://github.com/o/r/pull/42
  tasks-axi done fj-task-q1 --pr https://forgejo.example.com/o/r/pulls/39
  tasks-axi done pr31-review-r6 --report data/pr31-review-r6/report.md`;

export const REOPEN_HELP = `usage: tasks-axi reopen <id>
Move a Done/In flight task back to Queued (idempotent).
flags:
  --json   print the resulting task as a JSON object`;

export const BLOCK_HELP = `usage: tasks-axi block <id> --by <other>
Record a blocked-by dependency edge (idempotent).
The blocker named by --by must already exist.
flags:
  --json   print the resulting task as a JSON object
examples:
  tasks-axi block firstmate-treehouse-lease-adopt --by treehouse-lease-t4`;

export const UNBLOCK_HELP = `usage: tasks-axi unblock <id> --by <other>
Clear a blocked-by dependency edge (idempotent).
flags:
  --json   print the resulting task as a JSON object`;

export const HOLD_HELP = `usage: tasks-axi hold <id> --reason "<text>" [flags]
Record a structured dispatch hold (idempotent).
flags:
  --reason "<text>"   required single-line reason; no parentheses
  --until YYYY-MM-DD  date gate; inactive on and after that date
  --kind captain|external|load|parked|future
  --action-type interrupt|decision|hands
                      what a live captain call asks of him (fleet-tasks; with
                      --kind captain and no --until): interrupt cannot wait
                      for his next look, decision is a choice he makes, hands
                      is an errand only he can do; omitted, the store decides
  --json   print the resulting task as a JSON object
examples:
  tasks-axi hold fm-x --reason "captain decision pending" --kind captain
  tasks-axi hold future-q1 --reason "start after launch" --until 2026-07-10`;

export const UNHOLD_HELP = `usage: tasks-axi unhold <id>
Clear a structured dispatch hold (idempotent).
flags:
  --words-file <path>  the captain's quoted words, verbatim, when lifting the
                       hold relays his answer (an idea he chose to build);
                       needs a backend that records his words (fleet-tasks)
  --json   print the resulting task as a JSON object`;

export const READY_HELP = `usage: tasks-axi ready [--repo <name>] [--include-held]
List unblocked, unheld queued work dispatchable right now.
Public-followup obligations are never dispatchable and appear only in the separate
ready_public_followups group; use tasks-axi public-followup ready for their full payloads.
Held work is excluded by default; --include-held shows it in a separate held group.
fleet-tasks: TASKS_AXI_FLEET_TASKS_HOME=<main|secondmate-id> reads only that home's rows.`;

export const MV_HELP = `usage: tasks-axi mv <id> [<id>...] --to <path-or-dir>
Move one or more tasks to another backlog file in a single atomic transaction.
Pass a whole connected set (a blocker and its dependents) to move it together;
their blocked-by links and reason strings are preserved byte-exact.
Duplicate ids are ignored after their first occurrence.
Refuses if a moved item's dependency or active dependent would be stranded in the other
file - include the whole set, or move the missing endpoint there first.
flags:
  --json   print the result as a JSON object
examples:
  tasks-axi mv hibit-cert-cleanup --to ../homemux/data/backlog.md
  tasks-axi mv blocker-b1 dependent-d2 --to ../homemux/data/backlog.md`;

export async function startCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(args, 1, 1, START_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const already = current.state === "in_flight";
  const task =
    already && !store.capabilities().claims
      ? current
      : await store.transition(id, "in_flight");
  const all = await listAfterWrite(store, task);
  return renderMutation({
    json,
    confirm: already
      ? `start ${id} already in flight`
      : `start ${id} -> ${stateLabel(task.state)}${claimNote(task)}`,
    already,
    jsonPayload: {
      ok: true,
      action: "start",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "start",
      id,
      state: task.state,
      claim: claimGeneration(task),
      globals: context?.suggestionGlobals,
    }),
  });
}

export async function renewCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(args, 1, 1, RENEW_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");
  if (!store.renew) {
    throw unsupported(
      "renewing a claim lease (this backend keeps no leases)",
      store.capabilities().backend,
    );
  }
  const claim = await store.renew(id);
  const expires = claim.lease_expires_at;
  const until =
    typeof expires === "string" && /^[0-9T:.Z+-]{1,40}$/.test(expires)
      ? ` until ${expires}`
      : "";
  return renderMutation({
    json,
    confirm: `renew ${id} -> lease${until}`,
    already: false,
    jsonPayload: { ok: true, action: "renew", id, claim },
    suggestions: [],
  });
}

export async function pauseCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const on = requireNonEmptySingleLineFlagValue("--on", takeFlag(args, "--on"));
  const positionals = requirePositionals(args, 1, 1, PAUSE_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");
  if (on === undefined) {
    throw new AxiError("pause needs --on <call-id>", "VALIDATION_ERROR", [
      PAUSE_HELP.split("\n")[0],
    ]);
  }
  const call = requireId(on, "--on");
  if (call === id) {
    throw new AxiError(
      "A task cannot pause on itself",
      "VALIDATION_ERROR",
    );
  }
  if (!store.pause) {
    throw unsupported(
      "pausing a claim (this backend keeps no leases)",
      store.capabilities().backend,
    );
  }
  const { claim, already } = await store.pause(id, call);
  return renderMutation({
    json,
    confirm: already
      ? `pause ${id} already paused on ${call}`
      : `pause ${id} -> paused on ${call}`,
    already,
    jsonPayload: {
      ok: true,
      action: "pause",
      ...(already ? { already: true } : {}),
      id,
      paused_on: call,
      claim,
    },
    suggestions: [],
  });
}

export async function resumeCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(
    args,
    1,
    1,
    RESUME_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");
  if (!store.resume) {
    throw unsupported(
      "resuming a claim (this backend keeps no leases)",
      store.capabilities().backend,
    );
  }
  const { claim, already } = await store.resume(id);
  return renderMutation({
    json,
    confirm: already ? `resume ${id} already active` : `resume ${id} -> active`,
    already,
    jsonPayload: {
      ok: true,
      action: "resume",
      ...(already ? { already: true } : {}),
      id,
      claim,
    },
    suggestions: [],
  });
}

export async function doneCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store, config } = requireCtx(context);
  const args = [...rawArgs];

  const json = takeBoolFlag(args, "--json");
  const pr = requireNonEmptyFlagValue("--pr", takeFlag(args, "--pr"));
  const report = requireNonEmptyFlagValue(
    "--report",
    takeFlag(args, "--report"),
  );
  const note = requireNonEmptyFlagValue("--note", takeFlag(args, "--note"));
  const wordsFile = takeFlag(args, "--words-file");
  const keepRaw = takeFlag(args, "--keep");
  const noPrune = takeBoolFlag(args, "--no-prune");
  const positionals = requirePositionals(args, 1, 1, DONE_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");
  const keep = parseNonNegativeIntegerFlag("--keep", keepRaw, config.doneKeep);
  const words = relayedCaptainWords(store, wordsFile, "done");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const opts: TransitionOpts = {};
  if (pr !== undefined) opts.pr = pr;
  if (report !== undefined) opts.report = report;
  if (note !== undefined) opts.note = note;
  if (words !== undefined) opts.captainWords = words;

  if (current.state === "done") {
    const patch = doneMetadataPatch(pr, report, note);
    // A relay of his words onto a closed row is checked, never dropped.
    if (words !== undefined) patch.captainWords = words;
    const hasPatch = Object.keys(patch).length > 0;
    let task = current;
    let changed = false;
    if (hasPatch) {
      const result = await store.update(id, patch);
      task = result.task;
      changed = result.changed.length > 0;
    }
    const pruned = await pruneDone(store, keep, noPrune);
    const all = await listAfterWrite(store, task);
    return renderMutation({
      json,
      confirm: `done ${id} already -> ${stateLabel(task.state)}${doneExtras(pr, report)}${prunedNote(pruned)}`,
      already: true,
      jsonPayload: {
        ok: true,
        action: "done",
        already: true,
        pruned,
        task: taskToJson(task, all),
      },
      ...(changed
        ? { detail: renderTaskDetail(task, all, false, showFullTextHint(task)) }
        : {}),
      suggestions: getSuggestions({
        action: "done",
        id,
        state: task.state,
        globals: context?.suggestionGlobals,
      }),
    });
  }

  const task = await store.transition(id, "done", opts);
  const pruned = await pruneDone(store, keep, noPrune);
  const all = await listAfterWrite(store, task);

  return renderMutation({
    json,
    confirm: `done ${id} -> ${stateLabel(task.state)}${doneExtras(pr, report)}${prunedNote(pruned)}`,
    jsonPayload: {
      ok: true,
      action: "done",
      pruned,
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "done",
      id,
      state: task.state,
      globals: context?.suggestionGlobals,
    }),
  });
}

/** The `(pr X, report Y)` parenthetical for a done confirmation, omitted when bare. */
function doneExtras(
  pr: string | undefined,
  report: string | undefined,
): string {
  const parts: string[] = [];
  if (pr !== undefined) parts.push(`pr ${pr}`);
  if (report !== undefined) parts.push(`report ${report}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** A trailing `; pruned N` note, shown only when something was archived. */
function prunedNote(pruned: number): string {
  return pruned > 0 ? `; pruned ${pruned}` : "";
}

async function pruneDone(
  store: Store,
  keep: number,
  noPrune: boolean,
): Promise<number> {
  if (noPrune || !store.prune) return 0;
  const result = await store.prune({
    state: "done",
    keep,
    archive: true,
  });
  return result.archived;
}

function doneMetadataPatch(
  pr: string | undefined,
  report: string | undefined,
  note: string | undefined,
): TaskPatch {
  const patch: TaskPatch = {};
  const addLinks: TaskLink[] = [];
  if (pr !== undefined) addLinks.push({ kind: "pr", url: pr });
  if (report !== undefined) addLinks.push({ kind: "report", url: report });
  if (addLinks.length > 0) patch.addLinks = addLinks;
  if (note !== undefined) patch.addBodyLines = [note];
  return patch;
}

export async function reopenCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(
    args,
    1,
    1,
    REOPEN_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const already = current.state === "queued";
  const task = already ? current : await store.transition(id, "queued");
  const all = await listAfterWrite(store, task);
  return renderMutation({
    json,
    confirm: already
      ? `reopen ${id} already queued`
      : `reopen ${id} -> ${stateLabel(task.state)}`,
    already,
    jsonPayload: {
      ok: true,
      action: "reopen",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "reopen",
      id,
      state: task.state,
      globals: context?.suggestionGlobals,
    }),
  });
}

function requireBy(args: string[]): string {
  const by = takeFlag(args, "--by");
  if (!by) {
    throw new AxiError("--by <id> is required", "VALIDATION_ERROR", [
      "Name the other task, e.g. `--by treehouse-lease-t4`",
    ]);
  }
  return validateDependencyId(by);
}

function requireHoldReason(value: string | undefined): string {
  const checked = requireNonEmptySingleLineFlagValue("--reason", value);
  if (checked === undefined) {
    throw new AxiError("--reason <text> is required", "VALIDATION_ERROR", [
      'Pass a reason, e.g. --reason "captain decision pending"',
    ]);
  }
  if (/[()]/.test(checked)) {
    throw new AxiError(
      "--reason must not contain parentheses",
      "VALIDATION_ERROR",
      ["Parentheses are reserved for markdown hold tags"],
    );
  }
  return checked.trim();
}

function parseActionType(value: string | undefined): ActionType | undefined {
  const checked = requireNonEmptySingleLineFlagValue("--action-type", value);
  if (checked === undefined) return undefined;
  if (!(ACTION_TYPES as readonly string[]).includes(checked)) {
    throw new AxiError(
      `--action-type must be one of ${ACTION_TYPES.join(", ")}`,
      "VALIDATION_ERROR",
    );
  }
  return checked as ActionType;
}

function parseHoldKind(value: string | undefined): HoldKind | undefined {
  const checked = requireNonEmptySingleLineFlagValue("--kind", value);
  if (checked === undefined) return undefined;
  if (!(HOLD_KINDS as readonly string[]).includes(checked)) {
    throw new AxiError(
      `--kind must be one of ${HOLD_KINDS.join(", ")}`,
      "VALIDATION_ERROR",
    );
  }
  return checked as HoldKind;
}

export function parseDateFlag(
  flag: string,
  value: string | undefined,
): string | undefined {
  const checked = requireNonEmptySingleLineFlagValue(flag, value);
  if (checked === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checked)) {
    throw new AxiError(`${flag} must be YYYY-MM-DD`, "VALIDATION_ERROR");
  }
  return checked;
}

function sameHold(left: Hold | undefined, right: Hold | undefined): boolean {
  return (
    left?.reason === right?.reason &&
    left?.kind === right?.kind &&
    left?.until === right?.until
  );
}

async function requireExistingBlocker(store: Store, id: string): Promise<void> {
  // A blocker may live in any home: it blocks wherever it is.
  if (await store.get(id, { anyHome: true })) return;
  throw new AxiError(`blocker "${id}" not found`, "VALIDATION_ERROR", [
    "Create the blocker task first, or choose an existing task id",
  ]);
}

export async function blockCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const by = requireBy(args);
  const positionals = requirePositionals(args, 1, 1, BLOCK_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });
  if (by === id) {
    throw new AxiError("A task cannot block itself", "VALIDATION_ERROR");
  }
  await requireExistingBlocker(store, by);
  const dep: Dep = { type: "blocked-by", id: by };
  const added = await store.addDep(id, dep);
  // Added here or by someone else since the read, the edge is stored by now.
  const listed = current.deps.some((d) => d.type === dep.type && d.id === by);
  const written = listed
    ? current
    : { ...current, deps: [...current.deps, dep] };

  // A store scoped to one home may not list the task (a handoff may have
  // moved it since the write), so its receipt reads it again by id, in any
  // home, rather than reuse the pre-write copy.
  const all = await listAfterWrite(store, written);
  const task =
    all.find((t) => t.id === id) ??
    (await store.get(id, { anyHome: true })) ??
    written;
  return renderMutation({
    json,
    confirm: added
      ? `block ${id} -> blocked-by ${by}`
      : `block ${id} already blocked-by ${by}`,
    already: !added,
    jsonPayload: {
      ok: true,
      action: "block",
      ...(added ? {} : { already: true }),
      blocked_by: by,
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "block",
      id,
      globals: context?.suggestionGlobals,
    }),
  });
}

export async function unblockCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const by = requireBy(args);
  const positionals = requirePositionals(
    args,
    1,
    1,
    UNBLOCK_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });
  const removed = await store.removeDep(id, { type: "blocked-by", id: by });

  const all = (await store.list({})).items;
  const task =
    all.find((t) => t.id === id) ??
    (await store.get(id, { anyHome: true })) ??
    current;
  return renderMutation({
    json,
    confirm: removed
      ? `unblock ${id} -> cleared ${by}`
      : `unblock ${id} already not blocked-by ${by}`,
    already: !removed,
    jsonPayload: {
      ok: true,
      action: "unblock",
      ...(removed ? {} : { already: true }),
      blocked_by: by,
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "unblock",
      id,
      globals: context?.suggestionGlobals,
    }),
  });
}

export async function holdCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const reason = requireHoldReason(takeFlag(args, "--reason"));
  const until = parseDateFlag("--until", takeFlag(args, "--until"));
  const kind = parseHoldKind(takeFlag(args, "--kind"));
  const actionType = parseActionType(takeFlag(args, "--action-type"));
  const positionals = requirePositionals(args, 1, 1, HOLD_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");
  if (actionType !== undefined) {
    if (!store.capabilities().actionTypes) {
      throw unsupported(
        "--action-type (this backend keeps no action type on a captain call)",
        store.capabilities().backend,
      );
    }
    if (kind !== "captain" || until !== undefined) {
      throw new AxiError(
        "--action-type belongs to a live captain call: pass --kind captain and no --until",
        "VALIDATION_ERROR",
      );
    }
  }

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const hold: Hold = {
    reason,
    ...(kind !== undefined ? { kind } : {}),
    ...(until !== undefined ? { until } : {}),
  };
  const held =
    sameHold(current.hold, hold) &&
    (store.holdInPlace?.(current, hold) ?? true);
  const already =
    held &&
    (actionType === undefined || current.meta?.action_type === actionType);
  // A hold already in place takes only the new action type, so its stored
  // question and note stay as they are.
  const task = already
    ? current
    : (
        await store.update(id, {
          ...(held ? {} : { hold }),
          ...(actionType !== undefined ? { actionType } : {}),
        })
      ).task;
  const all = await listAfterWrite(store, task);
  return renderMutation({
    json,
    confirm: already
      ? `hold ${id} already held`
      : `hold ${id} -> held${holdAttrs(hold)}`,
    already,
    jsonPayload: {
      ok: true,
      action: "hold",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    detail: renderTaskDetail(task, all, false, showFullTextHint(task)),
    suggestions:
      task.kind === PUBLIC_FOLLOWUP_KIND
        ? []
        : getSuggestions({
            action: "hold",
            id,
            captainAnswer:
              task.hold?.kind === "captain" && store.capabilities().answers,
            globals: context?.suggestionGlobals,
          }),
  });
}

function holdAttrs(hold: Hold): string {
  const parts: string[] = [];
  if (hold.kind) parts.push(hold.kind);
  if (hold.until) parts.push(`until ${hold.until}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

export async function unholdCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const wordsFile = takeFlag(args, "--words-file");
  const positionals = requirePositionals(
    args,
    1,
    1,
    UNHOLD_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");
  const words = relayedCaptainWords(store, wordsFile, "unhold");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const already = current.hold === undefined;
  const patch: TaskPatch = { hold: null };
  if (words !== undefined) patch.captainWords = words;
  const task = already ? current : (await store.update(id, patch)).task;
  const all = await listAfterWrite(store, task);
  return renderMutation({
    json,
    confirm: already
      ? `unhold ${id} already not held`
      : `unhold ${id} -> cleared`,
    already,
    jsonPayload: {
      ok: true,
      action: "unhold",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    detail: renderTaskDetail(task, all, false, showFullTextHint(task)),
    suggestions:
      task.kind === PUBLIC_FOLLOWUP_KIND
        ? []
        : getSuggestions({
            action: "unhold",
            id,
            globals: context?.suggestionGlobals,
          }),
  });
}

export async function readyCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const repo = requireNonEmptySingleLineFlagValue(
    "--repo",
    takeFlag(args, "--repo"),
  );
  const includeHeld = takeBoolFlag(args, "--include-held");
  requirePositionals(args, 0, 0, READY_HELP.split("\n")[0]);

  const all = (await store.list({})).items;
  let items = readyTasks(all);
  const blocked = blockedIds(all);
  let held = heldTasks(all).filter(
    (t) =>
      t.state === "queued" &&
      t.kind !== PUBLIC_FOLLOWUP_KIND &&
      !blocked.has(t.id),
  );
  let publicFollowups = readyPublicFollowups(all);
  if (repo) items = items.filter((t) => t.repo === repo);
  if (repo) held = held.filter((t) => t.repo === repo);
  if (repo) publicFollowups = publicFollowups.filter((t) => t.repo === repo);
  const isEmpty = items.length === 0;

  const blocks: string[] = [formatCountLine({ count: items.length })];
  if (isEmpty) {
    blocks.push("ready: 0 unblocked queued tasks");
  } else {
    blocks.push(renderTaskList("ready", items, all));
  }
  if (publicFollowups.length > 0) {
    blocks.push(
      renderTaskList("ready_public_followups", publicFollowups, all, [
        { type: "field", key: "delivery_state" },
      ]),
    );
  } else {
    blocks.push("ready_public_followups: 0 delivery-ready obligations");
  }
  if (includeHeld && held.length > 0) {
    blocks.push(
      renderTaskList("held", held, all, [
        { type: "field", key: "hold_reason" },
        { type: "field", key: "hold_kind" },
        { type: "field", key: "hold_until" },
      ]),
    );
  }
  blocks.push(
    renderHelp(
      getSuggestions({
        action: "ready",
        isEmpty,
        globals: context?.suggestionGlobals,
        filters: {
          ...(repo !== undefined ? { repo } : {}),
        },
      }),
    ),
  );
  return renderOutput(blocks);
}

function resolveBacklogTarget(to: string): string {
  const base = isAbsolute(to) ? to : resolve(process.cwd(), to);
  if (existsSync(base) && statSync(base).isDirectory()) {
    for (const candidate of ["data/backlog.md", "backlog.md"]) {
      const full = resolve(base, candidate);
      if (existsSync(full)) return full;
    }
    return resolve(base, "data/backlog.md");
  }
  return base;
}

function taskToInput(task: Task): TaskInput {
  const input: TaskInput = {
    id: task.id,
    title: task.title,
    state: task.state,
    deps: task.deps.map((dep) => ({ ...dep })),
    links: task.links.map((link) => ({ ...link })),
  };
  if (task.kind) input.kind = task.kind;
  if (task.repo) input.repo = task.repo;
  if (task.body) input.body = task.body;
  if (task.hold) input.hold = { ...task.hold };
  if (task.priority !== undefined) input.priority = task.priority;
  input.created = task.created ?? null;
  if (task.closed) input.closed = task.closed;
  if (task.public_followup) {
    input.public_followup = clonePublicFollowup(task.public_followup);
  }
  if (task.meta) input.meta = { ...task.meta };
  return input;
}

export async function mvCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store, config } = requireCtx(context);
  const args = [...rawArgs];

  const json = takeBoolFlag(args, "--json");
  const to = requireNonEmptySingleLineFlagValue("--to", takeFlag(args, "--to"));
  if (to === undefined) {
    throw new AxiError("--to <path-or-dir> is required", "VALIDATION_ERROR", [
      "Name the destination backlog, e.g. `--to ../other/data/backlog.md`",
    ]);
  }
  requireNoUnknownFlags(args);
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  if (positionals.length === 0) {
    throw new AxiError("Expected at least one task id", "VALIDATION_ERROR", [
      MV_HELP.split("\n")[0],
    ]);
  }
  const ids = [...new Set(positionals.map((p) => requireId(p, "id")))];

  const targetPath = resolveBacklogTarget(to);
  if (resolve(targetPath) === resolve(config.path)) {
    throw new AxiError(
      "--to resolves to the current backlog",
      "VALIDATION_ERROR",
    );
  }

  if (!store.capabilities().remove) {
    throw unsupported("mv", store.capabilities().backend);
  }

  const tasks: Task[] = [];
  for (const id of ids) {
    const task = await store.get(id);
    if (!task) throw notFound(id, { globals: context?.suggestionGlobals });
    tasks.push(task);
  }

  const target = new MarkdownStore({ path: targetPath });
  for (const id of ids) {
    if (await target.get(id)) {
      throw new AxiError(
        `Task "${id}" already exists in the destination backlog`,
        "CONFLICT",
      );
    }
  }

  if (store instanceof MarkdownStore) {
    await store.moveManyTo(ids, target);
  } else if (ids.length === 1) {
    await target.create(taskToInput(tasks[0]));
    await store.remove(ids[0]);
  } else {
    throw new AxiError(
      "Moving multiple tasks at once requires the markdown backend",
      "UNSUPPORTED",
    );
  }

  const single = ids.length === 1;
  return renderMutation({
    json,
    confirm: single
      ? `mv ${ids[0]} -> ${targetPath}`
      : `mv ${ids.join(" ")} -> ${targetPath}`,
    jsonPayload: {
      ok: true,
      action: "mv",
      ...(single ? { id: ids[0] } : { ids }),
      from: config.path,
      to: targetPath,
    },
    suggestions: getSuggestions({
      action: "mv",
      id: ids[0],
      globals: context?.suggestionGlobals,
    }),
  });
}
