import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cargoBinary, expandCommand, parseCommand, parseRuntime, resolveEntry, runtimePlan, RuntimeError } from "../../contracts/componentRuntime.js";
import { fileKind, fileSide, isProjectPath, layoutPages, layoutProblems, parseLayout, runtimeTarget } from "../../contracts/projectLayout.js";
import { spawnSandboxed } from "../../server/modules/app-runtime/infrastructure/languageSandbox.js";
import { RuntimeDataBridge } from "../../server/modules/app-runtime/infrastructure/runtimeDataBridge.js";
import { StackRuntime } from "../../server/modules/app-runtime/infrastructure/stackRuntime.js";
import { dockerInstruction, exportStandalone, stackDockerfile } from "../../server/modules/app-runtime/infrastructure/standaloneExport.js";

const manifest = (components: Record<string, unknown>) => JSON.stringify({ version: 1, components });

describe("runtime contract", () => {
  it("fills every phase from the stack's preset", () => {
    const next = parseRuntime({ stack: "nextjs" }, "web.runtime");
    expect(next.toolchain).toBe("node");
    expect(next.commands.install).toEqual([["npm", "install", "--no-audit", "--no-fund"]]);
    expect(next.commands.dev).toEqual(["node_modules/.bin/next", "dev", "--port", "$PORT", "--hostname", "$HOST"]);
    expect(next.commands.build).toEqual([["node_modules/.bin/next", "build"]]);
    expect(next.port).toBe(3000);
    // The short form is the stack alone.
    expect(parseRuntime("fastapi", "api.runtime").entry).toBe("main:app");
    expect(parseRuntime("spring-boot", "api.runtime").port).toBe(8080);
  });

  it("overrides only the phases it names, and null disables one", () => {
    const r = parseRuntime({
      stack: "fastapi", entry: "app.main:app", port: 9000, healthcheck: "/health", env: { LOG_LEVEL: "debug" },
      commands: { install: ["uv sync --frozen"], dev: null, start: ".venv/bin/uvicorn $ENTRY --host $HOST --port \"$PORT\"" },
    }, "api.runtime");
    expect(r.commands.install).toEqual([["uv", "sync", "--frozen"]]);
    expect(r.commands.dev).toBeNull();
    expect(r.commands.start).toEqual([".venv/bin/uvicorn", "$ENTRY", "--host", "$HOST", "--port", "$PORT"]);
    // Without a dev command the preview builds and starts like production.
    expect(runtimePlan(r, "dev").serve).toBe(r.commands.start);
    expect(expandCommand(r.commands.start!, { PORT: 4100, HOST: "127.0.0.1", BASE_PATH: "", ENTRY: r.entry })).toEqual(
      [".venv/bin/uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "4100"],
    );
    expect(r.env).toEqual({ LOG_LEVEL: "debug" });
  });

  it("has no shell: operators, substitutions and unknown variables are rejected with the way out", () => {
    expect(parseCommand(`node -e "console.log('a b')"`, "x")).toEqual(["node", "-e", "console.log('a b')"]);
    expect(() => parseCommand("npm ci && npm run build", "web.runtime.commands.build")).toThrow(/lista de pasos/);
    expect(() => parseCommand("echo $(whoami)", "x")).toThrow(RuntimeError);
    expect(() => parseCommand("node app.js > out.log", "x")).toThrow(/">"/);
    expect(() => parseCommand("node $SECRET", "x")).toThrow(/variable desconocida \$SECRET/);
    expect(() => parseCommand('node "abc', "x")).toThrow(/comillas/);
  });

  it("validates stack, fields and variables", () => {
    expect(() => parseRuntime({ stack: "laravel" }, "api.runtime")).toThrow(/stack debe ser uno de/);
    expect(() => parseRuntime({ stack: "custom" }, "api.runtime")).toThrow(/custom" necesita commands.start/);
    expect(() => parseRuntime({ stack: "node", command: "x" }, "api.runtime")).toThrow(/campo desconocido "command"/);
    expect(() => parseRuntime({ stack: "node", env: { PORT: "1" } }, "api.runtime")).toThrow(/PORT lo define Forja/);
    expect(() => parseRuntime({ stack: "node", env: { FORJA_X: "1" } }, "api.runtime")).toThrow(/lo define Forja/);
    expect(() => parseRuntime({ stack: "node", port: 80 }, "api.runtime")).toThrow(/1024 y 65535/);
    expect(() => parseRuntime({ stack: "node", commands: { test: "npm test" } }, "api.runtime")).toThrow(/fase desconocida "test"/);
  });

  it("infers the Rust binary from Cargo.toml", () => {
    expect(cargoBinary('[package]\nname = "orders-api"\nversion = "0.1.0"\n')).toBe("orders-api");
    expect(cargoBinary('[package]\nname = "x"\n[[bin]]\nname = "server"\n')).toBe("server");
    expect(resolveEntry(parseRuntime("rust", "r"), { "Cargo.toml": '[package]\nname = "svc"' })).toBe("svc");
  });
});

describe("forja.json components with a runtime", () => {
  const layout = parseLayout(manifest({
    web: { kind: "web", root: "apps/web", mount: "/", runtime: { stack: "nextjs" } },
    admin: { kind: "web", root: "apps/admin", mount: "/admin" },
    py: { kind: "api", root: "services/py", route: "py", runtime: "fastapi" },
    orders: { kind: "api", root: "services/orders", route: "orders" },
  }));

  it("keeps the stack's files opaque: no Forja pages, endpoints, type-check or client scan", () => {
    const files = { "apps/web/app/page.tsx": "export default function P() {}", "apps/web/pages/_index.tsx": "x", "apps/admin/pages/_index.tsx": "x", "services/py/main.py": "app = 1" };
    expect(layoutPages(files, layout).map((p) => p.file)).toEqual(["apps/admin/pages/_index.tsx"]);
    expect(fileKind("apps/web/pages/_index.tsx", layout)).toBe("other");
    expect(fileSide("apps/web/app/page.tsx", layout)).toBe("none");
    expect(isProjectPath("services/py/app/__init__.py", layout)).toBe(true);
    expect(isProjectPath("apps/web/.env.example", layout)).toBe(true);
    expect(layoutProblems(files, layout)).toEqual([]);
  });

  it("routes a web mount and an api route to their stack", () => {
    expect(runtimeTarget("/products/7", layout)).toMatchObject({ component: { name: "web" }, path: "/products/7" });
    expect(runtimeTarget("/admin/x", layout)).toBeNull();
    expect(runtimeTarget("/_api/py/items/3", layout)).toMatchObject({ component: { name: "py" }, path: "/items/3" });
    expect(runtimeTarget("/_api/orders/create", layout)).toBeNull();
    expect(runtimeTarget("/_forja/app.js", layout)).toBeNull();
  });

  it("rejects Forja-only fields and other kinds", () => {
    expect(() => parseLayout(manifest({ api: { kind: "api", root: "services/api", runtime: "go", database: true } }))).toThrow(/api.database no aplica con "runtime"/);
    expect(() => parseLayout(manifest({ w: { kind: "worker", root: "workers/w", runtime: "python" } }))).toThrow(/solo los componentes web y api/);
    expect(() => parseLayout(manifest({ api: { kind: "api", root: "services/api", runtime: { stack: "go", commands: { build: "go build && x" } } } }))).toThrow(/api.runtime.commands.build/);
  });
});

describe("export of a runtime component", () => {
  it("writes a Dockerfile from the stack's commands, with exec form and the export's port", () => {
    const layout = parseLayout(manifest({ api: { kind: "api", root: "services/api", runtime: { stack: "fastapi", entry: "app.main:app" } } }));
    const dockerfile = stackDockerfile(layout.components[1]!, { "requirements.txt": "fastapi" });
    expect(dockerfile).toContain("FROM python:3.12-slim");
    expect(dockerfile).toContain('RUN ["python3","-m","venv",".venv"]');
    expect(dockerfile).toContain('CMD [".venv/bin/uvicorn","app.main:app","--host","0.0.0.0","--port","8000","--proxy-headers"]');
    expect(dockerfile).toContain("EXPOSE 8000");
    expect(dockerInstruction("CMD", ["java", "-jar", "target/*.jar"])).toBe("CMD java -jar target/*.jar");
  });

  it("adds the component as a service behind the gateway", async () => {
    const files = {
      "forja.json": manifest({
        web: { kind: "web", root: "apps/web", mount: "/", runtime: "nextjs" },
        api: { kind: "api", root: "services/api", route: "v1", runtime: { stack: "go" } },
      }),
      "apps/web/package.json": "{}", "apps/web/app/page.tsx": "export default function P() { return null }", "apps/web/node_modules/x/index.js": "skip",
      "services/api/go.mod": "module api", "services/api/main.go": "package main",
    };
    const tree = await exportStandalone({ name: "Demo", slug: "demo", files, secrets: ["API_KEY"] });
    expect(Object.keys(tree)).toEqual(expect.arrayContaining(["demo/services/web/Dockerfile", "demo/services/web/app/page.tsx", "demo/services/api/main.go", "demo/services/api/Dockerfile"]));
    expect(tree["demo/services/web/node_modules/x/index.js"]).toBeUndefined();
    const nginx = String(tree["demo/gateway/nginx.conf"]);
    expect(nginx).toContain("location /_api/v1/ { proxy_pass http://api:8080/;");
    expect(nginx).toContain("location / { proxy_pass http://web:3000;");
    const compose = String(tree["demo/docker-compose.yml"]);
    expect(compose).toContain("  web:\n    build: ./services/web");
    expect(compose).toContain("      API_KEY: ${API_KEY:-}");
    expect(String(tree["demo/services/web/Dockerfile"])).toContain('CMD ["node_modules/.bin/next","start","--port","3000","--hostname","0.0.0.0"]');
  }, 60_000);
});

// A tiny stack driven by plain `node`: install counts its runs, the server echoes what Forja sends.
const INSTALL = `const fs=require("fs");fs.mkdirSync(".forja",{recursive:true});const n=Number(fs.existsSync(".forja/installs")?fs.readFileSync(".forja/installs","utf8"):0)+1;fs.writeFileSync(".forja/installs",String(n));`;
const SERVER = (version: string) => `
const http = require("http"), fs = require("fs");
http.createServer((req, res) => {
  if (req.url === "/health") return res.end("ok");
  res.writeHead(200, { "content-type": "application/json", "set-cookie": ["forja_s=evil", "a=1"] });
  res.end(JSON.stringify({
    version: ${JSON.stringify(version)}, url: req.url, env: process.env.NODE_ENV, mode: process.env.MODE, secret: process.env.API_KEY,
    proxyOk: req.headers["x-forja-proxy-token"] === process.env.FORJA_PROXY_TOKEN, cookie: req.headers.cookie ?? null,
    installs: Number(fs.readFileSync(".forja/installs", "utf8")), built: fs.existsSync(".forja/built"),
    base: process.env.BASE_PATH,
  }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe("StackRuntime", () => {
  let root: string;
  let runtime: StackRuntime;
  let bridge: RuntimeDataBridge;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "forja-stack-"));
    bridge = new RuntimeDataBridge({ query: async () => [], exec: async () => {} });
    runtime = new StackRuntime({
      root, mode: () => "unsafe", maxProcesses: 4, idleMs: 60_000, buildTimeoutMs: 30_000, startTimeoutMs: 15_000,
      requestTimeoutMs: 15_000, maxBodyBytes: 1024,
      spawn: (spec, mode) => spawnSandboxed({ ...spec, command: spec.command[0] === "node" ? [process.execPath, ...spec.command.slice(1)] : spec.command }, mode),
      unavailable: async () => null,
      secrets: async () => ({ API_KEY: "k-1" }),
      bridge,
      log: () => {},
    });
  });

  afterAll(async () => {
    runtime.stopAll();
    bridge.close();
    await rm(root, { recursive: true, force: true });
  });

  const project = (version: string, deps = "{}") => {
    const files = {
      "forja.json": manifest({
        web: {
          kind: "web", root: "apps/web", mount: "/shop",
          runtime: {
            stack: "custom", healthcheck: "/health", env: { MODE: "x" },
            commands: { install: "node install.js", build: `node -e "require('fs').writeFileSync('.forja/built','1')"`, dev: "node server.js", start: "node server.js" },
          },
        },
      }),
      "apps/web/install.js": INSTALL, "apps/web/server.js": SERVER(version), "apps/web/package.json": deps,
    };
    return { files, layout: parseLayout(files["forja.json"]) };
  };
  const call = async (p: ReturnType<typeof project>, url: string, env: "preview" | "published" = "preview", init: RequestInit = {}) => {
    const target = runtimeTarget(new URL(url).pathname, p.layout)!;
    const res = await runtime.handle(new Request(url, init), { projectId: "p1", env, base: "", files: p.files, component: target.component, path: target.path, user: null });
    return { res, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text() };
  };

  it("preview runs install + dev with the project's secrets, the proxy token and the mount as base path", async () => {
    const { res, body } = await call(project("v1"), "http://app.test/shop/cart?x=1", "preview", { headers: { cookie: "forja_s_p1=abc" } });
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ version: "v1", url: "/shop/cart?x=1", env: "development", mode: "x", secret: "k-1", proxyOk: true, cookie: null, installs: 1, built: false, base: "/shop" });
    expect(res.headers.getSetCookie()).toEqual(["a=1"]);
  }, 30_000);

  it("syncs source changes into the running dev workspace and re-installs only when dependencies change", async () => {
    const [{ pid }] = runtime.snapshot();
    // server.js changed but the dev server (no watch here) keeps running: the file is in place for its reload.
    expect((await call(project("v2"), "http://app.test/shop/")).body).toMatchObject({ version: "v1", installs: 1 });
    expect(runtime.snapshot()[0]!.pid).toBe(pid);
    const { body } = await call(project("v2", '{"dependencies":{}}'), "http://app.test/shop/");
    expect(body).toMatchObject({ version: "v2", installs: 2 });
    expect(runtime.snapshot()[0]!.pid).not.toBe(pid);
  }, 30_000);

  it("published runs install + build + start on its own build and reports failing steps", async () => {
    const { body } = await call(project("v3"), "http://app.test/shop/", "published");
    expect(body).toMatchObject({ version: "v3", env: "production", installs: 1, built: true });
    expect(await runtime.problems(project("v3").files, "p1")).toEqual([]);
    const broken = project("v4");
    broken.files["apps/web/install.js"] = "console.error('missing module x'); process.exit(3)";
    const problems = await runtime.problems(broken.files, "p1");
    expect(problems).toHaveLength(1);
    expect(problems[0]!.text).toMatch(/web: `node install.js` falló \(código 3\):\nmissing module x/);
    expect((await call(broken, "http://app.test/shop/", "published")).res.status).toBe(500);
  }, 60_000);
});
