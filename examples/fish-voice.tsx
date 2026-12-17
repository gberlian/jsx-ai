#!/usr/bin/env bun
// @jsxImportSource jsx-ai
/**
 * Fish Audio with jsx-ai: a voice agent that thinks while the person is still speaking.
 *
 *   bun run examples/fish-voice.tsx                      # the person's words arrive one by one, as live recognition gives them
 *   bun run examples/fish-voice.tsx "Your own phrase"
 *   bun run examples/fish-voice.tsx --listen speech.mp3  # the words come from a recording, recognized by Fish Audio
 *   bun run examples/fish-voice.tsx --check              # print the configuration and exit; no call is made
 *
 * FISH_API_KEY is the key from https://fish.audio. JSX_AI_RUNTIME / JSX_AI_MODEL choose the model, as in every example.
 *
 * Three parts:
 *   1. speak()       Fish Audio text to speech: text in, MP3 out.
 *   2. transcribe()  Fish Audio speech recognition: a recording in, its words out.
 *   3. the loop      the model is called again and again over the words heard so far. It never answers with text:
 *                    `prepare` writes a line (its voice is made at once, while the person still speaks), `drop`
 *                    discards a line that no longer fits, `say` speaks a prepared line or a new one, `wait` looks again later.
 *                    Every call sees the lines already prepared, so when the person stops the voice is ready.
 */

import { mkdirSync } from "node:fs";
import { callLLM } from "../src/index";

const FISH = "https://api.fish.audio/v1";
const key = process.env.FISH_API_KEY;
// s2.1-pro-free needs no credit; drama-3 is Fish Audio's expressive paid voice.
const ttsModel = process.env.FISH_TTS_MODEL ?? "s2.1-pro-free";
const asrModel = process.env.FISH_ASR_MODEL ?? "transcribe-2-pro";

const args = process.argv.slice(2);
if (args.includes("--check")) {
  console.log(`fish tts=${ttsModel} asr=${asrModel} key=${key ? "set" : "missing"}`);
  process.exit(0);
}
if (!key) {
  console.error("fish-voice: set FISH_API_KEY");
  process.exit(1);
}

// 1. Text to speech. The model goes in a header; reference_id picks a voice from the Fish Audio library.
async function speak(text: string): Promise<Uint8Array> {
  const voice = process.env.FISH_VOICE_ID;
  const res = await fetch(`${FISH}/tts`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", model: ttsModel },
    body: JSON.stringify({ text, format: "mp3", ...(voice ? { reference_id: voice } : {}) }),
  });
  if (!res.ok) throw new Error(`Fish Audio text to speech: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return new Uint8Array(await res.arrayBuffer());
}

// 2. Speech recognition of one recording.
async function transcribe(file: string): Promise<string> {
  const form = new FormData();
  form.append("audio", Bun.file(file), "speech");
  const res = await fetch(`${FISH}/asr`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, model: asrModel },
    body: form,
  });
  if (!res.ok) throw new Error(`Fish Audio speech recognition: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return String(((await res.json()) as { text?: string }).text ?? "").trim();
}

// 3. The loop.
const listen = args.indexOf("--listen");
const phrase =
  listen >= 0
    ? await transcribe(args[listen + 1] ?? "")
    : args.join(" ") ||
      "Привет. Я вот думаю, переезжать мне в Казань или остаться в Москве. Как бы ты выбирала?";
const words = phrase.split(/\s+/).filter(Boolean);

// The person's speech in time: one more word every 300 ms, the way live recognition delivers a growing draft.
const WORD_MS = 300;
const started = Date.now();
const speechMs = words.length * WORD_MS;
const elapsed = () => Date.now() - started;
const heard = () => words.slice(0, Math.min(words.length, Math.floor(elapsed() / WORD_MS) + 1)).join(" ");
const finished = () => elapsed() >= speechMs;
const log = (what: string, text: string) =>
  console.log(`${(elapsed() / 1000).toFixed(1).padStart(5)} s  ${what.padEnd(10)}${text}`);

interface Line {
  id: number;
  text: string;
  audio: Promise<Uint8Array>;
}
const lines: Line[] = [];
let nextId = 1;
let said = "";

const SYSTEM = [
  "You are in a live voice conversation. You are called again and again: while the person is still speaking and after they stop.",
  "Act only through tools.",
  "While they are still speaking, keep one prepared line: the one you would say if they stopped here. When their words move away from it, drop it and prepare a better one in the same call; a line that still fits is kept.",
  "Once the person has finished, speak in that same call: say the prepared line if it fits, otherwise say a new text. Never wait after they have finished.",
  "A line is one or two spoken sentences in the person's language.",
].join(" ");

function Moment() {
  const now = [
    finished()
      ? `The person has finished and has been silent for ${((elapsed() - speechMs) / 1000).toFixed(1)} s. They said: “${heard()}”`
      : `The person is still speaking. So far: “${heard()}”`,
    "",
    "Your prepared lines:",
    ...(lines.length ? lines.map(line => `#${line.id} “${line.text}”`) : ["(none)"]),
  ].join("\n");
  return (
    <>
      <system>{SYSTEM}</system>
      <tool name="prepare" description="Write a line you may say soon; its voice is made at once">
        <param name="text" type="string" required>The line, as it will be spoken</param>
      </tool>
      <tool name="drop" description="Discard a prepared line that no longer fits">
        <param name="line" type="number" required>Its number</param>
      </tool>
      <tool name="say" description="Speak now: a prepared line by its number, or a new text">
        <param name="line" type="number">Number of a prepared line</param>
        <param name="text" type="string">A new line, when no prepared one fits</param>
      </tool>
      <tool name="wait" description="Nothing to do yet: look again shortly">
        <param name="seconds" type="number" required>Seconds until the next look, 0.2 to 2</param>
      </tool>
      <message role="user">{now}</message>
    </>
  );
}

mkdirSync("out", { recursive: true });
setTimeout(() => log("person", phrase), speechMs);

while (!said && elapsed() < speechMs + 20_000) {
  const result = await callLLM(<Moment />, { timeoutMs: 20_000, maxTokens: 400 });
  if (!result.toolCalls.length) await Bun.sleep(300);
  for (const call of result.toolCalls) {
    const line = lines.find(l => l.id === Number(call.args.line));
    if (call.name === "prepare") {
      const text = String(call.args.text ?? "").trim();
      if (!text) continue;
      const audio = speak(text);
      audio.catch(() => {});
      lines.push({ id: nextId, text, audio });
      log("prepared", `#${nextId++} ${text}`);
    } else if (call.name === "drop" && line) {
      lines.splice(lines.indexOf(line), 1);
      log("dropped", `#${line.id}`);
    } else if (call.name === "say") {
      const text = line?.text ?? String(call.args.text ?? "").trim();
      if (!text) continue;
      if (!finished()) {
        log("held", "the person is still speaking");
        continue;
      }
      const decided = Date.now();
      await Bun.write("out/fish-voice.mp3", await (line?.audio ?? speak(text)));
      said = text;
      log("said", (line ? `#${line.id} ` : "") + text);
      log("voice", `ready ${Date.now() - decided} ms after the decision, saved to out/fish-voice.mp3`);
      break;
    } else if (call.name === "wait") {
      const seconds = finished() ? 0.2 : Math.min(2, Math.max(0.2, Number(call.args.seconds) || 0.5));
      log("wait", `${seconds} s`);
      await Bun.sleep(seconds * 1000);
    }
  }
}

if (!said) {
  console.error("fish-voice: no line was spoken within 20 s after the person finished");
  process.exit(1);
}
process.exit(0);
