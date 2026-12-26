import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const example = join(root, "examples/fish-speak.tsx");

function run(fishKey?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "fish-speak-"));
  const env: Record<string, string | undefined> = {
    ...process.env,
    JSX_AI_RUNTIME: "api",
    JSX_AI_MODEL: "claude-sonnet-5-5",
    ANTHROPIC_API_KEY: "stand-in",
    FISH_API_KEY: fishKey,
  };
  if (!fishKey) delete env.FISH_API_KEY;
  delete env.JSX_AI_ANTHROPIC_AUTH;
  const result = Bun.spawnSync([process.execPath, "--preload", join(root, "test/fixtures/fish-stand-in.ts"), example], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { cwd, code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

it("the README shows examples/fish-speak.tsx exactly", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  expect(readme).toContain("```tsx\n" + readFileSync(example, "utf8") + "```\n");
});

it("examples/fish-speak.tsx sends the model's answer to Fish Audio and saves the voice", () => {
  const r = run("k");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain('fish s3-pro-free Bearer k {"text":"Blue light scatters most.","format":"mp3"}');
  expect(readFileSync(join(r.cwd, "answer.mp3"), "utf8")).toBe("voice bytes");
});

it("examples/fish-speak.tsx names the missing key", () => {
  const r = run();
  expect(r.code).toBe(1);
  expect(r.err).toContain("Set FISH_API_KEY");
});
