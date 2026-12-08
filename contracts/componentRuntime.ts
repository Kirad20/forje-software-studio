/**
 * How a forja.json component that is NOT built by Forja's own bundler is brought up: its stack
 * (Next.js, TanStack Start, Express, FastAPI, Rust, Go, Spring Boot…) and the commands to
 * install, run in development, build and start in production.
 *
 *   "web": { "kind": "web", "root": "apps/web", "mount": "/",
 *            "runtime": { "stack": "nextjs" } }
 *   "api": { "kind": "api", "root": "services/api", "route": "v2",
 *            "runtime": { "stack": "fastapi", "entry": "app.main:app",
 *                         "commands": { "install": ["python3 -m venv .venv", ".venv/bin/pip install -r requirements.txt"] } } }
 *
 * Every stack has a preset; `commands` only overrides the phases it names (null disables one).
 * Commands never go through a shell: each is one program plus arguments, so they mean the same
 * in Forja's sandbox, on Windows and in a Dockerfile's exec form. Steps that need logic belong
 * in a script of the project. Only $PORT, $HOST, $BASE_PATH and $ENTRY are expanded.
 *
 * The commands are not a security boundary (any `npm run x` runs project code): the language
 * sandbox is. Pure: no I/O, no imports.
 */

export const RUNTIME_STACKS = [
  "nextjs", "tanstack-start", "vite", "node", "express", "fastapi", "python", "go", "rust", "spring-boot", "custom",
] as const;
export type RuntimeStack = (typeof RUNTIME_STACKS)[number];
export type RuntimePhase = "install" | "dev" | "build" | "start";
/** Toolchain the server needs to run a stack (and the base image its export uses). */
export type RuntimeToolchain = "node" | "python" | "go" | "rust" | "java";
/** One command: program and arguments, before $VARIABLE expansion. */
export type RuntimeCommand = string[];

export interface ComponentRuntime {
  stack: RuntimeStack;
  toolchain: RuntimeToolchain;
  /** Toolchain version for the export's base image ("22", "3.12", "1.23"…). */
  version: string;
  /** What $ENTRY expands to ("main:app", "server.js", a Rust binary…); "" when the stack has none. */
  entry: string;
  /** install and build: steps run in order. dev and start: one long-running process (or none). */
  commands: { install: RuntimeCommand[]; build: RuntimeCommand[]; dev: RuntimeCommand | null; start: RuntimeCommand | null };
  /** Port the process listens on in the export (Forja assigns its own through $PORT). */
  port: number;
  /** Path answered with < 500 once the process is ready; null = ready when the port accepts connections. */
  healthcheck: string | null;
  /** Plain, non-secret variables (secrets come from the project's secrets). */
  env: Record<string, string>;
  /** Base image of the export ("oven/bun:1"…); preset per toolchain when omitted. */
  image: string | null;
}

export class RuntimeError extends Error {}

function fail(message: string): never {
  throw new RuntimeError(message);
}

interface Preset {
  toolchain: RuntimeToolchain;
  entry?: string;
  port: number;
  install: string[];
  build: string[];
  dev: string | null;
  start: string | null;
  env?: Record<string, string>;
}

const NPM_INSTALL = "npm install --no-audit --no-fund";
const PIP_INSTALL = ["python3 -m venv .venv", ".venv/bin/pip install --disable-pip-version-check -r requirements.txt"];

/**
 * Presets follow each framework's own CLI. Node frameworks call their local binary (no npx, which
 * would download a missing one); framework servers read PORT/HOST from the environment too.
 */
export const RUNTIME_PRESETS: Record<RuntimeStack, Preset> = {
  "nextjs": {
    toolchain: "node", port: 3000, install: [NPM_INSTALL], build: ["node_modules/.bin/next build"],
    dev: "node_modules/.bin/next dev --port $PORT --hostname $HOST", start: "node_modules/.bin/next start --port $PORT --hostname $HOST",
    env: { NEXT_TELEMETRY_DISABLED: "1" },
  },
  // TanStack Start with its Nitro plugin: the production server is .output/server/index.mjs.
  "tanstack-start": {
    toolchain: "node", port: 3000, install: [NPM_INSTALL], build: ["node_modules/.bin/vite build"],
    dev: "node_modules/.bin/vite dev --port $PORT --host $HOST --strictPort", start: "node .output/server/index.mjs",
  },
  "vite": {
    toolchain: "node", port: 3000, install: [NPM_INSTALL], build: ["node_modules/.bin/vite build --base $BASE_PATH/"],
    dev: "node_modules/.bin/vite dev --port $PORT --host $HOST --strictPort --base $BASE_PATH/",
    start: "node_modules/.bin/vite preview --port $PORT --host $HOST --strictPort --base $BASE_PATH/",
  },
  // A Node app with its own package.json scripts ("dev" and "start"; "build" when it has one).
  "node": { toolchain: "node", port: 3000, install: [NPM_INSTALL], build: [], dev: "npm run dev", start: "npm start" },
  "express": { toolchain: "node", entry: "server.js", port: 3000, install: [NPM_INSTALL], build: [], dev: "node --watch $ENTRY", start: "node $ENTRY" },
  "fastapi": {
    toolchain: "python", entry: "main:app", port: 8000, install: PIP_INSTALL, build: [],
    dev: ".venv/bin/uvicorn $ENTRY --reload --host $HOST --port $PORT", start: ".venv/bin/uvicorn $ENTRY --host $HOST --port $PORT --proxy-headers",
  },
  "python": { toolchain: "python", entry: "main.py", port: 8000, install: PIP_INSTALL, build: [], dev: ".venv/bin/python $ENTRY", start: ".venv/bin/python $ENTRY", env: { PYTHONUNBUFFERED: "1" } },
  "go": { toolchain: "go", port: 8080, install: ["go mod download"], build: ["go build -o .forja/bin/app ."], dev: "go run .", start: ".forja/bin/app" },
  // $ENTRY defaults to the package name in Cargo.toml (the binary cargo builds).
  "rust": { toolchain: "rust", port: 8080, install: ["cargo fetch"], build: ["cargo build --release"], dev: "cargo run", start: "target/release/$ENTRY" },
  // Spring reads SERVER_PORT/SERVER_ADDRESS; $ENTRY is the jar under target/ (a glob is resolved when it starts).
  "spring-boot": {
    toolchain: "java", entry: "target/*.jar", port: 8080, install: [], build: ["mvn -B -ntp package -DskipTests"],
    dev: "mvn -B -ntp spring-boot:run", start: "java -jar $ENTRY",
  },
  "custom": { toolchain: "node", port: 3000, install: [], build: [], dev: null, start: null },
};

/** Base image of each toolchain in the export; `version` picks the tag. */
export const TOOLCHAIN_IMAGES: Record<RuntimeToolchain, { image: (v: string) => string; version: string }> = {
  node: { image: (v) => `node:${v}-bookworm-slim`, version: "22" },
  python: { image: (v) => `python:${v}-slim`, version: "3.12" },
  go: { image: (v) => `golang:${v}-bookworm`, version: "1.23" },
  rust: { image: (v) => `rust:${v}-slim-bookworm`, version: "1" },
  java: { image: (v) => `maven:3.9-eclipse-temurin-${v}`, version: "21" },
};

/** Program the server must have for each toolchain, and the arguments that prove it works. */
export const TOOLCHAIN_PROBES: Record<RuntimeToolchain, { label: string; checks: [string, string[]][] }> = {
  node: { label: "Node.js", checks: [["node", ["--version"]], ["npm", ["--version"]]] },
  python: { label: "Python 3", checks: [["python3", ["--version"]]] },
  go: { label: "Go", checks: [["go", ["version"]]] },
  rust: { label: "Rust (cargo)", checks: [["cargo", ["--version"]]] },
  java: { label: "Java y Maven", checks: [["java", ["-version"]], ["mvn", ["-v"]]] },
};

/** Files that decide what the install step downloads: a change re-runs it. */
export const DEPENDENCY_FILES: Record<RuntimeToolchain, string[]> = {
  node: ["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", ".npmrc"],
  python: ["requirements.txt", "pyproject.toml", "uv.lock", "poetry.lock"],
  go: ["go.mod", "go.sum"],
  rust: ["Cargo.toml", "Cargo.lock"],
  java: ["pom.xml"],
};

/** Folders the stack generates; never synced from the project nor exported. */
export const GENERATED_DIRS = ["node_modules", ".next", ".output", ".nitro", ".tanstack", "dist", ".venv", "__pycache__", "target", ".forja"];

/** Per-toolchain caches inside the workspace, so they survive restarts and stay per project. */
export const TOOLCHAIN_CACHE_ENV: Record<RuntimeToolchain, Record<string, string>> = {
  node: { npm_config_cache: ".forja/cache/npm", npm_config_update_notifier: "false" },
  python: { PIP_CACHE_DIR: ".forja/cache/pip" },
  go: { GOPATH: ".forja/cache/go", GOCACHE: ".forja/cache/go-build", GOFLAGS: "-modcacherw" },
  rust: { CARGO_HOME: ".forja/cache/cargo" },
  java: { MAVEN_OPTS: "-Dmaven.repo.local=.forja/cache/m2 -Xmx512m -XX:+UseSerialGC" },
};

const VARIABLES = new Set(["PORT", "HOST", "BASE_PATH", "ENTRY"]);
const SHELL_TOKENS = new Set(["&&", "||", "|", ";", "&", ">", ">>", "<", "2>", "2>&1"]);
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RESERVED_ENV = new Set(["PORT", "HOST", "HOSTNAME", "BASE_PATH", "SERVER_PORT", "SERVER_ADDRESS", "NODE_ENV", "PATH", "HOME"]);
const ENTRY = /^[A-Za-z0-9_.:*/@-]{1,120}$/;
const IMAGE = /^[a-z0-9][a-z0-9._\/-]*(?::[A-Za-z0-9._-]+)?(?:@sha256:[a-f0-9]{64})?$/;
const VERSION = /^[0-9][0-9A-Za-z.-]{0,19}$/;

/**
 * Splits a command into program and arguments. Quotes group words ("a b" or 'a b'); there is no
 * shell, so operators (&&, |, >…), $(...) and backticks are rejected with the way out.
 */
export function parseCommand(source: string, where: string): RuntimeCommand {
  if (source.length > 500) fail(`${where}: el comando no puede superar 500 caracteres`);
  if (/[`\n\r]|\$\(/.test(source)) fail(`${where}: sin shell; no se admiten \`, $(…) ni saltos de línea. Pon esa lógica en un script del proyecto`);
  const out: string[] = [];
  let current = "", quote: '"' | "'" | null = null, started = false;
  for (const c of source) {
    if (quote) {
      if (c === quote) quote = null; else current += c;
    } else if (c === '"' || c === "'") { quote = c; started = true; }
    else if (/\s/.test(c)) { if (started) { out.push(current); current = ""; started = false; } }
    else { current += c; started = true; }
  }
  if (quote) fail(`${where}: comillas sin cerrar`);
  if (started) out.push(current);
  if (!out.length) fail(`${where}: el comando está vacío`);
  for (const token of out) {
    if (SHELL_TOKENS.has(token)) fail(`${where}: sin shell; "${token}" no está permitido. Usa una lista de pasos (["npm ci", "npm run build"]) o un script del proyecto`);
    for (const m of token.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
      if (!VARIABLES.has(m[1]!)) fail(`${where}: variable desconocida $${m[1]} (solo $PORT, $HOST, $BASE_PATH y $ENTRY; el resto llega como variable de entorno)`);
    }
  }
  return out;
}

/** Replaces $PORT, ${HOST}… in every argument. */
export function expandCommand(command: RuntimeCommand, vars: { PORT: string | number; HOST: string; BASE_PATH: string; ENTRY: string }): string[] {
  const values: Record<string, string> = { PORT: String(vars.PORT), HOST: vars.HOST, BASE_PATH: vars.BASE_PATH, ENTRY: vars.ENTRY };
  return command.map((arg) => arg.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, name: string) => values[name] ?? all));
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function steps(value: unknown, where: string): RuntimeCommand[] {
  if (value === null) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.length > 10 || list.some((s) => typeof s !== "string")) fail(`${where} debe ser un comando, una lista de hasta 10 comandos o null`);
  return (list as string[]).map((s, i) => parseCommand(s, list.length > 1 ? `${where}[${i}]` : where));
}

function single(value: unknown, where: string): RuntimeCommand | null {
  if (value === null) return null;
  if (typeof value !== "string") fail(`${where} debe ser un comando (un proceso que se queda escuchando) o null`);
  return parseCommand(value as string, where);
}

/** Parses a component's "runtime" (`where` names it in errors, e.g. "web.runtime"). Throws RuntimeError. */
export function parseRuntime(value: unknown, where: string): ComponentRuntime {
  const raw = typeof value === "string" ? { stack: value } : value;
  if (!object(raw)) fail(`${where} debe ser un stack ("nextjs") o un objeto { "stack": "nextjs", … }`);
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!["stack", "version", "entry", "commands", "port", "healthcheck", "env", "image"].includes(key)) fail(`${where}: campo desconocido "${key}"`);
  }
  if (typeof r.stack !== "string" || !(RUNTIME_STACKS as readonly string[]).includes(r.stack)) fail(`${where}.stack debe ser uno de: ${RUNTIME_STACKS.join(", ")}`);
  const stack = r.stack as RuntimeStack;
  const preset = RUNTIME_PRESETS[stack];
  const image = TOOLCHAIN_IMAGES[preset.toolchain];

  if (r.version !== undefined && (typeof r.version !== "string" || !VERSION.test(r.version))) fail(`${where}.version debe ser una versión como "22" o "3.12"`);
  if (r.entry !== undefined && (typeof r.entry !== "string" || !ENTRY.test(r.entry) || r.entry.includes(".."))) fail(`${where}.entry no válido (por ejemplo "main:app", "server.js" o "target/app.jar")`);
  if (r.port !== undefined && (typeof r.port !== "number" || !Number.isInteger(r.port) || r.port < 1024 || r.port > 65535)) fail(`${where}.port debe ser un entero entre 1024 y 65535`);
  if (r.healthcheck !== undefined && r.healthcheck !== null && (typeof r.healthcheck !== "string" || !/^\/[A-Za-z0-9._~\/-]{0,199}$/.test(r.healthcheck))) {
    fail(`${where}.healthcheck debe ser una ruta como "/health"`);
  }
  if (r.image !== undefined && (typeof r.image !== "string" || !IMAGE.test(r.image))) fail(`${where}.image no válida (por ejemplo "oven/bun:1")`);

  const env: Record<string, string> = { ...(preset.env ?? {}) };
  if (r.env !== undefined) {
    if (!object(r.env)) fail(`${where}.env debe ser un objeto { "NOMBRE": "valor" }`);
    const entries = Object.entries(r.env as Record<string, unknown>);
    if (entries.length > 50) fail(`${where}.env admite hasta 50 variables`);
    for (const [k, v] of entries) {
      if (!ENV_NAME.test(k)) fail(`${where}.env: nombre no válido "${k}" (MAYÚSCULAS, dígitos y _)`);
      if (RESERVED_ENV.has(k) || k.startsWith("FORJA_")) fail(`${where}.env: ${k} lo define Forja`);
      if (typeof v !== "string" || v.length > 1000) fail(`${where}.env.${k} debe ser un texto de hasta 1000 caracteres (los secretos van en los secretos del proyecto, no aquí)`);
      env[k] = v;
    }
  }

  const presetSteps = (list: string[], phase: string) => list.map((s) => parseCommand(s, `${stack}.${phase}`));
  const commands: ComponentRuntime["commands"] = {
    install: presetSteps(preset.install, "install"),
    build: presetSteps(preset.build, "build"),
    dev: preset.dev === null ? null : parseCommand(preset.dev, `${stack}.dev`),
    start: preset.start === null ? null : parseCommand(preset.start, `${stack}.start`),
  };
  if (r.commands !== undefined) {
    if (!object(r.commands)) fail(`${where}.commands debe ser un objeto { "dev": "…", "start": "…" }`);
    const c = r.commands as Record<string, unknown>;
    for (const key of Object.keys(c)) if (!["install", "dev", "build", "start"].includes(key)) fail(`${where}.commands: fase desconocida "${key}" (install, dev, build o start)`);
    if (c.install !== undefined) commands.install = steps(c.install, `${where}.commands.install`);
    if (c.build !== undefined) commands.build = steps(c.build, `${where}.commands.build`);
    if (c.dev !== undefined) commands.dev = single(c.dev, `${where}.commands.dev`);
    if (c.start !== undefined) commands.start = single(c.start, `${where}.commands.start`);
  }
  if (!commands.start) fail(`${where}: ${stack === "custom" ? 'el stack "custom" necesita commands.start' : "commands.start no puede ser null"} (el proceso de producción)`);
  // Without a development command the preview runs the production one (after building).
  return {
    stack,
    toolchain: preset.toolchain,
    version: (r.version as string | undefined) ?? image.version,
    entry: (r.entry as string | undefined) ?? preset.entry ?? "",
    commands,
    port: (r.port as number | undefined) ?? preset.port,
    healthcheck: (r.healthcheck as string | null | undefined) ?? null,
    env,
    image: (r.image as string | undefined) ?? null,
  };
}

/** Name of the binary a Cargo.toml builds ([[bin]] name, else [package] name), or null. */
export function cargoBinary(cargoToml: string | undefined): string | null {
  if (!cargoToml) return null;
  let section = "";
  let bin: string | null = null, pkg: string | null = null;
  for (const line of cargoToml.split(/\r?\n/)) {
    const header = /^\s*\[\[?([A-Za-z0-9_.-]+)\]\]?\s*$/.exec(line);
    if (header) { section = header[1]!; continue; }
    const m = /^\s*name\s*=\s*"([A-Za-z0-9_-]+)"/.exec(line);
    if (!m) continue;
    if (section === "bin" && !bin) bin = m[1]!;
    if (section === "package" && !pkg) pkg = m[1]!;
  }
  return bin ?? pkg;
}

/** $ENTRY for a component's files (relative to its root): the preset's, or what the stack infers. */
export function resolveEntry(runtime: ComponentRuntime, local: Record<string, string>): string {
  if (runtime.entry) return runtime.entry;
  if (runtime.stack === "rust") return cargoBinary(local["Cargo.toml"]) ?? "app";
  return "";
}

export type RuntimeMode = "dev" | "prod";

/** What each mode runs: preview = install + dev server (or build + start); published = install + build + start. */
export function runtimePlan(runtime: ComponentRuntime, mode: RuntimeMode): { setup: RuntimeCommand[]; serve: RuntimeCommand } {
  if (mode === "dev" && runtime.commands.dev) return { setup: runtime.commands.install, serve: runtime.commands.dev };
  return { setup: [...runtime.commands.install, ...runtime.commands.build], serve: runtime.commands.start! };
}

/** The command as one readable line (docs, logs, the agent's map). */
export const formatCommand = (command: RuntimeCommand) => command.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" ");
