import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function run(...args: string[]) {
  const env = { ...process.env };
  delete env.JSX_AI_MODEL;
  delete env.JSX_AI_RUNTIME;
  const result = Bun.spawnSync([process.execPath, "run", "examples/own-login.tsx", ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString() };
}

describe("examples/own-login.tsx --check (no model call)", () => {
  it("resolves the Claude Code login with an explicit model", () => {
    const r = run("--runtime", "claude", "--model", "claude-sonnet-5-5", "--check");
    expect(r.code).toBe(0);
    expect(r.out).toBe("runtime=claude model=claude-sonnet-5-5 auth=claude-code");
  });

  it("resolves the Codex login and lets Codex choose the model", () => {
    const r = run("--runtime", "codex", "--check");
    expect(r.code).toBe(0);
    expect(r.out).toBe("runtime=codex model=codex-default auth=codex-login");
  });

  it("passes an explicit Codex model through", () => {
    const r = run("--runtime", "codex", "--model", "gpt-5.5", "--check");
    expect(r.code).toBe(0);
    expect(r.out).toBe("runtime=codex model=gpt-5.5 auth=codex-login");
  });

  it("fails plainly on a bad runtime, a missing runtime, and Claude without a model", () => {
    const bad = run("--runtime", "magic", "--check");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('unknown runtime "magic"');

    const missing = run("--check");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("missing --runtime");

    const noModel = run("--runtime", "claude", "--check");
    expect(noModel.code).toBe(1);
    expect(noModel.err).toContain("Claude needs a model");
  });
});
