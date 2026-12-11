import { readFileSync } from "node:fs";
import { AxiError, unsupported } from "./errors.js";
import type { Store } from "./store.js";

/** Read a `--*-file` flag's file, or refuse naming the flag and path. */
export function readFlagFile(flag: string, path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new AxiError(
      `Could not read ${flag} path: ${path}`,
      "VALIDATION_ERROR",
    );
  }
}

/**
 * The captain's own quoted words from `--words-file`, trimmed. Refuses a file
 * that holds none: a summary is not his words.
 */
export function readCaptainWords(path: string): string {
  const words = readFlagFile("--words-file", path).trim();
  if (words === "") {
    throw new AxiError("--words-file holds no words", "VALIDATION_ERROR", [
      "Pass his own quoted words in a file; a summary is not his words",
    ]);
  }
  return words;
}

/**
 * The words `done` or `unhold` relays with the write, or undefined without
 * `--words-file`. Only a backend that records his words (`answers`) takes
 * them; any other refuses the flag before any write, so a caller never thinks
 * words were stored that were dropped.
 */
export function relayedCaptainWords(
  store: Store,
  path: string | undefined,
  verb: string,
): string | undefined {
  if (path === undefined) return undefined;
  if (!store.capabilities().answers) {
    throw unsupported(
      `${verb} --words-file (recording the captain's words)`,
      store.capabilities().backend,
    );
  }
  return readCaptainWords(path);
}
