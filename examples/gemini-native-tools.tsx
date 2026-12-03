/** @jsxImportSource ../src */

import { callLLM } from "../src"

const model =
  process.env.GEMINI_TEST_MODEL ??
  "gemini-3.5-flash-lite"

const first = await callLLM(
  <prompt model={model} strategy="native" temperature={0}>
    <system>
      You are testing native tool calling.
      You must use the get_weather tool when asked about weather.
    </system>

    <tool
      name="get_weather"
      description="Get the current weather for a city"
      schema={{
        type: "object",
        properties: {
          city: {
            type: "string",
            description: "City name",
          },
          config: {
            type: "object",
            properties: {
              units: {
                type: "string",
                enum: ["celsius", "fahrenheit"],
              },
            },
            required: ["units"],
            additionalProperties: false,
          },
        },
        required: ["city", "config"],
        additionalProperties: false,
      }}
    />

    <message role="user">
      What is the weather in Denpasar? Use Celsius.
    </message>
  </prompt>,
  {
    runtime: "api",
    retries: 3,
    timeoutMs: 30_000,
  },
)

console.log("FIRST RESPONSE")
console.log(JSON.stringify(first, null, 2))

const toolCall = first.toolCalls[0]

if (!toolCall) {
  throw new Error("Gemini did not call get_weather")
}

if (toolCall.name !== "get_weather") {
  throw new Error(`Unexpected tool: ${toolCall.name}`)
}

console.log("TOOL CALL")
console.log(JSON.stringify(toolCall, null, 2))

// Real local tool execution.
// Replace this with an actual API later if you want.
const toolResult = {
  city: toolCall.args.city,
  temperature: 29,
  units: "celsius",
  condition: "Partly cloudy",
}

const second = await callLLM(
  <prompt model={model} strategy="native" temperature={0}>
    <system>
      You are testing native tool calling.
      Answer using the tool result.
    </system>

    <tool
      name="get_weather"
      description="Get the current weather for a city"
      schema={{
        type: "object",
        properties: {
          city: {
            type: "string",
          },
          config: {
            type: "object",
            properties: {
              units: {
                type: "string",
                enum: ["celsius", "fahrenheit"],
              },
            },
            required: ["units"],
            additionalProperties: false,
          },
        },
        required: ["city", "config"],
        additionalProperties: false,
      }}
    />

    <message
      role="assistant"
      toolCalls={[
        {
          id: toolCall.id,
          name: toolCall.name,
          args: toolCall.args,
          providerMetadata: toolCall.providerMetadata,
        },
      ]}
    >
      {first.text}
    </message>

    <message
      role="tool"
      toolCallId={toolCall.id}
      toolName={toolCall.name}
    >
      {JSON.stringify(toolResult)}
    </message>

    <message role="user">
      Give me the final answer.
    </message>
  </prompt>,
  {
    runtime: "api",
    retries: 3,
    timeoutMs: 30_000,
  },
)

console.log("FINAL RESPONSE")
console.log(second.text)
console.log("usage:", second.usage)
