import { readFileSync } from "node:fs";
import {
  requirePositionals,
  requireId,
  takeBoolFlag,
  takeFlag,
} from "../args.js";
import { listAfterWrite, renderMutation, taskToJson } from "../confirm.js";
import { requireCtx, type TasksContext } from "../context.js";
import { AxiError, notFound, unsupported } from "../errors.js";
import type { CaptainAnswerAction } from "../store.js";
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

function readFlagFile(flag: string, path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new AxiError(
      `Could not read ${flag} path: ${path}`,
      "VALIDATION_ERROR",
    );
  }
}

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
  const words = readFlagFile("--words-file", wordsFile).trim();
  if (words === "") {
    throw new AxiError("--words-file holds no words", "VALIDATION_ERROR", [
      "Pass his own quoted words in a file; a summary is not his words",
    ]);
  }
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
