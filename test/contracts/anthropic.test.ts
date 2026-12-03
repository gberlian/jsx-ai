import { AnthropicProvider } from "../../src/providers/anthropic";
import { contractSuite } from "./_helpers";

contractSuite("anthropic", () => new AnthropicProvider(), "claude-sonnet-4-5");
