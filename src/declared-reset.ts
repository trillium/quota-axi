import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AxiError } from "axi-sdk-js";
import { readJsonFileResult } from "./lib/fs.js";
import { userConfigFilePath } from "./lib/user-config.js";
import { PROVIDER_IDS, type ProviderQuota, type QuotaWindow } from "./types.js";

/**
 * A declared reset: the captain's statement that one quota window ends earlier
 * than the provider says (for example a refresh token makes the usable reset
 * come before the displayed one). It is stored in `declaredResets` in the user
 * config file, applied to a window's `resetsAt` before runway, pace, and
 * selection are derived, and always labelled `declared` in the output.
 * Only a time, a reason, and an optional expiry are stored; never a token.
 */
export type DeclaredReset = {
  provider: string;
  /** Account key of the lane; absent matches every lane of the provider. */
  account?: string;
  /** Window id (see `windows[].id`); absent matches every window. */
  window?: string;
  resetsAt: string;
  reason: string;
  /** After this instant the override is ignored and the provider time is used. */
  expiresAt?: string;
};

export type ResetBasis = "declared" | "provider-stated";

/** Present on a window whose `resetsAt` was replaced by a declared reset. */
export type DeclaredResetInfo = {
  /** The provider's own reset, kept so nothing is silently wrong. */
  statedResetsAt?: string;
  reason: string;
  expiresAt?: string;
};

const ENTRY_KEYS = [
  "provider",
  "account",
  "window",
  "resetsAt",
  "reason",
  "expiresAt",
] as const;

/** Valid entries only; a malformed entry is skipped, never guessed at. */
export function readDeclaredResets(
  file: string = userConfigFilePath(),
): DeclaredReset[] {
  const result = readJsonFileResult(file);
  if (result.status !== "success") return [];
  const config = result.value;
  const raw =
    isRecord(config) && Array.isArray(config.declaredResets)
      ? config.declaredResets
      : [];
  const entries: DeclaredReset[] = [];
  for (const row of raw) {
    const entry = parseEntry(row);
    if (entry) entries.push(entry);
  }
  return entries;
}

function parseEntry(row: unknown): DeclaredReset | undefined {
  if (!isRecord(row)) return undefined;
  const { provider, account, window, resetsAt, reason, expiresAt } = row;
  if (typeof provider !== "string" || !provider) return undefined;
  if (typeof resetsAt !== "string" || Number.isNaN(Date.parse(resetsAt))) {
    return undefined;
  }
  if (typeof reason !== "string" || !reason.trim()) return undefined;
  if (account !== undefined && typeof account !== "string") return undefined;
  if (window !== undefined && typeof window !== "string") return undefined;
  if (
    expiresAt !== undefined &&
    (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt)))
  ) {
    return undefined;
  }
  return {
    provider,
    ...(account ? { account } : {}),
    ...(window ? { window } : {}),
    resetsAt: new Date(resetsAt).toISOString(),
    reason: reason.trim(),
    ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
  };
}

export function isExpired(entry: DeclaredReset, nowMs: number): boolean {
  return entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= nowMs;
}

function sameTarget(a: DeclaredReset, b: DeclaredReset): boolean {
  return (
    a.provider === b.provider &&
    (a.account ?? "") === (b.account ?? "") &&
    (a.window ?? "") === (b.window ?? "")
  );
}

/** Add or replace the override for one provider/account/window target. */
export function setDeclaredReset(
  entry: DeclaredReset,
  file: string = userConfigFilePath(),
): DeclaredReset {
  validateEntry(entry);
  const normalized = parseEntry(entry) as DeclaredReset;
  const kept = readDeclaredResets(file).filter(
    (existing) => !sameTarget(existing, normalized),
  );
  writeDeclaredResets([...kept, normalized], file);
  return normalized;
}

/**
 * Remove every override matching the given target; fields left unset match
 * anything. Returns how many were removed.
 */
export function clearDeclaredResets(
  target: { provider: string; account?: string; window?: string },
  file: string = userConfigFilePath(),
): number {
  const existing = readDeclaredResets(file);
  const kept = existing.filter(
    (entry) =>
      !(
        entry.provider === target.provider &&
        (target.account === undefined || entry.account === target.account) &&
        (target.window === undefined || entry.window === target.window)
      ),
  );
  if (kept.length !== existing.length) writeDeclaredResets(kept, file);
  return existing.length - kept.length;
}

function validateEntry(entry: DeclaredReset): void {
  if (!(PROVIDER_IDS as readonly string[]).includes(entry.provider)) {
    throw new AxiError(
      `Unknown provider: ${entry.provider}`,
      "VALIDATION_ERROR",
      [`Use one of: ${PROVIDER_IDS.join(", ")}`],
    );
  }
  if (parseEntry(entry) === undefined) {
    throw new AxiError(
      "A declared reset needs a valid --resets-at time, a --reason, and a valid --expires time if given",
      "VALIDATION_ERROR",
      [
        "Example: quota-axi declare set --provider claude --window weekly --resets-at 2026-12-12T09:00:00Z --reason 'refresh token lands first'",
      ],
    );
  }
}

/** Rewrite only `declaredResets`, preserving every other config key. */
function writeDeclaredResets(entries: DeclaredReset[], file: string): void {
  const result = readJsonFileResult(file);
  if (
    result.status === "invalid" ||
    (result.status === "success" && !isRecord(result.value))
  ) {
    throw new AxiError(
      `Refusing to overwrite an unreadable config file: ${file}`,
      "VALIDATION_ERROR",
      ["Fix or remove the file, then retry"],
    );
  }
  const config =
    result.status === "success" ? { ...(result.value as object) } : {};
  const next: Record<string, unknown> = { ...config };
  if (entries.length > 0) {
    next.declaredResets = entries.map((entry) =>
      Object.fromEntries(
        ENTRY_KEYS.flatMap((key) =>
          entry[key] === undefined ? [] : [[key, entry[key]]],
        ),
      ),
    );
  } else {
    delete next.declaredResets;
  }
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function matches(
  entry: DeclaredReset,
  provider: ProviderQuota,
  window: QuotaWindow,
): boolean {
  if (entry.provider !== provider.provider) return false;
  if (entry.window !== undefined && entry.window !== window.id) return false;
  if (entry.account === undefined) return true;
  return (
    entry.account === provider.accountKey ||
    (provider.accountKeys ?? []).includes(entry.account) ||
    (entry.account === "default" && provider.accountKey === undefined)
  );
}

/**
 * Replace the reset of every window an unexpired override names, and label each
 * window with where its reset came from. A window with no reset is left alone;
 * an override never invents a reset the provider has not started. The most
 * specific matching entry wins (account and window both named beats either).
 * With no override the provider is returned untouched.
 */
export function applyDeclaredResets(
  provider: ProviderQuota,
  entries: readonly DeclaredReset[],
  nowMs: number,
): ProviderQuota {
  const live = entries.filter((entry) => !isExpired(entry, nowMs));
  if (live.length === 0) return provider;
  let changed = false;
  const windows = provider.windows.map((window) => {
    const best = live
      .filter((entry) => matches(entry, provider, window))
      .sort((a, b) => specificity(b) - specificity(a))[0];
    if (!best || window.resetsAt === undefined) return window;
    changed = true;
    return declare(window, best);
  });
  return changed ? { ...provider, windows } : provider;
}

function specificity(entry: DeclaredReset): number {
  return (entry.account ? 2 : 0) + (entry.window ? 1 : 0);
}

function declare(window: QuotaWindow, entry: DeclaredReset): QuotaWindow {
  const declaredMs = Date.parse(entry.resetsAt);
  const statedMs = Date.parse(window.resetsAt as string);
  // The cycle began when the provider says it did; only its end moves. Pin the
  // start so a window-length inference cannot stretch the cycle past the
  // declared end.
  const startsMs =
    window.startsAt !== undefined
      ? Date.parse(window.startsAt)
      : window.windowSeconds !== undefined && Number.isFinite(statedMs)
        ? statedMs - window.windowSeconds * 1000
        : undefined;
  const { startsAt: _s, windowSeconds: _w, ...rest } = window;
  void _s;
  void _w;
  return {
    ...rest,
    ...(startsMs !== undefined && startsMs < declaredMs
      ? { startsAt: new Date(startsMs).toISOString() }
      : {}),
    resetsAt: entry.resetsAt,
    resetBasis: "declared",
    declaredReset: {
      statedResetsAt: window.resetsAt,
      reason: entry.reason,
      ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
