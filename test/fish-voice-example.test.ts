import { expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

it("examples/fish-voice.tsx --check prints the Fish Audio configuration without a call", () => {
  const env: Record<string, string | undefined> = { ...process.env, FISH_API_KEY: "k" };
  delete env.FISH_TTS_MODEL;
  delete env.FISH_ASR_MODEL;
  const result = Bun.spawnSync([process.execPath, "run", "examples/fish-voice.tsx", "--check"], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe("fish tts=s2.1-pro-free asr=transcribe-2-pro key=set");
});
