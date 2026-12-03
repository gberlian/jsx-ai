import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { JSX_AI_VERSION } from "./version";

describe("package version", () => {
  test("runtime diagnostics stay in sync with package.json", () => {
    const packageJson = JSON.parse(
      readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"),
    ) as { version?: string };
    expect(String(JSX_AI_VERSION)).toBe(String(packageJson.version));
  });
});
