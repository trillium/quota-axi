import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareCommand } from "../src/declare-command.js";
import {
  applyDeclaredResets,
  clearDeclaredResets,
  readDeclaredResets,
  setDeclaredReset,
  type DeclaredReset,
} from "../src/declared-reset.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import { renderQuotaToon } from "../src/render.js";
import type { ProviderQuota, QuotaWindow } from "../src/types.js";

const GENERATED_AT = "2026-07-15T12:00:00.000Z";
const NOW = Date.parse(GENERATED_AT);
const WEEK_SECONDS = 604_800;
const DAY_MS = 86_400_000;

function at(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

/** Half the week used, 50% remaining, provider says reset in 3.5 days. */
function zaiProvider(extra: Partial<QuotaWindow> = {}): ProviderQuota {
  return {
    provider: "zai",
    label: "zai",
    source: "api",
    accountKey: "~/.zai",
    windows: [
      {
        id: "weekly",
        label: "weekly",
        kind: "weekly",
        percentUsed: 50,
        percentRemaining: 50,
        windowSeconds: WEEK_SECONDS,
        resetsAt: at(3.5 * DAY_MS),
        ...extra,
      },
    ],
    state: { status: "fresh", stale: false, sourcesTried: ["api"] },
  };
}

let dir: string;
let file: string;
let savedXdg: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quota-axi-declared-"));
  file = join(dir, "quota-axi", "config.json");
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
});

afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(dir, { recursive: true, force: true });
});

const entry = (extra: Partial<DeclaredReset> = {}): DeclaredReset => ({
  provider: "zai",
  window: "weekly",
  resetsAt: at(1 * DAY_MS),
  reason: "refresh token lands first",
  ...extra,
});

describe("declared reset storage", () => {
  it("sets, replaces, lists, and clears an override, keeping other config", () => {
    mkdirIfNeeded();
    writeFileSync(file, JSON.stringify({ tui: { show: "used" } }));
    setDeclaredReset(entry());
    setDeclaredReset(entry({ reason: "second" }));
    expect(readDeclaredResets(file)).toEqual([
      { ...entry(), reason: "second" },
    ]);
    expect(JSON.parse(readFileSync(file, "utf8")).tui).toEqual({
      show: "used",
    });
    expect(clearDeclaredResets({ provider: "zai" })).toBe(1);
    expect(readDeclaredResets(file)).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      tui: { show: "used" },
    });
  });

  it("rejects an unknown provider, a bad time, and a missing reason", () => {
    expect(() => setDeclaredReset(entry({ provider: "nope" }))).toThrow();
    expect(() => setDeclaredReset(entry({ resetsAt: "soon" }))).toThrow();
    expect(() => setDeclaredReset(entry({ reason: " " }))).toThrow();
  });

  it("stores only the declaration fields", () => {
    setDeclaredReset(entry());
    const text = readFileSync(file, "utf8");
    expect(Object.keys(JSON.parse(text).declaredResets[0]).sort()).toEqual([
      "provider",
      "reason",
      "resetsAt",
      "window",
    ]);
  });
});

describe("applyDeclaredResets", () => {
  it("replaces the reset and labels the window declared, keeping the stated time", () => {
    const stated = zaiProvider();
    const result = applyDeclaredResets(stated, [entry()], NOW);
    const weekly = result.windows[0];
    expect(weekly.resetsAt).toBe(at(1 * DAY_MS));
    expect(weekly.resetBasis).toBe("declared");
    expect(weekly.declaredReset).toEqual({
      statedResetsAt: at(3.5 * DAY_MS),
      reason: "refresh token lands first",
    });
  });

  it("ignores an expired override and leaves the provider-stated time", () => {
    const stated = zaiProvider();
    const result = applyDeclaredResets(
      stated,
      [entry({ expiresAt: at(-1000) })],
      NOW,
    );
    expect(result).toBe(stated);
    expect(result.windows[0].resetBasis).toBeUndefined();
  });

  it("honors an unexpired override and matches by account and window", () => {
    const hit = applyDeclaredResets(
      zaiProvider(),
      [entry({ account: "~/.zai", expiresAt: at(DAY_MS) })],
      NOW,
    );
    expect(hit.windows[0].resetBasis).toBe("declared");
    const otherAccount = applyDeclaredResets(
      zaiProvider(),
      [entry({ account: "~/.zai-work" })],
      NOW,
    );
    expect(otherAccount.windows[0].resetBasis).toBeUndefined();
    const otherWindow = applyDeclaredResets(
      zaiProvider(),
      [entry({ window: "five_hour" })],
      NOW,
    );
    expect(otherWindow.windows[0].resetBasis).toBeUndefined();
  });

  it("never invents a reset for a window the provider has not started", () => {
    const unstarted = zaiProvider({ resetsAt: undefined });
    expect(applyDeclaredResets(unstarted, [entry()], NOW)).toBe(unstarted);
  });
});

describe("runway and spendPriority use the declared time", () => {
  function scope(provider: ProviderQuota) {
    return withQuotaSemantics(provider, GENERATED_AT).quotaSemantics
      ?.effectiveAvailability[0];
  }

  it("shortens the cycle so the same use burns faster than provider-stated", () => {
    const stated = scope(zaiProvider());
    const declared = scope(applyDeclaredResets(zaiProvider(), [entry()], NOW));
    // Provider-stated: 50% used at half the week. Declared reset in one day
    // ends the cycle earlier: the same 50% leaves far more per remaining day.
    expect(stated?.runway?.status).not.toBe("unknown");
    expect(declared?.runway?.status).not.toBe("unknown");
    expect(declared?.pace?.minTimeRemainingPercent ?? 0).toBeLessThan(
      stated?.pace?.minTimeRemainingPercent ?? 100,
    );
    const statedWindow = withQuotaSemantics(zaiProvider(), GENERATED_AT)
      .windows[0];
    const declaredWindow = withQuotaSemantics(
      applyDeclaredResets(zaiProvider(), [entry()], NOW),
      GENERATED_AT,
    ).windows[0];
    expect(declaredWindow.pace?.timeRemainingPercent).toBeLessThan(
      statedWindow.pace?.timeRemainingPercent ?? 100,
    );
    expect(declaredWindow.pace?.cycleSeconds).toBeLessThan(WEEK_SECONDS);
  });

  it("labels the quota row and states the reason in TOON", () => {
    const declaredProvider = withQuotaSemantics(
      applyDeclaredResets(zaiProvider(), [entry()], NOW),
      GENERATED_AT,
    );
    const toon = renderQuotaToon(
      { generatedAt: GENERATED_AT, providers: [declaredProvider] },
      "quota-axi",
      false,
      [],
    );
    expect(toon).toContain("resetBasis");
    expect(toon).toContain("declared");
    expect(toon).toContain("declared_reset");
    expect(toon).toContain("refresh token lands first");
    expect(toon).toContain(at(3.5 * DAY_MS));

    const plain = renderQuotaToon(
      {
        generatedAt: GENERATED_AT,
        providers: [withQuotaSemantics(zaiProvider(), GENERATED_AT)],
      },
      "quota-axi",
      false,
      [],
    );
    expect(plain).not.toContain("resetBasis");
    expect(plain).not.toContain("declared_reset");
  });
});

describe("declare command", () => {
  it("sets, lists, and clears through the CLI verbs", async () => {
    const real = Date.now();
    const set = await declareCommand([
      "set",
      "--provider",
      "zai",
      "--window",
      "weekly",
      "--resets-at",
      new Date(real + DAY_MS).toISOString(),
      "--reason",
      "refresh token",
      "--expires",
      new Date(real + 2 * DAY_MS).toISOString(),
      "--json",
    ]);
    expect(JSON.parse(set).declared[0]).toMatchObject({
      provider: "zai",
      window: "weekly",
      status: "active",
    });
    const list = JSON.parse(await declareCommand(["list", "--json"]));
    expect(list.declared).toHaveLength(1);
    const cleared = JSON.parse(
      await declareCommand(["clear", "--provider", "zai", "--json"]),
    );
    expect(cleared.removed).toBe(1);
    expect(
      JSON.parse(await declareCommand(["list", "--json"])).declared,
    ).toEqual([]);
  });

  it("reports an expired override as expired in list", async () => {
    mkdirIfNeeded();
    writeFileSync(
      file,
      JSON.stringify({
        declaredResets: [entry({ expiresAt: at(-DAY_MS) })],
      }),
    );
    const list = JSON.parse(await declareCommand(["list", "--json"]));
    expect(list.declared[0].status).toBe("expired");
  });

  it("rejects a missing verb, flag value, or required field", async () => {
    await expect(declareCommand([])).rejects.toThrow();
    await expect(declareCommand(["set", "--provider"])).rejects.toThrow();
    await expect(
      declareCommand(["set", "--provider", "zai"]),
    ).rejects.toThrow();
  });
});

function mkdirIfNeeded(): void {
  mkdirSync(join(dir, "quota-axi"), { recursive: true });
}
