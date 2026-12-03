import { GeminiProvider } from "../../src/providers/gemini";
import { contractSuite } from "./_helpers";

contractSuite("gemini", () => new GeminiProvider(), "gemini-2.5-flash");
