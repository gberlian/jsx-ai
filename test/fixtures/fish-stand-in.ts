// Preloaded by test/fish-speak-example.test.ts: answers for the model and for Fish Audio, so no real call is made.
globalThis.fetch = (async (url: unknown, init: RequestInit & { headers: Record<string, string> }) => {
  if (String(url) === "https://api.fish.audio/v1/tts") {
    console.log(`fish ${init.headers.model} ${init.headers.Authorization} ${init.body}`);
    return new Response("voice bytes");
  }
  return Response.json({
    id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5",
    content: [{ type: "text", text: "Blue light scatters most." }],
    stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
  });
}) as unknown as typeof fetch;
