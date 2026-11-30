import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { staleNotice, staleServer } from "../src/version.js";

/**
 * A running server against what is on disk. Claude Code's config folder and
 * the package files are throwaway ones.
 */

function packageAt(dir: string, version: string | null): URL {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "package.json");
  if (version !== null) writeFileSync(path, JSON.stringify({ version }));
  return pathToFileURL(path);
}

function claudeWith(version: string): { env: NodeJS.ProcessEnv; versions: string } {
  const dir = mkdtempSync(join(tmpdir(), "fellowship-claude-"));
  const versions = join(dir, "plugins", "cache", "starside", "fellowship");
  mkdirSync(versions, { recursive: true });
  writeFileSync(
    join(dir, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "fellowship@starside": [{ scope: "user", version, installPath: join(versions, version) }],
      },
    }),
  );
  return { env: { CLAUDE_CONFIG_DIR: dir }, versions };
}

describe("staleServer", () => {
  it("is quiet when the package on disk is the one running", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "fellowship-pkg-")), "0.0.8");
    expect(staleServer({ running: "0.0.8", packageUrl, env: {} })).toBeNull();
  });

  it("notices a checkout rebuilt in place", () => {
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "fellowship-pkg-")), "0.0.9");
    expect(staleServer({ running: "0.0.8", packageUrl, env: {} })).toEqual({
      running: "0.0.8",
      installed: "0.0.9",
    });
  });

  it("notices a newer plugin when it runs from Claude Code's plugin cache", () => {
    const { env, versions } = claudeWith("0.0.8");
    const packageUrl = packageAt(join(versions, "0.0.7", "packages", "mini-host"), "0.0.7");
    expect(staleServer({ running: "0.0.7", packageUrl, env })).toEqual({
      running: "0.0.7",
      installed: "0.0.8",
    });
  });

  it("ignores the plugin record for a build outside the plugin cache", () => {
    const { env } = claudeWith("0.0.9");
    const packageUrl = packageAt(mkdtempSync(join(tmpdir(), "fellowship-pkg-")), "0.0.8");
    expect(staleServer({ running: "0.0.8", packageUrl, env })).toBeNull();
  });

  it("notices when the folder it started from is gone", () => {
    const { env, versions } = claudeWith("0.0.8");
    const packageUrl = packageAt(join(versions, "0.0.7", "packages", "mini-host"), null);
    const stale = staleServer({ running: "0.0.7", packageUrl, env });
    expect(stale).toEqual({ running: "0.0.7", installed: "0.0.8" });
  });

  it("names the restart in its notice", () => {
    expect(staleNotice({ running: "0.0.7", installed: null })).toContain("have since been removed");
    expect(staleNotice({ running: "0.0.7", installed: "0.0.8" })).toContain("Cmd+Q");
  });
});
