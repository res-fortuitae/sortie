/** Small helpers shared by the fake servers. */

export interface FakeServer<State> {
  /** Base URL, e.g. `http://localhost:4101`. */
  readonly url: string;
  readonly port: number;
  readonly state: State;
  readonly stop: () => Promise<void>;
}

export interface ListenOptions {
  /** 0 picks a free port (tests). */
  readonly port?: number;
  /** Bind address. Defaults to `0.0.0.0` so containers can reach the fakes. */
  readonly hostname?: string;
  /** Host used in the advertised `url`. Defaults to `localhost`. */
  readonly publicHost?: string;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

export const redirect = (location: string): Response => new Response(null, { status: 302, headers: { location } });

/** Parse a JSON or `application/x-www-form-urlencoded` body into a flat record. */
export const readParams = async (request: Request): Promise<Record<string, string>> => {
  const text = await request.text();
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("json") || text.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, typeof v === "string" ? v : String(v)]));
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
};

export const bearer = (request: Request): string | undefined => {
  const header = request.headers.get("authorization");
  if (!header) return undefined;
  const match = /^(?:Bearer|token)\s+(.+)$/i.exec(header);
  return (match?.[1] ?? header).trim() || undefined;
};

export const randomId = (prefix: string, bytes = 12): string =>
  `${prefix}${Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("")}`;

export const serve = <State>(
  options: ListenOptions,
  defaultPort: number,
  state: State,
  fetch: (request: Request) => Response | Promise<Response>,
): FakeServer<State> => {
  const server = Bun.serve({
    port: options.port ?? defaultPort,
    hostname: options.hostname ?? "0.0.0.0",
    idleTimeout: 255,
    fetch: async (request) => {
      try {
        return await fetch(request);
      } catch (error) {
        console.error(`[fake] ${request.method} ${request.url} failed`, error);
        return json({ message: `fake server error: ${String(error)}` }, 500);
      }
    },
  });
  const port = server.port ?? 0;
  return {
    url: `http://${options.publicHost ?? "localhost"}:${port}`,
    port,
    state,
    stop: async () => {
      await server.stop(true);
    },
  };
};
