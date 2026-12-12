import {
  FLEET_TASKS_BACKEND,
  FleetTasksStore,
} from "./backends/fleet-tasks.js";
import { MarkdownStore } from "./backends/markdown.js";
import {
  type ConfigOverrides,
  type ResolvedConfig,
  resolveConfig,
} from "./config.js";
import { AxiError } from "./errors.js";
import type { Store } from "./store.js";
import type { SuggestionGlobals } from "./suggestions.js";

/**
 * The resolved CLI context: the active backend Store plus the config that
 * selected it. The command layer only ever talks to `Store`, so swapping
 * backends never touches arg parsing or rendering.
 */
export interface TasksContext {
  store: Store;
  config: ResolvedConfig;
  suggestionGlobals?: SuggestionGlobals;
}

export function resolveTasksContext(
  overrides: ConfigOverrides = {},
  suggestionGlobals?: SuggestionGlobals,
): TasksContext {
  const config = resolveConfig(overrides);
  const store = createStore(config, overrides.env ?? process.env);
  return {
    store,
    config,
    ...(suggestionGlobals ? { suggestionGlobals } : {}),
  };
}

function createStore(config: ResolvedConfig, env: NodeJS.ProcessEnv): Store {
  if (config.backend === "markdown") {
    return new MarkdownStore({
      path: config.path,
      ...(config.archivePath ? { archivePath: config.archivePath } : {}),
    });
  }
  if (config.backend === FLEET_TASKS_BACKEND && config.fleetTasks) {
    // Credentials and the claim generation come from the environment only,
    // never from a project .tasks.toml a cloned repository could carry.
    return new FleetTasksStore({
      url: config.fleetTasks.url,
      timeoutMs: config.fleetTasks.timeoutMs,
      ...optionalEnv("token", env.TASKS_AXI_FLEET_TASKS_TOKEN),
      ...optionalEnv("actor", env.TASKS_AXI_FLEET_TASKS_ACTOR),
      ...optionalEnv("session", env.TASKS_AXI_FLEET_TASKS_SESSION),
      ...optionalEnv("harness", env.TASKS_AXI_FLEET_TASKS_HARNESS),
      ...optionalEnv("host", env.TASKS_AXI_FLEET_TASKS_HOST),
      ...optionalEnv("claim", env.TASKS_AXI_FLEET_TASKS_CLAIM),
      ...leaseMinutesEnv(env.TASKS_AXI_FLEET_TASKS_LEASE_MINUTES),
      ...homeEnv(env.TASKS_AXI_FLEET_TASKS_HOME),
    });
  }
  throw new AxiError(`Unsupported backend "${config.backend}"`, "UNSUPPORTED", [
    "Use `--backend markdown` (the default) or `--backend fleet-tasks`",
  ]);
}

function optionalEnv<K extends string>(
  key: K,
  value: string | undefined,
): Partial<Record<K, string>> {
  const trimmed = value?.trim();
  return trimmed ? ({ [key]: trimmed } as Record<K, string>) : {};
}

/**
 * TASKS_AXI_FLEET_TASKS_LEASE_MINUTES as a lease length; unset or blank is
 * none. A malformed value is kept (as NaN) for the store to refuse when it
 * sends a lease, so it never blocks a read or a close.
 */
function leaseMinutesEnv(value: string | undefined): { leaseMinutes?: number } {
  const trimmed = value?.trim();
  if (!trimmed) return {};
  return {
    leaseMinutes: /^[0-9]+$/.test(trimmed) ? Number(trimmed) : Number.NaN,
  };
}

/**
 * TASKS_AXI_FLEET_TASKS_HOME as a home; unset is none (every home). A set but
 * blank value is kept, for the store to refuse: a caller that meant to scope
 * its reads must never read every home instead.
 */
function homeEnv(value: string | undefined): { home?: string } {
  if (value === undefined) return {};
  return { home: value.trim() };
}

/** Narrow an optional context to a present one (the resolver always sets it). */
export function requireCtx(ctx: TasksContext | undefined): TasksContext {
  if (!ctx) {
    throw new AxiError("backlog context was not resolved", "UNKNOWN");
  }
  return ctx;
}
