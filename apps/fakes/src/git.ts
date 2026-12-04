/**
 * Bare repositories for the fake GitHub: run `git`, seed repositories, and
 * serve smart-HTTP by running `git http-backend` as a CGI.
 */
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export class GitFailed extends Schema.TaggedError<GitFailed>()("GitFailed", { message: Schema.String }) {}

const ISOLATED = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
} as const;

const Inherited = Config.all({
  PATH: Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin")),
  HOME: Config.String("HOME").pipe(Config.withDefault("/tmp")),
});

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface RepoOptions {
  readonly branch?: string;
  readonly files?: Readonly<Record<string, string>>;
}

/** One request for `git http-backend`. */
export interface CgiRequest {
  readonly method: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
  /** `/<owner>/<repo>.git/<rest>`. */
  readonly pathInfo: string;
  readonly remoteUser: string;
}

/** `git`, isolated from the user's own configuration. */
export class GitCli extends Context.Service<
  GitCli,
  {
    /** A non-zero exit is a result, not an error. */
    readonly run: (args: ReadonlyArray<string>, options?: GitOptions) => Effect.Effect<GitResult, GitFailed>;
    /** The standard output. */
    readonly must: (args: ReadonlyArray<string>, options?: GitOptions) => Effect.Effect<string, GitFailed>;
    readonly cgi: (gitRoot: string, request: CgiRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, GitFailed>;
  }
>()("@sortie/fakes/GitCli") {}

const bytesOf = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => new Uint8Array(Buffer.concat([...chunks]))));

const layerGitCliOn: Layer.Layer<GitCli, Config.ConfigError, ChildProcessSpawner> = Layer.effect(
  GitCli,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner;
    const inherited = yield* Inherited;

    const spawn = (args: ReadonlyArray<string>, options: GitOptions, stdin: Uint8Array) =>
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", args, {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            env: { ...inherited, ...ISOLATED, ...options.env },
            extendEnv: false,
            stdin: stdin.byteLength === 0 ? "ignore" : Stream.make(stdin),
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [bytesOf(child.stdout), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, exitCode: Number(exitCode) };
      }).pipe(
        Effect.scoped,
        Effect.mapError((error) => new GitFailed({ message: `git ${args.join(" ")}: ${error.message}` })),
      );

    const run: GitCli["Service"]["run"] = (args, options = {}) =>
      spawn(args, options, new Uint8Array()).pipe(
        Effect.map(({ stdout, ...rest }) => ({ ...rest, stdout: new TextDecoder().decode(stdout) })),
      );

    return GitCli.of({
      run,
      must: (args, options) =>
        run(args, options).pipe(
          Effect.flatMap(({ exitCode, stdout, stderr }) =>
            exitCode === 0
              ? Effect.succeed(stdout)
              : Effect.fail(new GitFailed({ message: `git ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}` })),
          ),
        ),
      cgi: (gitRoot, request) =>
        Effect.gen(function* () {
          const encoding = request.headers["content-encoding"];
          const protocol = request.headers["git-protocol"];
          const { stdout, stderr, exitCode } = yield* spawn(
            ["http-backend"],
            {
              env: {
                GIT_PROJECT_ROOT: gitRoot,
                GIT_HTTP_EXPORT_ALL: "1",
                GIT_HTTP_MAX_REQUEST_BUFFER: String(200 * 1024 * 1024),
                PATH_INFO: request.pathInfo,
                QUERY_STRING: request.query,
                REQUEST_METHOD: request.method,
                CONTENT_TYPE: request.headers["content-type"] ?? "",
                CONTENT_LENGTH: String(request.body.byteLength),
                REMOTE_USER: request.remoteUser,
                REMOTE_ADDR: "127.0.0.1",
                SERVER_PROTOCOL: "HTTP/1.1",
                GATEWAY_INTERFACE: "CGI/1.1",
                ...(encoding === undefined ? {} : { HTTP_CONTENT_ENCODING: encoding }),
                ...(protocol === undefined ? {} : { GIT_PROTOCOL: protocol }),
              },
            },
            request.body,
          );
          if (stderr.trim()) yield* Effect.logWarning(`[fake-github] git http-backend: ${stderr.trim()}`);
          if (exitCode !== 0 && stdout.byteLength === 0) {
            return HttpServerResponse.text(`git http-backend failed: ${stderr}`, { status: 500 });
          }
          return cgiToResponse(stdout);
        }),
    });
  }),
);

export const layerGitCli: Layer.Layer<GitCli> = Layer.orDie(layerGitCliOn.pipe(Layer.provide(BunServices.layer)));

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

/** The bare repositories under one directory. */
export class GitRepos extends Context.Service<
  GitRepos,
  {
    readonly root: string;
    readonly exists: (owner: string, name: string) => Effect.Effect<boolean>;
    /**
     * Create a bare repository with one branch holding `files`, unless it
     * exists; tells whether it did. Receive-pack is enabled in its config.
     */
    readonly ensure: (owner: string, name: string, options?: RepoOptions) => Effect.Effect<boolean, GitFailed>;
    /** `{ branch: sha }`. */
    readonly branches: (owner: string, name: string) => Effect.Effect<Readonly<Record<string, string>>, GitFailed>;
    readonly defaultBranch: (owner: string, name: string) => Effect.Effect<string, GitFailed>;
    readonly serve: (request: CgiRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, GitFailed>;
  }
>()("@sortie/fakes/GitRepos") {}

const layerGitReposOn = (root: string): Layer.Layer<GitRepos, never, GitCli | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    GitRepos,
    Effect.gen(function* () {
      const git = yield* GitCli;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pathOf = (owner: string, name: string) => path.join(root, owner, `${name}.git`);
      const exists = (owner: string, name: string) =>
        fs.exists(path.join(pathOf(owner, name), "HEAD")).pipe(Effect.orElseSucceed(() => false));
      const onDisk = Effect.mapError((error: { readonly message: string }) => new GitFailed({ message: error.message }));

      const create = (owner: string, name: string, options: RepoOptions) =>
        Effect.gen(function* () {
          const branch = options.branch ?? "main";
          const bare = pathOf(owner, name);
          yield* fs.makeDirectory(path.dirname(bare), { recursive: true });
          yield* git.must(["init", "--bare", "--initial-branch", branch, bare]);
          yield* git.must(["config", "http.receivepack", "true"], { cwd: bare });
          yield* git.must(["config", "receive.denyDeleteCurrent", "true"], { cwd: bare });
          const work = yield* fs.makeTempDirectoryScoped({ prefix: "fake-github-seed-" });
          for (const [file, content] of Object.entries(options.files ?? sampleProjectFiles(owner, name))) {
            const target = path.join(work, file);
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            yield* fs.writeFileString(target, content);
          }
          yield* git.must(["init", "--initial-branch", branch], { cwd: work });
          yield* git.must(["add", "-A"], { cwd: work });
          yield* git.must(["-c", "commit.gpgsign=false", "commit", "-m", "Initial commit"], { cwd: work, env: SEED_AUTHOR });
          yield* git.must(["push", bare, `HEAD:refs/heads/${branch}`], { cwd: work });
        }).pipe(Effect.scoped, onDisk);

      return GitRepos.of({
        root,
        exists,
        ensure: (owner, name, options = {}) =>
          exists(owner, name).pipe(
            Effect.flatMap((there) => (there ? Effect.succeed(false) : create(owner, name, options).pipe(Effect.as(true)))),
          ),
        branches: (owner, name) =>
          git.must(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], { cwd: pathOf(owner, name) }).pipe(
            Effect.map((out) =>
              Object.fromEntries(
                out.split("\n").flatMap((line) => {
                  const [branch, sha] = line.trim().split(" ");
                  return branch && sha ? [[branch, sha]] : [];
                }),
              ),
            ),
          ),
        defaultBranch: (owner, name) =>
          git.must(["symbolic-ref", "--short", "HEAD"], { cwd: pathOf(owner, name) }).pipe(Effect.map((out) => out.trim())),
        serve: (request) => git.cgi(root, request),
      });
    }),
  );

export const layerGitRepos = (root: string): Layer.Layer<GitRepos> =>
  layerGitReposOn(root).pipe(Layer.provide([layerGitCli, BunServices.layer]));

const CRLF2 = [13, 10, 13, 10];
const LF2 = [10, 10];

const indexOfSeq = (haystack: Uint8Array, needle: ReadonlyArray<number>): number => {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};

/** Split CGI output into a response (`Status:` header → status code). */
export const cgiToResponse = (output: Uint8Array): HttpServerResponse.HttpServerResponse => {
  const crlf = indexOfSeq(output, CRLF2);
  const lf = indexOfSeq(output, LF2);
  const short = crlf === -1 || (lf !== -1 && lf < crlf);
  const split = short ? lf : crlf;
  if (split === -1) return HttpServerResponse.text("malformed CGI response", { status: 502 });
  const fields = new TextDecoder()
    .decode(output.subarray(0, split))
    .split(/\r?\n/)
    .flatMap((line): ReadonlyArray<readonly [string, string]> => {
      const colon = line.indexOf(":");
      return colon <= 0 ? [] : [[line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]];
    });
  const given = /^\d{3}/.exec(fields.find(([name]) => name === "status")?.[1] ?? "")?.[0];
  const status = given === undefined ? 200 : Number(given);
  const { "content-type": contentType, ...headers } = Object.fromEntries(fields.filter(([name]) => name !== "status"));
  if (status === 204 || status === 304) return HttpServerResponse.empty({ status, headers });
  return HttpServerResponse.uint8Array(output.slice(split + (short ? 2 : 4)), {
    status,
    headers,
    contentType: contentType ?? "application/octet-stream",
  });
};

// For code that is not an effect.
export const isolatedGitEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...Effect.runSync(Inherited),
  ...ISOLATED,
  ...extra,
});
export const git = (args: ReadonlyArray<string>, options?: GitOptions): Promise<GitResult> =>
  Effect.runPromise(GitCli.use((cli) => cli.run(args, options)).pipe(Effect.provide(layerGitCli)));
