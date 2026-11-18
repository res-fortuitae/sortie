/**
 * Bare-repo helpers for the fake GitHub: run `git`, seed repositories, and
 * serve smart-HTTP by spawning `git http-backend` as a CGI.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Environment that isolates every git invocation from the user's own config. */
export const isolatedGitEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
  HOME: process.env["HOME"] ?? tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...extra,
});

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export const git = async (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
): Promise<GitResult> => {
  const proc = Bun.spawn(["git", ...args], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: isolatedGitEnv(options.env),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
};

export const gitOrThrow = async (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
): Promise<string> => {
  const result = await git(args, options);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
};

const SEED_AUTHOR = {
  GIT_AUTHOR_NAME: "Fake GitHub",
  GIT_AUTHOR_EMAIL: "seed@fake-github.local",
  GIT_COMMITTER_NAME: "Fake GitHub",
  GIT_COMMITTER_EMAIL: "seed@fake-github.local",
};

export const sampleProjectFiles = (owner: string, name: string): Record<string, string> => ({
  "README.md": `# ${owner}/${name}\n\nA tiny TypeScript project served by the local fake GitHub.\n`,
  "package.json": `${JSON.stringify(
    {
      name,
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: { start: "bun run src/index.ts", test: "bun test" },
    },
    null,
    2,
  )}\n`,
  "src/index.ts": `export const greet = (name: string): string => \`Hello, \${name}!\`;\n\nconsole.log(greet("world"));\n`,
});

export const repoPath = (gitRoot: string, owner: string, name: string): string => join(gitRoot, owner, `${name}.git`);

export const repoExists = (gitRoot: string, owner: string, name: string): boolean =>
  existsSync(join(repoPath(gitRoot, owner, name), "HEAD"));

/**
 * Create a bare repo `owner/name` with `branch` holding `files`, unless it
 * already exists. Receive-pack is enabled in the repo config.
 */
export const ensureRepo = async (
  gitRoot: string,
  owner: string,
  name: string,
  options: { readonly branch?: string; readonly files?: Record<string, string> } = {},
): Promise<boolean> => {
  if (repoExists(gitRoot, owner, name)) return false;
  const branch = options.branch ?? "main";
  const bare = repoPath(gitRoot, owner, name);
  mkdirSync(dirname(bare), { recursive: true });
  await gitOrThrow(["init", "--bare", "--initial-branch", branch, bare]);
  await gitOrThrow(["config", "http.receivepack", "true"], { cwd: bare });
  await gitOrThrow(["config", "receive.denyDeleteCurrent", "true"], { cwd: bare });

  const work = mkdtempSync(join(tmpdir(), "fake-github-seed-"));
  try {
    for (const [file, content] of Object.entries(options.files ?? sampleProjectFiles(owner, name))) {
      const target = join(work, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    await gitOrThrow(["init", "--initial-branch", branch], { cwd: work });
    await gitOrThrow(["add", "-A"], { cwd: work });
    await gitOrThrow(["-c", "commit.gpgsign=false", "commit", "-m", "Initial commit"], { cwd: work, env: SEED_AUTHOR });
    await gitOrThrow(["push", bare, `HEAD:refs/heads/${branch}`], { cwd: work });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return true;
};

/** `{ branch: sha }` for every branch of a bare repo. */
export const listBranches = async (gitRoot: string, owner: string, name: string): Promise<Record<string, string>> => {
  const out = await gitOrThrow(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], {
    cwd: repoPath(gitRoot, owner, name),
  });
  const refs: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const [branch, sha] = line.trim().split(" ");
    if (branch && sha) refs[branch] = sha;
  }
  return refs;
};

const CRLF2 = [13, 10, 13, 10];
const LF2 = [10, 10];

const indexOfSeq = (haystack: Uint8Array, needle: ReadonlyArray<number>): number => {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};

/** Split CGI output into a Response (`Status:` header → status code). */
export const cgiToResponse = (output: Uint8Array): Response => {
  let split = indexOfSeq(output, CRLF2);
  let sepLength = 4;
  const lf = indexOfSeq(output, LF2);
  if (split === -1 || (lf !== -1 && lf < split)) {
    split = lf;
    sepLength = 2;
  }
  if (split === -1) return new Response("malformed CGI response", { status: 502 });
  const headerText = new TextDecoder().decode(output.subarray(0, split));
  const body = output.slice(split + sepLength);
  const headers = new Headers();
  let status = 200;
  let statusText = "OK";
  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key.toLowerCase() === "status") {
      const match = /^(\d{3})\s*(.*)$/.exec(value);
      if (match) {
        status = Number(match[1]);
        statusText = match[2] ?? "";
      }
    } else {
      headers.append(key, value);
    }
  }
  const noBody = status === 204 || status === 304;
  return new Response(noBody ? null : body, { status, statusText, headers });
};

/** Serve one smart-HTTP request (`pathInfo` = `/<owner>/<repo>.git/<rest>`) via `git http-backend`. */
export const httpBackend = async (
  gitRoot: string,
  request: Request,
  pathInfo: string,
  remoteUser: string,
): Promise<Response> => {
  const url = new URL(request.url);
  const body = request.method === "GET" || request.method === "HEAD" ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
  const env: Record<string, string> = {
    GIT_PROJECT_ROOT: gitRoot,
    GIT_HTTP_EXPORT_ALL: "1",
    GIT_HTTP_MAX_REQUEST_BUFFER: String(200 * 1024 * 1024),
    PATH_INFO: pathInfo,
    QUERY_STRING: url.search.replace(/^\?/, ""),
    REQUEST_METHOD: request.method,
    CONTENT_TYPE: request.headers.get("content-type") ?? "",
    CONTENT_LENGTH: String(body.byteLength),
    REMOTE_USER: remoteUser,
    REMOTE_ADDR: "127.0.0.1",
    SERVER_PROTOCOL: "HTTP/1.1",
    GATEWAY_INTERFACE: "CGI/1.1",
  };
  const encoding = request.headers.get("content-encoding");
  if (encoding) env["HTTP_CONTENT_ENCODING"] = encoding;
  const protocol = request.headers.get("git-protocol");
  if (protocol) env["GIT_PROTOCOL"] = protocol;

  const proc = Bun.spawn(["git", "http-backend"], {
    env: isolatedGitEnv(env),
    stdin: body,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (stderr.trim()) console.warn(`[fake-github] git http-backend: ${stderr.trim()}`);
  if (exitCode !== 0 && stdout.byteLength === 0) {
    return new Response(`git http-backend failed: ${stderr}`, { status: 500 });
  }
  return cgiToResponse(new Uint8Array(stdout));
};
