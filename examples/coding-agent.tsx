// @jsxImportSource jsx-ai
// jsx-ai example: one structured coding-agent model turn with observable output.

import { callLLM } from "../src";
import {
  measure,
  printResponseDetails,
  summarizeResponse,
} from "./_example-observability";

const userRequest =
  process.argv[2] ||
  "Create a file called hello.ts that exports a greet function";

const ExecTool = () => (
  <tool
    name="exec"
    description="Execute a shell command and return stdout/stderr"
  >
    <param name="command" type="string" required>
      The shell command to run
    </param>
  </tool>
);

const ReadFile = () => (
  <tool
    name="read_file"
    description="Read the contents of a file at the given path"
  >
    <param name="path" type="string" required>
      Absolute or relative file path
    </param>
  </tool>
);

const WriteFile = () => (
  <tool
    name="write_file"
    description="Write content to a file, creating it if needed"
  >
    <param name="path" type="string" required>
      File path to write
    </param>
    <param name="content" type="string" required>
      Content to write
    </param>
  </tool>
);

const EditFile = () => (
  <tool name="edit_file" description="Replace a specific string in a file">
    <param name="path" type="string" required>
      File path
    </param>
    <param name="search" type="string" required>
      Exact string to find
    </param>
    <param name="replace" type="string" required>
      Replacement string
    </param>
  </tool>
);

const CodingTools = () => (
  <>
    <ExecTool />
    <ReadFile />
    <WriteFile />
    <EditFile />
  </>
);

const prompt = (
  <prompt>
    <system>
      You are an autonomous coding agent. Use the available tools to accomplish
      the user's request. Be precise with file paths and command syntax.
    </system>
    <CodingTools />
    <message role="user">{userRequest}</message>
  </prompt>
);

console.log(
  `jsx-ai coding example\nruntime/model: resolved by jsx-ai\nrequest: ${userRequest}\n`,
);

const result = await measure(
  {
    start: () => "LLM call",
    end: summarizeResponse,
  },
  () => callLLM(prompt),
);

printResponseDetails(result);
