import { OpenAIProvider } from "../../src/providers/openai";
import { contractSuite } from "./_helpers";

contractSuite("openai", () => new OpenAIProvider(), "gpt-4o-mini");
