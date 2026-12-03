// Representative JSONL replay. The fixture refuses to complete until the host replies.
import { readFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const events = readFileSync(new URL("./codex-app-server-native.jsonl", import.meta.url), "utf8").trim().split("\n").map(JSON.parse);
const trace = process.env.REPLAY_TRACE;
const log = (direction, value) => appendFileSync(trace, JSON.stringify({ direction, value }) + "\n");
const send = value => { log("out", value); process.stdout.write(JSON.stringify(value) + "\n"); };
let cursor = 0;
function replay() {
  while (cursor < events.length) {
    const event = events[cursor++]; send(event);
    if (event.id !== undefined) break;
  }
}
createInterface({ input: process.stdin }).on("line", line => {
  const value = JSON.parse(line); log("in", value);
  if (value.method === "initialize") send({ id: value.id, result: {} });
  else if (value.method === "thread/start") send({ id: value.id, result: { thread: { id: "thread_fixture" } } });
  else if (value.method === "turn/start") { send({ id: value.id, result: { turn: { id: "turn_fixture" } } }); replay(); }
  else if (value.id === "tool-rpc-1") {
    if (value.result?.contentItems?.[0]?.text !== "Wrote fruit list to disk") { process.exitCode = 1; process.stdin.destroy(); return; }
    replay();
  }
});
