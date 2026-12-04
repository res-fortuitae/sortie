import * as Schema from "effect/Schema";

const ModelRequest = Schema.Struct({
  model: Schema.String,
  messages: Schema.Array(Schema.Struct({ role: Schema.String })),
});
const decodeModelRequest = Schema.decodeUnknownSync(ModelRequest);
const event = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

export interface Call {
  readonly name: string;
  readonly input: Readonly<Record<string, string>>;
}

export const modelResponse = (body: unknown, calls: ReadonlyArray<Call>) => {
  const { model, messages } = decodeModelRequest(body);
  const turn = messages.filter(({ role }) => role === "assistant").length;
  const call = calls[turn];
  const block = call === undefined
    ? { type: "text", text: "" }
    : { type: "tool_use", id: `test_tool_${turn}`, name: call.name, input: {} };
  const delta = call === undefined
    ? { type: "text_delta", text: "Container verification finished." }
    : { type: "input_json_delta", partial_json: JSON.stringify(call.input) };

  return new Response([
    event("message_start", {
      message: {
        id: `test_message_${turn}`, type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    event("content_block_start", { index: 0, content_block: block }),
    event("content_block_delta", { index: 0, delta }),
    event("content_block_stop", { index: 0 }),
    event("message_delta", { delta: { stop_reason: call === undefined ? "end_turn" : "tool_use" }, usage: { output_tokens: 2 } }),
    event("message_stop", {}),
  ].join(""), { headers: { "content-type": "text/event-stream" } });
};
