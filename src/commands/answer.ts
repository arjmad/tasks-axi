import {
  requirePositionals,
  requireId,
  takeBoolFlag,
  takeFlag,
} from "../args.js";
import { listAfterWrite, renderMutation, taskToJson } from "../confirm.js";
import { readCaptainWords, readFlagFile } from "../captain-words.js";
import { requireCtx, type TasksContext } from "../context.js";
import { AxiError, notFound, unsupported } from "../errors.js";
import { isPrUrl, PR_URL_EXPECTED } from "../pr-url.js";
import {
  EVIDENCE_KINDS,
  EVIDENCE_SOURCE_MAX,
  type CaptainAnswerAction,
  type EvidenceKind,
} from "../store.js";
import { parseDateFlag } from "./state.js";

export const ANSWER_HELP = `usage: tasks-axi answer <id> --words-file <path> (--decision <text> | --decision-file <path>) [flags]
Relay the captain's answer to a captain call, with his own quoted words.
The backend must record answers (fleet-tasks); a markdown backlog closes or
releases a captain hold with done or unhold.
flags:
  --words-file <path>     required: his quoted words, verbatim; never a summary
  --decision <text> or --decision-file <path>   required: the decision as recorded
  --release               put the row back as fleet work (default: close it)
  --until YYYY-MM-DD      defer: bring the call back to him on that date
  --json   print the resulting task as a JSON object
examples:
  tasks-axi answer ft-1a2b3c4d --words-file words.txt --decision "Ship it"
  tasks-axi answer ft-1a2b3c4d --words-file words.txt --decision-file decision.md --release`;

export async function answerCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const release = takeBoolFlag(args, "--release");
  const until = parseDateFlag("--until", takeFlag(args, "--until"));
  const wordsFile = takeFlag(args, "--words-file");
  const decisionText = takeFlag(args, "--decision");
  const decisionFile = takeFlag(args, "--decision-file");
  const positionals = requirePositionals(
    args,
    1,
    1,
    ANSWER_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  if (release && until !== undefined) {
    throw new AxiError(
      "Use only one of --release or --until",
      "VALIDATION_ERROR",
    );
  }
  if (wordsFile === undefined) {
    throw new AxiError("answer requires --words-file", "VALIDATION_ERROR", [
      "Pass his own quoted words in a file; a summary is not his words",
    ]);
  }
  const words = readCaptainWords(wordsFile);
  if ((decisionText === undefined) === (decisionFile === undefined)) {
    throw new AxiError(
      "answer requires one of --decision or --decision-file",
      "VALIDATION_ERROR",
    );
  }
  const decision = (
    decisionText ?? readFlagFile("--decision-file", decisionFile as string)
  ).trim();
  if (decision === "") {
    throw new AxiError("the decision is empty", "VALIDATION_ERROR");
  }

  if (!store.capabilities().answers || !store.answer) {
    throw unsupported(
      "recording a captain answer (close or release the hold with done or unhold)",
      store.capabilities().backend,
    );
  }
  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const action: CaptainAnswerAction = release
    ? "release"
    : until !== undefined
      ? "defer"
      : "close";
  const { task, already } = await store.answer(id, {
    decision,
    words,
    action,
    ...(until !== undefined ? { until } : {}),
  });
  const all = await listAfterWrite(store, task);
  const outcome =
    action === "close"
      ? "closed"
      : action === "release"
        ? "released"
        : `deferred until ${until}`;
  return renderMutation({
    json,
    confirm: already
      ? `answer ${id} already ${outcome}`
      : `answer ${id} -> ${outcome}`,
    already,
    jsonPayload: {
      ok: true,
      action: "answer",
      answer: action,
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    suggestions: [],
  });
}

export const EVIDENCE_CLOSE_HELP = `usage: tasks-axi evidence-close <id> --evidence <kind> --source <text> [--json]
Close an open captain call on recorded evidence, without the captain's words.
The evidence is the record that settled the call, never a summary of what he
might say: his answer recorded elsewhere, a secondmate's settled answer to the
call this row mirrors, or the merge of the PR the call waited on. Every other
close of a captain call still needs his words, relayed with answer.
The backend must record evidence closes (fleet-tasks); a markdown backlog
closes a captain hold with done.
flags:
  --evidence <kind>   required: recorded-answer, mate-answer or pr-merged
  --source <text>     required: where the evidence is recorded (a URL, a record
                      or a call key); pr-merged takes the merged PR's URL
  --json   print the resulting task as a JSON object
examples:
  tasks-axi evidence-close ft-1a2b3c4d --evidence pr-merged --source https://github.com/o/r/pull/42
  tasks-axi evidence-close ft-1a2b3c4d --evidence mate-answer --source "secondmate sm1 call captain-hold-x-2"`;

export async function evidenceCloseCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const kind = takeFlag(args, "--evidence");
  const sourceFlag = takeFlag(args, "--source");
  const positionals = requirePositionals(
    args,
    1,
    1,
    EVIDENCE_CLOSE_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  if (kind === undefined) {
    throw new AxiError(
      "evidence-close requires --evidence <kind>",
      "VALIDATION_ERROR",
      [`Name one of: ${EVIDENCE_KINDS.join(", ")}`],
    );
  }
  if (!(EVIDENCE_KINDS as readonly string[]).includes(kind)) {
    throw new AxiError(
      `unknown evidence kind: ${kind}`,
      "VALIDATION_ERROR",
      [`Name one of: ${EVIDENCE_KINDS.join(", ")}`],
    );
  }
  if (/[\r\n]/.test(sourceFlag ?? "")) {
    throw new AxiError("--source must be one line", "VALIDATION_ERROR");
  }
  const source = (sourceFlag ?? "").trim();
  if (source === "") {
    throw new AxiError(
      "evidence-close requires a non-empty --source",
      "VALIDATION_ERROR",
      ["Name where the evidence is recorded: a URL, a record or a call key"],
    );
  }
  if (source.length > EVIDENCE_SOURCE_MAX) {
    throw new AxiError(
      `--source exceeds ${EVIDENCE_SOURCE_MAX} characters`,
      "VALIDATION_ERROR",
    );
  }
  if (kind === "pr-merged" && !isPrUrl(source)) {
    throw new AxiError(
      `pr-merged evidence needs the merged PR's URL as --source; ${PR_URL_EXPECTED}`,
      "VALIDATION_ERROR",
    );
  }

  if (!store.capabilities().evidenceCloses || !store.closeOnEvidence) {
    throw unsupported(
      "closing a captain call on recorded evidence (close the hold with done)",
      store.capabilities().backend,
    );
  }
  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const { task, already } = await store.closeOnEvidence(id, {
    kind: kind as EvidenceKind,
    source,
  });
  const all = await listAfterWrite(store, task);
  return renderMutation({
    json,
    confirm: already
      ? `evidence-close ${id} already closed on ${kind}`
      : `evidence-close ${id} -> closed on ${kind}`,
    already,
    jsonPayload: {
      ok: true,
      action: "evidence-close",
      evidence: { kind, source },
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    suggestions: [],
  });
}
