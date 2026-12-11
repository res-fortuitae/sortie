/**
 * A local Anthropic Messages API for the real-CLI check: it answers every turn with the next scripted `Bash` call
 * and records what each one returned. No credentials, no model, no network beyond loopback.
 */
import { createServer, type Server } from "node:http";

export interface ScriptedCall {
  readonly command: string;
  /** Asks the CLI to run the command outside its sandbox; the sandbox must refuse. */
  readonly dangerouslyDisableSandbox?: boolean;
  /** Runs the command as a background task that outlives this call (a dev server). */
  readonly runInBackground?: boolean;
}

export interface ToolOutcome {
  readonly content: string;
  readonly isError: boolean;
}

export interface MockApi {
  readonly url: string;
  /** Tool results so far, in call order. */
  readonly results: ReadonlyArray<ToolOutcome>;
  readonly close: () => Promise<void>;
}

const message = (content: ReadonlyArray<object>, stop: string | null) => ({
  id: "msg_mock",
  type: "message",
  role: "assistant",
  model: "claude-mock",
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
    ? content.map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : "")).join("\n")
    : JSON.stringify(content);

export const startMockApi = (calls: ReadonlyArray<ScriptedCall>): Promise<MockApi> => {
  const results: ToolOutcome[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const url = request.url ?? "";
      if (!url.startsWith("/v1/messages") || url.includes("count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      const json = JSON.parse(body || "{}") as {
        tools?: ReadonlyArray<{ name: string }>;
        messages?: ReadonlyArray<{ content: unknown }>;
        stream?: boolean;
      };
      const toolResults = (json.messages ?? []).flatMap((entry) =>
        Array.isArray(entry.content) ? entry.content.filter((block) => block?.type === "tool_result") : [],
      );
      // Each request carries the whole conversation: record only what is new.
      for (const block of toolResults.slice(results.length)) {
        results.push({ content: textOf(block.content), isError: block.is_error === true });
      }
      const step = toolResults.length;
      const hasBash = (json.tools ?? []).some((tool) => tool.name === "Bash");
      const call = hasBash ? calls[step] : undefined;
      const block = call === undefined
        ? { type: "text", text: "done" }
        : {
            type: "tool_use",
            id: `toolu_${step}`,
            name: "Bash",
            input: {
              command: call.command,
              description: `check ${step}`,
              timeout: 600000,
              ...(call.dangerouslyDisableSandbox ? { dangerouslyDisableSandbox: true } : {}),
              ...(call.runInBackground ? { run_in_background: true } : {}),
            },
          };
      const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
      if (!json.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(message([block], stop)));
        return;
      }
      const events: Array<[string, object]> = [["message_start", { message: message([], null) }]];
      if (block.type === "tool_use") {
        events.push(["content_block_start", { index: 0, content_block: { ...block, input: {} } }]);
        events.push(["content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]);
      } else {
        events.push(["content_block_start", { index: 0, content_block: { type: "text", text: "" } }]);
        events.push(["content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } }]);
      }
      events.push(
        ["content_block_stop", { index: 0 }],
        ["message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", {}],
      );
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [type, data] of events) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.end();
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        results,
        close: () => new Promise((done) => server.close(() => done())),
      });
    }),
  );
};
