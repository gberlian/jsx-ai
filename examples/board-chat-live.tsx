// Live board-chat turn on whichever runtime JSX_AI_RUNTIME selects (api | codex).
import { callLLM } from "../src/llm";
import { createMemoryBoardFs, runBoardChat } from "./board-chat-agent";

const goals = "# Goals\n- [~] Add board chat\n- [ ] Publish release\n";
const fs = createMemoryBoardFs({ "README.md": "# Demo\nRun `bun test` to check.", "GOALS.md": goals });
const result = await runBoardChat({
  boardState: { readme: "# Demo\nRun `bun test` to check.", goals, resumeNote: "Implementation ready; verify." },
  message: "In ONE step call read_file README.md, list_dir . and run_check 'bun test' together, then mark the card 'Add board chat' done with the check result as proof.",
  call: callLLM,
  tools: { fs, runCheck: async () => ({ exitCode: 0, output: "1 pass 0 fail" }) },
});
console.log(JSON.stringify({ text: (result as any).text, usage: (result as any).usage, steps: (result as any).steps?.length }, null, 1));
console.log(await fs.readFile("GOALS.md"));
