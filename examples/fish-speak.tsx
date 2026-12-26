// @jsxImportSource jsx-ai
import { callLLM } from "jsx-ai";

const key = process.env.FISH_API_KEY;
if (!key) throw new Error("Set FISH_API_KEY (from https://fish.audio)");

// 1. The model writes the answer.
const answer = await callLLM(
  <>
    <system>You are heard, not read: answer in one or two short spoken sentences.</system>
    <message role="user">{process.argv[2] ?? "Why is the sky blue?"}</message>
  </>,
);

// 2. Fish Audio speaks it.
const speech = await fetch("https://api.fish.audio/v1/tts", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", model: "s3-pro-free" },
  body: JSON.stringify({ text: answer.text, format: "mp3" }),
});
if (!speech.ok) throw new Error(`Fish Audio: ${speech.status} ${await speech.text()}`);

await Bun.write("answer.mp3", await speech.arrayBuffer());
console.log(`${answer.text}\n\nSaved to answer.mp3`);
