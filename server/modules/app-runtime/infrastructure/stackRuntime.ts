import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type AddressInfo } from "node:net";
import path from "node:path";
import {
  DEPENDENCY_FILES, expandCommand, formatCommand, GENERATED_DIRS, resolveEntry, runtimePlan, TOOLCHAIN_CACHE_ENV,
  type ComponentRuntime, type RuntimeCommand, type RuntimeMode, type RuntimeToolchain,
} from "../../../../contracts/componentRuntime.js";
import { COMPONENTS_MANIFEST, componentFiles, layoutOf, runtimeComponents, type ProjectComponent } from "../../../../contracts/projectLayout.js";
import type { BuildProblem, FileMap } from "../domain/publication.js";
import type { LanguageSandboxMode, SandboxSpec } from "./languageSandbox.js";

type Env = "preview" | "published";
type Mode = Exclude<LanguageSandboxMode, "off">;
export interface StackUser { id: string; email: string; name?: string | null; role?: string | null }
export interface StackRequest {
  projectId: string;
  env: Env;
  base: string;
  files: FileMap;
  component: ProjectComponent;
  /** Path the component receives: after /_api/<route> for an api, the whole path for a web component. */
  path: string;
  user: StackUser | null;
}
export interface StackRuntimeOptions {
  /** Per-project workspaces live under `<root>/stacks/`. */
  root: string;
  mode(): LanguageSandboxMode;
  maxProcesses: number;
  idleMs: number;
  buildTimeoutMs: number;
  startTimeoutMs: number;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  spawn(spec: SandboxSpec, mode: Mode): ChildProcess;
  /** Null when the sandbox and the toolchain are usable; otherwise why not. */
  unavailable(toolchain: RuntimeToolchain, mode: LanguageSandboxMode): Promise<string | null>;
  secrets(projectId: string, env: Env): Promise<Record<string, string>>;
  bridge: { url(): Promise<string>; grant(projectId: string, env: Env): string; revoke(token: string): void };
  log(projectId: string, entry: { env: Env; level: "info" | "error"; source: "endpoint" | "build"; message: string }): void;
}

/** Where the component's folder is mounted inside the sandbox. */
export const STACK_WORK_DIR = "/app";
/** Toolchains installed under /usr/local by the image (Go, rustup) are outside the default PATH. */
const SANDBOX_PATH = "/usr/local/go/bin:/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin";
const KEPT_BUILDS = 2;
const MAX_OUTPUT = 256 * 1024;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "host", "content-length", "cookie"]);

interface Setup { ok: boolean; problems: BuildProblem[]; dir: string; transient?: boolean }
interface Proc {
  /** Content key of what it serves (prod) or "dev" (the dev server follows the synced files). */
  key: string;
  depsKey: string;
  child: ChildProcess;
  port: number;
  dataToken: string;
  proxyToken: string;
  lastUsed: number;
  inFlight: number;
  exited: boolean;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const json = (data: unknown, status: number) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const generated = (rel: string) => GENERATED_DIRS.includes(rel.split("/")[0]!);

/** Source files of the component that go into its workspace (never generated folders). */
export function stackSources(files: FileMap, component: ProjectComponent): FileMap {
  const out: FileMap = {};
  for (const [rel, content] of Object.entries(componentFiles(files, component))) if (!generated(rel) && !rel.startsWith("static/__dev/")) out[rel] = content;
  return out;
}

export function stackKey(sources: FileMap, runtime: ComponentRuntime) {
  return hash(JSON.stringify(runtime) + "\0" + Object.keys(sources).sort().map((f) => `${f}\0${sources[f]}`).join("\0")).slice(0, 32);
}

export function depsKey(sources: FileMap, runtime: ComponentRuntime) {
  const deps = DEPENDENCY_FILES[runtime.toolchain];
  return hash(JSON.stringify(runtime.commands.install) + "\0" + deps.map((f) => `${f}\0${sources[f] ?? ""}`).join("\0")).slice(0, 32);
}

/** Expands `*` in the last segment of an argument against the workspace (e.g. target/*.jar). */
async function resolveGlobs(args: string[], dir: string): Promise<string[]> {
  return Promise.all(args.map(async (arg) => {
    if (!arg.includes("*") || arg.includes("://")) return arg;
    const slash = arg.lastIndexOf("/");
    const folder = slash < 0 ? "" : arg.slice(0, slash), pattern = arg.slice(slash + 1);
    if (folder.includes("*")) return arg;
    const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
    const names = (await readdir(path.join(dir, folder)).catch(() => [] as string[]))
      .filter((n) => re.test(n) && !/-plain\.jar$|\.original$/.test(n)).sort();
    return names[0] ? (folder ? `${folder}/${names[0]}` : names[0]) : arg;
  }));
}

/**
 * Brings up forja.json components that declare a "runtime" (Next.js, TanStack Start, Express,
 * FastAPI, Go, Rust, Spring Boot…) inside the language sandbox, and proxies their requests.
 *
 * - Preview runs the stack's dev command on a workspace kept in sync with the project: a source
 *   change is written in place (the dev server reloads it), a dependency change re-runs install
 *   and restarts it. Stacks without a dev command build and start like production.
 * - Published (and check_build) runs install + build in a fresh folder per content key, then the
 *   start command. A new build takes traffic once it answers; the old process finishes its requests.
 *
 * One process per project, environment and component; idle ones stop, at most `maxProcesses` run.
 */
export class StackRuntime {
  private readonly setups = new Map<string, Promise<Setup>>();
  private readonly procs = new Map<string, Proc>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Last content synced into each dev workspace: path → hash. */
  private readonly synced = new Map<string, Map<string, string>>();
  private buildQueue: Promise<unknown> = Promise.resolve();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(private readonly o: StackRuntimeOptions) {}

  /** Install/build problems of every runtime component (the production build, shared with publishing). */
  async problems(files: FileMap, projectId?: string): Promise<BuildProblem[]> {
    if (!projectId) return [];
    const out: BuildProblem[] = [];
    for (const component of runtimeComponents(layoutOf(files))) {
      const runtime = component.runtime!;
      const reason = await this.o.unavailable(runtime.toolchain, this.o.mode());
      if (reason) { out.push({ file: COMPONENTS_MANIFEST, text: `${component.name} (${runtime.stack}): ${reason}` }); continue; }
      out.push(...(await this.prodSetup(projectId, component, stackSources(files, component))).problems);
    }
    return out;
  }

  async handle(req: Request, input: StackRequest): Promise<Response> {
    const { component } = input;
    const runtime = component.runtime!;
    const label = `${component.name} (${runtime.stack})`;
    const reason = await this.o.unavailable(runtime.toolchain, this.o.mode());
    if (reason) return json({ error: `${label} no puede ejecutarse: ${reason}` }, 503);
    if (Number(req.headers.get("content-length") ?? 0) > this.o.maxBodyBytes) return json({ error: "Petición demasiado grande" }, 413);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
    if (body && body.byteLength > this.o.maxBodyBytes) return json({ error: "Petición demasiado grande" }, 413);

    let proc: Proc;
    try {
      proc = await this.ensure(input);
    } catch (error) {
      const message = (error as Error).message;
      this.o.log(input.projectId, { env: input.env, level: "error", source: error instanceof StackSetupFailed ? "build" : "endpoint", message: `${label}: ${message}` });
      return json({ error: input.env === "preview" ? `${label}: ${message}` : "Error interno" }, error instanceof StackSetupFailed ? 500 : 502);
    }

    const headers = new Headers();
    for (const [k, v] of req.headers) if (!HOP_BY_HOP.has(k) && !k.startsWith("x-forja-")) headers.set(k, v);
    headers.set("x-forja-proxy-token", proc.proxyToken);
    headers.set("x-forja-env", input.env);
    headers.set("x-forja-base", input.base);
    const host = req.headers.get("host");
    if (host) headers.set("x-forwarded-host", host);
    headers.set("x-forwarded-proto", new URL(req.url).protocol.replace(":", ""));
    if (input.user) headers.set("x-forja-user", Buffer.from(JSON.stringify(input.user)).toString("base64url"));
    const search = new URL(req.url).search;
    proc.inFlight++;
    proc.lastUsed = Date.now();
    try {
      const res = await fetch(`http://127.0.0.1:${proc.port}${input.path}${search}`, {
        method: req.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(this.o.requestTimeoutMs),
      });
      const out = new Headers();
      for (const [k, v] of res.headers) {
        // fetch already decoded the body; the length and encoding no longer describe it.
        if (HOP_BY_HOP.has(k) || k === "content-encoding" || k === "set-cookie") continue;
        out.set(k, v);
      }
      // Apps cannot overwrite the platform's own session cookies.
      for (const c of res.headers.getSetCookie()) if (!/^\s*forja_/i.test(c)) out.append("set-cookie", c);
      // Streamed: server-rendered pages and SSE flow as the framework writes them.
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
    } catch (error) {
      const message = `${req.method} ${input.path}: ${(error as Error).message}`;
      this.o.log(input.projectId, { env: input.env, level: "error", source: "endpoint", message: `${label}: ${message}` });
      return json({ error: input.env === "preview" ? message : "Error interno" }, 502);
    } finally {
      proc.inFlight--;
      proc.lastUsed = Date.now();
    }
  }

  stopProject(projectId: string) {
    for (const [slot, proc] of this.procs) if (slot.startsWith(`${projectId}:`)) this.stopProc(slot, proc);
  }

  async removeProject(projectId: string) {
    this.stopProject(projectId);
    for (const key of [...this.setups.keys()]) if (key.startsWith(`${projectId}:`)) this.setups.delete(key);
    for (const key of [...this.synced.keys()]) if (key.startsWith(this.projectDir(projectId))) this.synced.delete(key);
    await rm(this.projectDir(projectId), { recursive: true, force: true }).catch(() => {});
  }

  stopAll() {
    for (const [slot, proc] of this.procs) this.stopProc(slot, proc);
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  snapshot() {
    return [...this.procs].map(([slot, p]) => ({ key: slot, pid: p.child.pid ?? null, port: p.port, inFlight: p.inFlight, build: p.key }));
  }

  // --- Workspaces ----------------------------------------------------------------------

  private projectDir(projectId: string) {
    return path.join(this.o.root, "stacks", hash(projectId).slice(0, 24));
  }

  private componentDir(projectId: string, component: ProjectComponent) {
    return path.join(this.projectDir(projectId), component.name);
  }

  /** Runs `fn` alone for `key` (one start/sync at a time per process slot). */
  private serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.locks.set(key, next);
    void next.finally(() => { if (this.locks.get(key) === next) this.locks.delete(key); }).catch(() => {});
    return next;
  }

  /** Writes changed files and deletes removed ones; generated folders (node_modules, target…) are kept. */
  private async sync(dir: string, sources: FileMap) {
    let known = this.synced.get(dir);
    if (!known) {
      known = new Map();
      this.synced.set(dir, known);
      // First sync after a restart: forget what an older process wrote.
      for (const name of await readdir(dir).catch(() => [] as string[])) if (!GENERATED_DIRS.includes(name)) await rm(path.join(dir, name), { recursive: true, force: true });
    }
    for (const [rel, content] of Object.entries(sources)) {
      const h = hash(content);
      if (known.get(rel) === h) continue;
      const target = path.resolve(dir, ...rel.split("/"));
      if (!target.startsWith(dir + path.sep)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content.startsWith("base64:") ? Buffer.from(content.slice(7), "base64") : content);
      known.set(rel, h);
    }
    for (const rel of [...known.keys()]) {
      if (rel in sources) continue;
      await unlink(path.resolve(dir, ...rel.split("/"))).catch(() => {});
      known.delete(rel);
    }
  }

  private env(component: ProjectComponent, mode: RuntimeMode, dir: string, extra: Record<string, string>): Record<string, string> {
    const runtime = component.runtime!;
    const sandbox = this.o.mode() === "bwrap";
    const work = sandbox ? STACK_WORK_DIR : dir;
    const caches = Object.fromEntries(Object.entries(TOOLCHAIN_CACHE_ENV[runtime.toolchain]).map(([k, v]) =>
      [k, v.replace(/\.forja\/cache\/\S+/g, (rel) => `${work}/${rel}`)]));
    return {
      ...(sandbox ? { PATH: SANDBOX_PATH, RUSTUP_HOME: "/usr/local/rustup" } : {}),
      ...caches,
      ...runtime.env,
      ...extra,
      NODE_ENV: mode === "dev" ? "development" : "production",
      BASE_PATH: component.kind === "web" && component.mount !== "/" ? component.mount : "",
      FORJA_BASE_PATH: component.kind === "web" && component.mount !== "/" ? component.mount : "",
    };
  }

  private vars(component: ProjectComponent, sources: FileMap, port: number) {
    return {
      PORT: port, HOST: "127.0.0.1",
      BASE_PATH: component.kind === "web" && component.mount !== "/" ? component.mount : "",
      ENTRY: resolveEntry(component.runtime!, sources),
    };
  }

  /** Runs setup steps in `dir`; problems name the component and the failing command. */
  private async runSteps(projectId: string, component: ProjectComponent, steps: RuntimeCommand[], dir: string, sources: FileMap, mode: RuntimeMode): Promise<BuildProblem[] & { transient?: boolean }> {
    const deadline = Date.now() + this.o.buildTimeoutMs;
    const env = this.env(component, mode, dir, {});
    for (const step of steps) {
      const command = await resolveGlobs(expandCommand(step, this.vars(component, sources, 0)), dir);
      const left = deadline - Date.now();
      const { code, output, timedOut } = await this.exec({ command, cwd: STACK_WORK_DIR, env, mounts: [{ host: dir, target: STACK_WORK_DIR, writable: true }] }, Math.max(left, 1000));
      const what = `${component.name}: \`${formatCommand(step)}\``;
      if (timedOut) return Object.assign([{ file: COMPONENTS_MANIFEST, text: `${what} tardó más de ${Math.round(this.o.buildTimeoutMs / 60_000)} min y se detuvo.` }], { transient: true });
      if (code === null) return Object.assign([{ file: COMPONENTS_MANIFEST, text: `${what} no se pudo ejecutar: ${output.trim().slice(-500)}` }], { transient: true });
      if (code !== 0) return [{ file: COMPONENTS_MANIFEST, text: `${what} falló (código ${code}):\n${output.trim().slice(-2000)}` }];
      this.o.log(projectId, { env: mode === "dev" ? "preview" : "published", level: "info", source: "build", message: `${what} ✓` });
    }
    return [];
  }

  /** install + build of one content key, in its own folder; shared by check_build and publishing. */
  private prodSetup(projectId: string, component: ProjectComponent, sources: FileMap): Promise<Setup> {
    const key = stackKey(sources, component.runtime!);
    const id = `${projectId}:${component.name}:${key}`;
    let pending = this.setups.get(id);
    if (!pending) {
      const dir = path.join(this.componentDir(projectId, component), "builds", key);
      const turn = this.buildQueue.then(async (): Promise<Setup> => {
        if (await exists(path.join(dir, ".forja", "ready"))) return { ok: true, problems: [], dir };
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        this.synced.delete(dir);
        await this.sync(dir, sources);
        this.synced.delete(dir);
        const problems = await this.runSteps(projectId, component, runtimePlan(component.runtime!, "prod").setup, dir, sources, "prod");
        if (problems.length) return { ok: false, problems, dir, transient: problems.transient };
        await mkdir(path.join(dir, ".forja"), { recursive: true });
        await writeFile(path.join(dir, ".forja", "ready"), new Date().toISOString());
        await this.prune(path.dirname(dir));
        return { ok: true, problems: [], dir };
      });
      // Installs and builds are heavy: one at a time on this host.
      this.buildQueue = turn.catch(() => {});
      pending = turn;
      this.setups.set(id, pending);
      pending.then((s) => { if (s.transient || !s.ok) this.setups.delete(id); }, () => this.setups.delete(id));
      if (this.setups.size > 64) this.setups.delete(this.setups.keys().next().value!);
    }
    return pending;
  }

  /** Keeps the newest builds and the ones a running process uses. */
  private async prune(root: string) {
    const inUse = new Set([...this.procs.values()].map((p) => p.key));
    const entries = await Promise.all((await readdir(root).catch(() => [] as string[])).map(async (name) => ({ name, at: (await stat(path.join(root, name))).mtimeMs })));
    for (const old of entries.sort((a, b) => b.at - a.at).slice(KEPT_BUILDS)) {
      if (!inUse.has(old.name)) await rm(path.join(root, old.name), { recursive: true, force: true }).catch(() => {});
    }
  }

  private exec(spec: SandboxSpec, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean }> {
    const mode = this.o.mode();
    if (mode === "off") return Promise.resolve({ code: null, output: "los runtimes de otros lenguajes están desactivados", timedOut: false });
    return new Promise((resolve) => {
      let child: ChildProcess;
      try { child = this.o.spawn(spec, mode); } catch (error) { resolve({ code: null, output: (error as Error).message, timedOut: false }); return; }
      let output = "";
      let timedOut = false;
      const append = (d: Buffer) => { output = (output + d.toString()).slice(-MAX_OUTPUT); };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
      child.once("error", (error) => { clearTimeout(timer); resolve({ code: null, output: output + error.message, timedOut }); });
      child.once("close", (code) => { clearTimeout(timer); resolve({ code, output, timedOut }); });
    });
  }

  // --- Processes -----------------------------------------------------------------------

  private ensure(input: StackRequest): Promise<Proc> {
    const slot = `${input.projectId}:${input.env}:${input.component.name}`;
    const runtime = input.component.runtime!;
    const sources = stackSources(input.files, input.component);
    const dev = input.env === "preview" && !!runtime.commands.dev;
    const key = dev ? "dev" : stackKey(sources, runtime);
    const deps = depsKey(sources, runtime);
    const current = this.procs.get(slot);
    // Fast path: same build, or a dev server whose files and dependencies are already in place.
    if (current && !current.exited && current.key === key && current.depsKey === deps && (!dev || this.inSync(this.devDir(input), sources))) {
      return Promise.resolve(current);
    }
    return this.serialized(slot, async () => {
      const running = this.procs.get(slot);
      if (dev) {
        const dir = this.devDir(input);
        await mkdir(dir, { recursive: true });
        await this.sync(dir, sources);
        if (running && !running.exited && running.key === "dev" && running.depsKey === deps) return running;
        // Dependencies changed (or nothing runs yet): stop, install, start again.
        if (running) this.stopProc(slot, running);
        const stamp = path.join(dir, ".forja", "deps");
        if ((await readFile(stamp, "utf8").catch(() => "")) !== deps) {
          const problems = await this.runSteps(input.projectId, input.component, runtimePlan(runtime, "dev").setup, dir, sources, "dev");
          if (problems.length) throw new StackSetupFailed(problems.map((p) => p.text).join("\n"));
          await mkdir(path.dirname(stamp), { recursive: true });
          await writeFile(stamp, deps);
        }
        return this.start(input, slot, "dev", deps, dir, runtimePlan(runtime, "dev").serve, sources, "dev");
      }
      if (running && !running.exited && running.key === key) return running;
      const setup = await this.prodSetup(input.projectId, input.component, sources);
      if (!setup.ok) throw new StackSetupFailed(setup.problems.map((p) => p.text).join("\n"));
      return this.start(input, slot, key, deps, setup.dir, runtimePlan(runtime, "prod").serve, sources, "prod");
    });
  }

  private devDir(input: StackRequest) {
    return path.join(this.componentDir(input.projectId, input.component), "dev");
  }

  private inSync(dir: string, sources: FileMap) {
    const known = this.synced.get(dir);
    if (!known || known.size !== Object.keys(sources).length) return false;
    for (const [rel, content] of Object.entries(sources)) if (known.get(rel) !== hash(content)) return false;
    return true;
  }

  private async start(input: StackRequest, slot: string, key: string, deps: string, dir: string, serve: RuntimeCommand, sources: FileMap, mode: RuntimeMode): Promise<Proc> {
    this.evict(slot);
    const sandboxMode = this.o.mode();
    if (sandboxMode === "off") throw new Error("Los runtimes de otros lenguajes están desactivados.");
    const port = await freePort();
    const dataToken = this.o.bridge.grant(input.projectId, input.env);
    const proxyToken = randomBytes(24).toString("hex");
    const env = this.env(input.component, mode, dir, {
      ...await this.o.secrets(input.projectId, input.env),
      PORT: String(port), HOST: "127.0.0.1", HOSTNAME: "127.0.0.1", SERVER_PORT: String(port), SERVER_ADDRESS: "127.0.0.1",
      FORJA_ENV: input.env,
      FORJA_DATA_URL: await this.o.bridge.url(),
      FORJA_DATA_TOKEN: dataToken,
      FORJA_PROXY_TOKEN: proxyToken,
    });
    const command = await resolveGlobs(expandCommand(serve, this.vars(input.component, sources, port)), dir);
    const child = this.o.spawn({ command, cwd: STACK_WORK_DIR, env, mounts: [{ host: dir, target: STACK_WORK_DIR, writable: true }] }, sandboxMode);
    const proc: Proc = { key, depsKey: deps, child, port, dataToken, proxyToken, lastUsed: Date.now(), inFlight: 0, exited: false };
    let tail = "";
    const pipe = (level: "info" | "error") => (d: Buffer) => {
      const text = d.toString();
      tail = (tail + text).slice(-4000);
      for (const secret of [dataToken, proxyToken]) if (text.includes(secret)) return;
      this.o.log(input.projectId, { env: input.env, level, source: "endpoint", message: `${input.component.name}: ${text.trim().slice(0, 4000)}` });
    };
    child.stdout?.on("data", pipe("info"));
    child.stderr?.on("data", pipe("error"));
    const exited = new Promise<void>((resolve) => {
      const done = () => {
        proc.exited = true;
        this.o.bridge.revoke(dataToken);
        if (this.procs.get(slot) === proc) this.procs.delete(slot);
        resolve();
      };
      child.once("exit", done);
      child.once("error", (error) => { tail += error.message; done(); });
    });
    try {
      await waitForPort(port, this.o.startTimeoutMs, exited);
      if (input.component.runtime!.healthcheck) await waitForHealth(port, input.component.runtime!.healthcheck, this.o.startTimeoutMs, exited);
    } catch (error) {
      child.kill("SIGKILL");
      this.o.bridge.revoke(dataToken);
      throw new Error(`\`${formatCommand(serve)}\` no arrancó: ${(error as Error).message}\n${tail.slice(-1500)}`);
    }
    const previous = this.procs.get(slot);
    this.procs.set(slot, proc);
    if (previous && previous !== proc) this.retire(slot, previous);
    this.sweep();
    return proc;
  }

  /** Lets in-flight requests on a replaced process finish before stopping it. */
  private retire(slot: string, proc: Proc) {
    const stop = () => (proc.inFlight > 0 && !proc.exited ? setTimeout(stop, 500).unref() : this.stopProc(slot, proc));
    stop();
  }

  private evict(slot: string) {
    const others = [...this.procs].filter(([key]) => key !== slot);
    if (others.length < this.o.maxProcesses) return;
    const idle = others.filter(([, p]) => p.inFlight === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [key, proc] of idle.slice(0, others.length - this.o.maxProcesses + 1)) this.stopProc(key, proc);
  }

  private stopProc(slot: string, proc: Proc) {
    if (this.procs.get(slot) === proc) this.procs.delete(slot);
    this.o.bridge.revoke(proc.dataToken);
    if (!proc.exited) proc.child.kill("SIGTERM");
  }

  private sweep() {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const [slot, proc] of this.procs) if (proc.inFlight === 0 && now - proc.lastUsed > this.o.idleMs) this.stopProc(slot, proc);
      if (!this.procs.size && this.sweeper) { clearInterval(this.sweeper); this.sweeper = null; }
    }, Math.min(30_000, this.o.idleMs));
    this.sweeper.unref();
  }
}

export class StackSetupFailed extends Error {}

async function exists(file: string) {
  try { await stat(file); return true; } catch { return false; }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function deadOn(exited: Promise<void>) {
  const state = { dead: false };
  void exited.then(() => { state.dead = true; });
  return state;
}

async function waitForPort(port: number, timeoutMs: number, exited: Promise<void>) {
  const state = deadOn(exited);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.dead) throw new Error("el proceso terminó al arrancar");
    if (await new Promise<boolean>((resolve) => {
      const socket = createConnection({ port, host: "127.0.0.1" });
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    })) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no abrió el puerto en ${Math.round(timeoutMs / 1000)} s`);
}

async function waitForHealth(port: number, route: string, timeoutMs: number, exited: Promise<void>) {
  const state = deadOn(exited);
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    if (state.dead) throw new Error("el proceso terminó al arrancar");
    try {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
      await res.arrayBuffer().catch(() => {});
      if (res.status < 500) return;
      last = `respondió ${res.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${route} no respondió bien en ${Math.round(timeoutMs / 1000)} s (${last})`);
}
