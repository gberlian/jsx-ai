import { test, expect } from "bun:test"
import { GeminiProvider } from "../src/providers/gemini"

const build = (parameters: Record<string, unknown>) =>
  new GeminiProvider().buildRequest(
    {
      messages: [{ role: "user", content: "test" }],
      nativeTools: [{ name: "t", description: "schema handling", parameters }],
    } as any,
    "gemini-3.8-flash",
    "fake-key",
  ).body as any

const schemaOf = (body: any) => body.tools[0].functionDeclarations[0].parameters

test("drops keys Gemini rejects, at every depth", () => {
  const body = build({
    type: "object",
    additionalProperties: false,
    properties: {
      payload: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    required: ["payload"],
  })
  const text = JSON.stringify(body)
  expect(text).not.toContain("additionalProperties")
  expect(schemaOf(body).properties.payload.required).toEqual(["text"])
})

test("keeps property names even when they collide with schema keywords", () => {
  const s = schemaOf(build({
    type: "object",
    properties: { type: { type: "string" }, additionalProperties: { type: "number" }, items: { type: "array", items: { type: "string" } } },
  }))
  expect(Object.keys(s.properties)).toEqual(["type", "additionalProperties", "items"])
  expect(s.properties.items.items).toEqual({ type: "string" })
})

test("keeps the parts of the subset Gemini supports: anyOf, format, string limits", () => {
  const s = schemaOf(build({
    type: "object",
    properties: {
      when: { type: "string", format: "date-time" },
      code: { type: "string", minLength: 2, maxLength: 3, pattern: "^[A-Z]+$" },
      value: { anyOf: [{ type: "string" }, { type: "number", minimum: 0 }] },
    },
  }))
  expect(s.properties.when.format).toBe("date-time")
  expect(s.properties.code).toEqual({ type: "string", minLength: 2, maxLength: 3, pattern: "^[A-Z]+$" })
  expect(s.properties.value.anyOf).toEqual([{ type: "string" }, { type: "number", minimum: 0 }])
})
