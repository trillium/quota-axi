import { AxiError } from "axi-sdk-js";
import { encode } from "@toon-format/toon";
import {
  clearDeclaredResets,
  isExpired,
  readDeclaredResets,
  setDeclaredReset,
  type DeclaredReset,
} from "./declared-reset.js";

const USAGE =
  "usage: quota-axi declare set|clear|list [--provider <id>] [--account <key>] [--window <id>] [--resets-at <iso>] [--reason <text>] [--expires <iso>] [--json]";

const VALUE_FLAGS: Record<string, string> = {
  "--provider": "provider",
  "--account": "account",
  "--window": "window",
  "--resets-at": "resetsAt",
  "--reason": "reason",
  "--expires": "expiresAt",
};

/**
 * `declare set|clear|list`: manage declared resets in the user config file.
 * It never reads a credential and makes no network call.
 */
export async function declareCommand(args: string[]): Promise<string> {
  const [verb, ...rest] = args;
  if (verb !== "set" && verb !== "clear" && verb !== "list") {
    throw new AxiError(
      "declare needs a verb: set, clear, or list",
      "VALIDATION_ERROR",
      [USAGE],
    );
  }
  const values: Record<string, string> = {};
  let json = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--json") {
      json = true;
      continue;
    }
    const key = VALUE_FLAGS[arg];
    const value = rest[index + 1];
    if (!key || value === undefined || value.startsWith("--")) {
      throw new AxiError(
        key ? `${arg} needs a value` : `Unknown flag: ${arg}`,
        "VALIDATION_ERROR",
        [USAGE],
      );
    }
    values[key] = value;
    index++;
  }

  if (verb === "list") return list(json);
  if (!values.provider) {
    throw new AxiError(`declare ${verb} needs --provider`, "VALIDATION_ERROR", [
      USAGE,
    ]);
  }
  if (verb === "clear") {
    const removed = clearDeclaredResets({
      provider: values.provider,
      ...(values.account ? { account: values.account } : {}),
      ...(values.window ? { window: values.window } : {}),
    });
    return output({ removed }, json);
  }
  if (!values.resetsAt || !values.reason) {
    throw new AxiError(
      "declare set needs --resets-at and --reason",
      "VALIDATION_ERROR",
      [USAGE],
    );
  }
  const entry = setDeclaredReset({
    provider: values.provider,
    ...(values.account ? { account: values.account } : {}),
    ...(values.window ? { window: values.window } : {}),
    resetsAt: values.resetsAt,
    reason: values.reason,
    ...(values.expiresAt ? { expiresAt: values.expiresAt } : {}),
  });
  return output({ declared: [rowFor(entry, Date.now())] }, json);
}

function list(json: boolean): string {
  const now = Date.now();
  return output(
    { declared: readDeclaredResets().map((entry) => rowFor(entry, now)) },
    json,
  );
}

function rowFor(entry: DeclaredReset, nowMs: number) {
  return {
    provider: entry.provider,
    account: entry.account ?? "all",
    window: entry.window ?? "all",
    resetsAt: entry.resetsAt,
    reason: entry.reason,
    expiresAt: entry.expiresAt ?? "none",
    status: isExpired(entry, nowMs) ? "expired" : "active",
  };
}

function output(payload: object, json: boolean): string {
  return json ? JSON.stringify(payload, null, 2) : encode(payload);
}
