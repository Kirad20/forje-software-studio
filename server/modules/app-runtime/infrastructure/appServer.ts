import { sha256 } from "../../../shared/crypto.js";
import { config } from "../../../shared/config.js";
import { appAiChat, AiUnavailableError } from "../../app-services/ai.js";
import * as auth from "../../app-services/auth.js";
import { applyProjectMigrations } from "../../app-services/projectDb.js";
import { HttpError, serviceContext, type AppEnv, type EndpointContext } from "../../app-services/context.js";
import { getObject, MAX_FILE_BYTES, putObject, StorageLimitError } from "../../app-services/storage.js";
import { log, projectEvents, watchProblems } from "./observation.js";
import type { RuntimeEvent } from "../application/ports.js";
import type { Project } from "../../projects/index.js";
import type { FileMap } from "../domain/publication.js";
import { publishedFiles, readAllFiles, isDevFile } from "./projects.js";
import { BuildError, buildClient, buildExamples, compileServerModule, endpointRoutes, formatProblem, pageRoutes } from "./bundler.js";
import { runInSandbox, SandboxRunError, type SandboxError } from "./sandbox.js";
import { appHeaders, rateLimit, RateLimitError, uploadHeaders } from "../../../shared/security.js";
import { recordPageView } from "../../app-services/analytics.js";
import { appUrl, previewOrigin, shareToken } from "./urls.js";
import { isOAuthCallback, oauthRoute } from "./appOAuth.js";
import { resolveServiceExecution } from "../domain/services.js";
import { detectSpringProject } from "../domain/spring.js";
import { componentForUrl, dataScopeOf, IMPLICIT_COMPONENT, layoutOf, runtimeTarget } from "../../../../contracts/projectLayout.js";

export interface AppTarget {
  project: Project;
  env: AppEnv;
  /** URL prefix the app is mounted at; empty on its own host. */
  base: string;
  /** Visitor IP, for the daily analytics hash only; never stored. */
  clientIp?: string;
}

const clientCache = new Map<string, Promise<{ js: string; css: string }>>();

function filesHash(files: FileMap) {
  return sha256(
    Object.keys(files)
      .sort()
      .map((k) => `${k}\0${files[k]}`)
      .join("\0"),
  );
}

async function clientBundle(files: FileMap, minify: boolean, component = IMPLICIT_COMPONENT) {
  const key = filesHash(files) + (minify ? ":min" : "") + (component === IMPLICIT_COMPONENT ? "" : `:${component}`);
  let p = clientCache.get(key);
  if (!p) {
    p = buildClient(files, { minify, component });
    clientCache.set(key, p);
    p.catch(() => clientCache.delete(key));
    if (clientCache.size > 50) clientCache.delete(clientCache.keys().next().value!);
  }
  return p;
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Previews run inside the studio's iframe on another site, where browsers drop Lax cookies
 * as third-party. There they are partitioned (CHIPS) instead; *.localhost counts as a
 * secure context, so `Secure` works over plain http in development.
 */
export const cookie = (name: string, value: string, path: string, maxAge: number, env: AppEnv = "published") =>
  `${name}=${encodeURIComponent(value)}; Path=${path || "/"}; HttpOnly; ${
    env === "preview" ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax"
  }; Max-Age=${maxAge}`;

async function loadFiles(t: AppTarget): Promise<FileMap> {
  if (t.env === "published") return (await publishedFiles(t.project.id)) ?? {};
  const files = await readAllFiles(t.project.id);
  await applyProjectMigrations(t.project.id, files, "preview");
  return files;
}

/** Handles every request under an app's base path. `rest` is the path after the base. */
export async function serveApp(req: Request, t: AppTarget, rest: string): Promise<Response> {
  const started = Date.now();
  if (t.env === "preview") watchProblems(t.project.id);
  try {
    const res = await route(req, t, rest);
    for (const [k, v] of Object.entries(appHeaders(t.env))) if (!res.headers.has(k)) res.headers.set(k, v);
    if (rest.startsWith("/_api/") || rest.startsWith("/_baas/")) {
      log(t.project.id, {
        env: t.env,
        level: res.status >= 500 ? "error" : "info",
        source: "request",
        message: `${req.method} ${rest} → ${res.status} (${Date.now() - started} ms)`,
      });
    }
    return res;
  } catch (e) {
    const err = e as Error;
    log(t.project.id, { env: t.env, level: "error", source: "request", message: `${req.method} ${rest} → 500: ${err.stack ?? err.message}` });
    return json({ error: t.env === "preview" ? err.message : "Error interno" }, 500);
  }
}

async function route(req: Request, t: AppTarget, rest: string): Promise<Response> {
  const pid = t.project.id;
  if (rest.startsWith("/_api/")) return callEndpoint(req, t, rest.slice("/_api/".length));
  if (rest.startsWith("/_baas/")) return baasRoute(req, t, rest.slice("/_baas/".length));

  const files = await loadFiles(t);
  const seo = t.project.seo ?? {};
  if (rest === "/manifest.webmanifest") {
    // Makes the app installable ("add to home screen") with its own name and icon.
    const icon = iconPath(files);
    const manifest = {
      name: seo.siteName || t.project.name,
      short_name: (seo.siteName || t.project.name).slice(0, 12),
      description: seo.siteDescription || t.project.description,
      start_url: `${t.base}/`,
      display: "standalone",
      background_color: "#ffffff",
      theme_color: seo.themeColor || "#ffffff",
      icons: icon ? [{ src: `${t.base}/${icon}`, sizes: icon.endsWith(".svg") ? "any" : "512x512", type: MIME[icon.split(".").pop()!] }] : [],
    };
    return new Response(JSON.stringify(manifest), { headers: { "content-type": "application/manifest+json" } });
  }
  if (rest === "/robots.txt") {
    if (!seo.robots) return new Response("Not found", { status: 404 });
    return new Response(`User-agent: *\nAllow: /\n${seo.sitemap ? `Sitemap: ${appOrigin(t)}/sitemap.xml\n` : ""}`, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  if (rest === "/sitemap.xml") {
    if (!seo.sitemap) return new Response("Not found", { status: 404 });
    // Only pages without route params can be listed.
    const urls = pageRoutes(files)
      .filter((p) => !p.pattern.includes(":"))
      .map((p) => `<url><loc>${appOrigin(t)}${p.pattern}</loc></url>`)
      .join("");
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, {
      headers: { "content-type": "application/xml" },
    });
  }
  const layout = layoutOf(files);
  // A web component with its own stack (Next.js, TanStack Start…) answers everything under its mount.
  const stack = runtimeTarget(rest, layout);
  if (stack && rest !== "/_forja/live") return proxyStack(req, t, files, stack);
  // A web component's static files live under its mount: /admin/static/x → apps/admin/static/x.
  const web = layout.manifest ? componentForUrl(rest, layout) : null;
  if (web && web.kind === "web") {
    const prefix = web.mount === "/" ? "/static/" : `${web.mount}/static/`;
    if (rest.startsWith(prefix)) {
      // The URL is always <mount>/static/…; the folder may be mapped (forja.json paths.static, e.g. "public").
      const rel = rest.slice(prefix.length);
      const content = rel.startsWith("__dev/") ? undefined : files[`${web.root}${web.paths.static}/${rel}`];
      if (content !== undefined) return staticFile(rest, content);
      // A component mounted at "/" shares /static/ with the app: fall back to the app's files.
      if (web.mount !== "/") return new Response("Not found", { status: 404 });
    }
  }
  if (rest.startsWith("/static/")) {
    if (isDevFile(rest.slice(1))) return new Response("Not found", { status: 404 });
    const content = files[rest.slice(1)];
    if (content === undefined) return new Response("Not found", { status: 404 });
    return staticFile(rest, content);
  }
  if (rest === "/_forja/app.js" || rest === "/_forja/app.css") {
    const requested = new URL(req.url).searchParams.get("c") ?? IMPLICIT_COMPONENT;
    const b = await clientBundle(files, t.env === "published", requested);
    return rest.endsWith(".js")
      ? new Response(b.js, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } })
      : new Response(b.css, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" } });
  }
  if (rest === "/_forja/live" && t.env === "preview") return liveReload(pid);
  // Examples render only in the preview: they are a building aid, never part of the app.
  if (t.env === "preview" && (rest === "/_forja/examples.js" || rest === "/_forja/examples.css")) {
    const file = new URL(req.url).searchParams.get("file") ?? "";
    const b = await buildExamples(files, file);
    return new Response(rest.endsWith(".js") ? b.js : b.css, {
      headers: { "content-type": rest.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", "cache-control": "no-cache" },
    });
  }
  if (t.env === "preview" && rest.startsWith("/__examples/")) return examplesHtml(t, files, decodeURIComponent(rest.slice("/__examples/".length)) + ".tsx");
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  return html(t, files, componentForUrl(rest, layout).name);
}

const MIME: Record<string, string> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  css: "text/css",
  js: "text/javascript",
  woff2: "font/woff2",
  webmanifest: "application/manifest+json",
};

/** Text files are stored as-is; binary ones as `base64:<data>`. */
function staticFile(p: string, content: string) {
  const ext = p.split(".").pop()!.toLowerCase();
  const body = content.startsWith("base64:") ? Buffer.from(content.slice(7), "base64") : content;
  const headers: Record<string, string> = { "content-type": MIME[ext] ?? "application/octet-stream" };
  // An SVG opened directly could run script on the app's origin; as an <img> it is unaffected.
  if (ext === "svg" || ext === "html") headers["content-security-policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
  return new Response(body, { headers });
}

async function html(t: AppTarget, files: FileMap, component = IMPLICIT_COMPONENT): Promise<Response> {
  let problem = "";
  const query = component === IMPLICIT_COMPONENT ? "" : `?c=${encodeURIComponent(component)}`;
  try {
    await clientBundle(files, t.env === "published", component);
  } catch (e) {
    problem = e instanceof BuildError ? e.problems.map(formatProblem).join("\n") : (e as Error).message;
    log(t.project.id, { env: t.env, level: "error", source: "build", message: problem });
  }
  const runtime = JSON.stringify({ base: t.base, projectId: t.project.id, env: t.env });
  const seo = t.project.seo ?? {};
  const title = escapeHtml(seo.siteName || t.project.name);
  const description = escapeHtml((seo.siteDescription || t.project.description).slice(0, 160));
  const reporter = t.env === "preview" ? previewScripts(t.base) : analyticsBeacon(t.base);
  const body = problem
    ? `<pre style="margin:24px;padding:16px;background:#fff1f0;color:#a8071a;border-radius:8px;white-space:pre-wrap;font:13px ui-monospace,monospace">La app no compila:\n\n${escapeHtml(problem)}</pre>${
        t.env === "preview"
          ? `<button data-forja-fix style="margin:0 24px;padding:8px 14px;border:0;border-radius:8px;background:#4f46e5;color:#fff;font:600 13px system-ui;cursor:pointer">Intentar arreglar</button>`
          : ""
      }`
    : `<div id="root"></div><script type="module" src="${t.base}/_forja/app.js${query}"></script>`;
  const doc = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><meta name="description" content="${description}"><meta property="og:title" content="${title}"><meta property="og:description" content="${description}">
${iconLinks(t, files)}
<link rel="stylesheet" href="${t.base}/_forja/app.css${query}"><script>window.__FORJA__=${runtime}</script>${reporter}</head>
<body>${body}${t.env === "published" ? badge() : ""}</body></html>`;
  return new Response(doc, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
}

async function examplesHtml(t: AppTarget, files: FileMap, file: string): Promise<Response> {
  let problem = "";
  try {
    await buildExamples(files, file);
  } catch (e) {
    problem = e instanceof BuildError ? e.problems.map(formatProblem).join("\n") : (e as Error).message;
  }
  const q = `?file=${encodeURIComponent(file)}`;
  const doc = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ejemplos · ${escapeHtml(file)}</title><link rel="stylesheet" href="${t.base}/_forja/examples.css${q}">
<script>window.__FORJA__=${JSON.stringify({ base: t.base, projectId: t.project.id, env: t.env })}</script>${previewScripts(t.base)}</head>
<body>${problem ? `<pre style="margin:24px;padding:16px;background:#fff1f0;color:#a8071a;border-radius:8px;white-space:pre-wrap;font:13px ui-monospace,monospace">${escapeHtml(problem)}</pre>` : `<div id="root"></div><script type="module" src="${t.base}/_forja/examples.js${q}"></script>`}</body></html>`;
  return new Response(doc, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
}

/** The app icon the owner uploaded (static/icon.*), else a static/favicon.svg the builder wrote. */
const iconPath = (files: FileMap) => ["static/icon.png", "static/icon.svg", "static/icon.webp", "static/icon.jpg", "static/favicon.svg"].find((p) => p in files);

function iconLinks(t: AppTarget, files: FileMap) {
  const icon = iconPath(files);
  const theme = t.project.seo?.themeColor;
  return [
    icon ? `<link rel="icon" href="${t.base}/${icon}"><link rel="apple-touch-icon" href="${t.base}/${icon}">` : "",
    `<link rel="manifest" href="${t.base}/manifest.webmanifest" crossorigin="use-credentials">`,
    theme && /^#[0-9a-f]{3,8}$/i.test(theme) ? `<meta name="theme-color" content="${theme}">` : "",
  ].join("");
}

const appOrigin = (t: AppTarget) => (t.env === "published" && t.project.slug ? appUrl(t.project.slug) : previewOrigin(t.project.id));

/** Studio origins allowed to drive a preview (select an element, navigate). */
const studioOrigins = () => [new URL(config.publicUrl).origin, "http://localhost:5173"];

/**
 * Injected into previews only: reports browser errors to the logs, reloads on file
 * changes, and talks to the studio around it — current path, page navigation, and the
 * Select tool, which outlines elements and sends the clicked one back as chat context.
 */
function previewScripts(base: string) {
  return `<script>(()=>{const b=${JSON.stringify(base)};const allowed=${JSON.stringify(studioOrigins())};
const send=(level,message)=>navigator.sendBeacon(b+"/_baas/log",JSON.stringify({level,message:String(message).slice(0,4000)}));
addEventListener("error",e=>send("error",(e.error&&e.error.stack)||e.message));addEventListener("unhandledrejection",e=>send("error",(e.reason&&e.reason.stack)||e.reason));
const ce=console.error;console.error=(...a)=>{send("error",a.map(x=>x&&x.stack||(typeof x==="string"?x:JSON.stringify(x))).join(" "));ce(...a)};
const of=window.fetch;window.fetch=async function(input,init){const u=new URL(typeof input==="string"?input:input.url,location.href);const m=((init&&init.method)||(input&&input.method)||"GET").toUpperCase();
const mine=u.origin===location.origin&&u.pathname.startsWith(b+"/_api/");try{const r=await of.apply(this,arguments);
if(mine&&r.status>=400&&r.status!==401){r.clone().text().then(t=>send("error","NETWORK "+m+" "+u.pathname.slice(b.length)+" → "+r.status+": "+t.slice(0,1500))).catch(()=>{})}return r}
catch(e){if(mine)send("error","NETWORK "+m+" "+u.pathname.slice(b.length)+" → ERR: "+(e&&e.message));throw e}};
const es=new EventSource(b+"/_forja/live");es.onmessage=()=>location.reload();
const parentOrigin=(location.ancestorOrigins&&location.ancestorOrigins[0])||"*";
const tell=m=>{if(parent!==window)parent.postMessage(m,parentOrigin)};
const path=()=>location.pathname.slice(b.length)||"/";
const ps=history.pushState;history.pushState=function(){ps.apply(this,arguments);tell({type:"forja:path",path:path()})};
addEventListener("popstate",()=>tell({type:"forja:path",path:path()}));addEventListener("load",()=>tell({type:"forja:path",path:path()}));
let selecting=false,box=null,hovered=null;
const cssPath=el=>{const p=[];while(el&&el.nodeType===1&&p.length<5&&el!==document.body){let s=el.tagName.toLowerCase();if(el.id)s+="#"+el.id;else if(el.classList.length)s+="."+[...el.classList].slice(0,2).join(".");p.unshift(s);el=el.parentElement}return p.join(" > ")};
const outline=el=>{if(!box){box=document.createElement("div");box.style.cssText="position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #6366f1;background:rgba(99,102,241,.12);border-radius:4px;transition:all .05s"}document.body.appendChild(box);const r=el.getBoundingClientRect();Object.assign(box.style,{left:r.left+"px",top:r.top+"px",width:r.width+"px",height:r.height+"px"})};
const stop=()=>{selecting=false;box&&box.remove();document.documentElement.style.cursor=""};
document.addEventListener("mousemove",e=>{if(!selecting)return;hovered=e.target;outline(hovered)},true);
document.addEventListener("click",e=>{if(!selecting)return;e.preventDefault();e.stopPropagation();const el=e.target;
tell({type:"forja:selected",element:{tag:el.tagName.toLowerCase(),text:(el.innerText||"").trim().slice(0,200),selector:cssPath(el),html:el.outerHTML.slice(0,600),path:path()}});stop();tell({type:"forja:select-ended"})},true);
addEventListener("keydown",e=>{if(selecting&&e.key==="Escape"){stop();tell({type:"forja:select-ended"})}});
let editing=false,editEl=null,orig="";
const isText=el=>el&&el.nodeType===1&&el!==document.body&&el.childElementCount===0&&!/^(INPUT|TEXTAREA|SELECT|SCRIPT|STYLE|IMG|svg|path)$/.test(el.tagName)&&(el.textContent||"").trim().length>0;
const endEdit=keep=>{if(!editEl)return;const el=editEl,now=el.textContent||"";editEl=null;el.removeAttribute("contenteditable");el.style.outline="";
if(!keep){el.textContent=orig;return}if(now.trim()&&now.trim()!==orig.trim())tell({type:"forja:text-edit",before:orig,after:now,selector:cssPath(el),path:path()})};
const stopEditing=()=>{endEdit(true);editing=false;box&&box.remove();document.documentElement.style.cursor=""};
document.addEventListener("mousemove",e=>{if(!editing||editEl)return;if(isText(e.target))outline(e.target);else box&&box.remove()},true);
document.addEventListener("click",e=>{if(!editing)return;if(editEl&&editEl.contains(e.target))return;e.preventDefault();e.stopPropagation();endEdit(true);const el=e.target;if(!isText(el))return;
box&&box.remove();editEl=el;orig=el.textContent||"";try{el.contentEditable="plaintext-only"}catch(_){el.contentEditable="true"}el.style.outline="2px solid #6366f1";el.focus();
const r=document.createRange();r.selectNodeContents(el);const s=getSelection();s.removeAllRanges();s.addRange(r)},true);
document.addEventListener("keydown",e=>{if(!editing)return;if(editEl&&e.key==="Enter"&&!e.shiftKey){e.preventDefault();endEdit(true)}else if(e.key==="Escape"){e.preventDefault();if(editEl)endEdit(false);else{stopEditing();tell({type:"forja:edit-ended"})}}},true);
document.addEventListener("focusout",e=>{if(editEl&&e.target===editEl)endEdit(true)},true);
addEventListener("message",e=>{if(!allowed.includes(e.origin))return;const m=e.data||{};
if(m.type==="forja:edit-text"){if(m.on){stop();editing=true;document.documentElement.style.cursor="text"}else stopEditing()}
if(m.type==="forja:select"){selecting=!!m.on;if(selecting){stopEditing();document.documentElement.style.cursor="crosshair"}else stop()}
if(m.type==="forja:navigate"&&typeof m.path==="string"){history.pushState(null,"",b+m.path);dispatchEvent(new PopStateEvent("popstate"))}});
document.addEventListener("click",e=>{const t=e.target.closest&&e.target.closest("[data-forja-fix]");if(t){e.preventDefault();tell({type:"forja:fix"})}});
})();</script>`;
}

/** Published apps only: one beacon per page view, including client-side navigations. */
function analyticsBeacon(base: string) {
  return `<script>(()=>{const b=${JSON.stringify(base)};let last="";const pv=()=>{const p=location.pathname.slice(b.length)||"/";if(p===last)return;last=p;
navigator.sendBeacon(b+"/_baas/pv",JSON.stringify({path:p,referrer:document.referrer}))};
const ps=history.pushState;history.pushState=function(){ps.apply(this,arguments);pv()};addEventListener("popstate",pv);pv()})();</script>`;
}

const badge = () =>
  `<a href="${config.publicUrl}" target="_blank" style="position:fixed;right:12px;bottom:12px;padding:4px 10px;border-radius:99px;background:#1c1917;color:#fff;font:12px system-ui;text-decoration:none;opacity:.8;z-index:99999">Hecho con Forja</a>`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const liveStreams = new Set<() => void>();
export function stopLiveReloads() {
  for (const stop of liveStreams) stop();
  clientCache.clear();
}

function liveReload(projectId: string): Response {
  let onEvent: (e: RuntimeEvent) => void;
  let ping: NodeJS.Timeout;
  // The pending reload must be cleared too when the page goes away, or it writes to a closed stream.
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let closeController: (() => void) | undefined;
  const stop = () => {
    if (closed) return;
    closed = true;
    projectEvents.off(projectId, onEvent);
    clearInterval(ping);
    clearTimeout(timer);
    liveStreams.delete(stop);
    closeController?.();
  };
  const stream = new ReadableStream({
    start(controller) {
      closeController = () => { try { controller.close(); } catch {} };
      const enc = new TextEncoder();
      onEvent = (e) => {
        if (e.type !== "files" || !e.paths || e.paths.every(isDevFile)) return;
        // Debounce bursts of writes from the builder into one reload.
        clearTimeout(timer);
        timer = setTimeout(() => controller.enqueue(enc.encode(`data: reload\n\n`)), 300);
      };
      projectEvents.on(projectId, onEvent);
      ping = setInterval(() => controller.enqueue(enc.encode(`: ping\n\n`)), 25_000);
      liveStreams.add(stop);
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

// --- Components with their own stack (forja.json "runtime") -----------------------------

async function proxyStack(req: Request, t: AppTarget, files: FileMap, target: NonNullable<ReturnType<typeof runtimeTarget>>): Promise<Response> {
  const user = await auth.userFromSession(t.project.id, parseCookies(req.headers.get("cookie"))[auth.sessionCookie(t.project.id)], t.env);
  const { stackRuntime } = await import("./languages.js");
  return stackRuntime.handle(req, { projectId: t.project.id, env: t.env, base: t.base, files, component: target.component, path: target.path, user });
}

// --- Endpoints --------------------------------------------------------------------

async function callEndpoint(req: Request, t: AppTarget, routePath: string): Promise<Response> {
  const files = await loadFiles(t);
  const method = req.method === "HEAD" ? "GET" : req.method;
  const ep = endpointRoutes(files).find((e) => e.route === routePath.replace(/\/$/, "") && e.method === method);
  if (!ep) {
    // An api component with its own stack (FastAPI, Express, Go…) owns its /_api/<route>/.
    const stack = runtimeTarget(`/_api/${routePath}`, layoutOf(files));
    if (stack) return proxyStack(req, t, files, stack);
  }
  if (!ep && detectSpringProject(files)) {
    // A Spring Boot backend owns every /_api/ route the project has no TypeScript endpoint for.
    const user = await auth.userFromSession(t.project.id, parseCookies(req.headers.get("cookie"))[auth.sessionCookie(t.project.id)], t.env);
    const { springRuntime } = await import("./languages.js");
    return springRuntime.handle(req, { projectId: t.project.id, env: t.env, base: t.base, routePath, files, user });
  }
  if (!ep) return json({ error: `No existe el endpoint ${method} /_api/${routePath}` }, 404);

  const url = new URL(req.url);
  const cookies = parseCookies(req.headers.get("cookie"));
  const user = await auth.userFromSession(t.project.id, cookies[auth.sessionCookie(t.project.id)], t.env);
  if (method === "POST" && Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json({ error: "Petición demasiado grande" }, 413);
  const rawBody = method === "POST" ? new Uint8Array(await req.arrayBuffer()) : undefined;
  if (rawBody && rawBody.byteLength > MAX_BODY_BYTES) return json({ error: "Petición demasiado grande" }, 413);

  try {
    const mod = await compileServerModule(files, ep.file);
    // Project code runs in the project's sandbox process, never in the platform.
    const out = (await runInSandbox(
      t.project.id,
      "endpoint",
      {
        env_name: t.env,
        file: mod.file,
        base: t.base,
        method,
        url: req.url,
        headers: [...req.headers.entries()].filter(([k]) => k !== "cookie"),
        rawBody,
        query: Object.fromEntries(url.searchParams),
        user,
        execution: resolveServiceExecution(files, ep.file),
        ...(dataScopeOf(ep.file, layoutOf(files)) ? { scope: dataScopeOf(ep.file, layoutOf(files))! } : {}),
      },
      "endpoint",
    )) as SandboxResult;
    const res =
      out.kind === "response"
        ? new Response(out.body.byteLength ? Buffer.from(out.body) : null, { status: out.status, headers: out.headers })
        : json(out.data ?? null);
    for (const c of out.setCookies) {
      // Apps cannot overwrite the platform's own session cookies.
      if (c.name.startsWith("forja_")) continue;
      res.headers.append("set-cookie", cookie(c.name, c.value, t.base || "/", c.maxAge ?? 3600 * 24 * 30, t.env));
    }
    return res;
  } catch (e) {
    if (e instanceof BuildError) {
      log(t.project.id, { env: t.env, level: "error", source: "build", message: e.message });
      return json({ error: `No compila: ${e.message}` }, 500);
    }
    const d: SandboxError = e instanceof SandboxRunError ? e.detail : { name: (e as Error).name, message: (e as Error).message, stack: (e as Error).stack };
    if (d.status) return json({ error: d.message }, d.status);
    if (d.name === "AiUnavailableError") return json({ error: d.message }, 402);
    if (d.name === "ZodError" && d.issues) {
      const error = d.issues.map((i) => (i.path?.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
      return json({ error, issues: d.issues }, 400);
    }
    log(t.project.id, { env: t.env, level: "error", source: "endpoint", message: `${ep.file}: ${d.stack ?? d.message}` });
    return json({ error: t.env === "preview" ? d.message : "Error interno" }, 500);
  }
}

type SandboxResult =
  | { kind: "json"; data: unknown; setCookies: { name: string; value: string; maxAge?: number }[] }
  | { kind: "response"; status: number; headers: [string, string][]; body: Uint8Array; setCookies: { name: string; value: string; maxAge?: number }[] };

const MAX_BODY_BYTES = 10 * 1024 * 1024;

// --- Built-in services --------------------------------------------------------------

async function baasRoute(req: Request, t: AppTarget, p: string): Promise<Response> {
  const pid = t.project.id;
  const cookieName = auth.sessionCookie(pid);
  const token = parseCookies(req.headers.get("cookie"))[cookieName];
  const sessionCookie = (value: string, maxAge: number) => ({ "set-cookie": cookie(cookieName, value, t.base || "/", maxAge, t.env) });
  const body = async () => (await req.json().catch(() => ({}))) as Record<string, string>;
  const ip = t.clientIp ?? "unknown";

  try {
    // Abuse limits, per visitor IP and app. Counts are in memory (one process).
    const limits: Record<string, [number, number]> = {
      "POST auth/signup": [10, 10 * 60_000],
      "POST auth/login": [20, 10 * 60_000],
      "POST auth/reset/request": [5, 15 * 60_000],
      "POST auth/reset/confirm": [20, 15 * 60_000],
      "POST storage/upload": [60, 10 * 60_000],
      "POST ai/chat": [30, 60_000],
      "POST pv": [120, 60_000],
      "POST log": [120, 60_000],
    };
    const key = `${req.method} ${p}`;
    if (limits[key]) await rateLimit(`app:${pid}:${key}:${ip}`, ...limits[key]!);
    // Auth and AI calls must be JSON: a cross-site form cannot send that without a preflight.
    if ((p.startsWith("auth/") || p === "ai/chat") && req.method === "POST" && !isOAuthCallback(p) && !(req.headers.get("content-type") ?? "").includes("application/json")) {
      return json({ error: "Se espera JSON" }, 415);
    }

    if (p === "auth/providers" || p.startsWith("auth/oauth/")) {
      const handled = await oauthRoute(req, {
        projectId: pid,
        projectName: t.project.name,
        env: t.env,
        base: t.base,
        origin: t.base ? new URL(req.url).origin : appOrigin(t),
        clientIp: ip,
        loadFiles: () => loadFiles(t),
        shareToken: t.env === "preview" ? () => shareToken(t.project, 1) : undefined,
        sessionCookie: (value, maxAge) => cookie(cookieName, value, t.base || "/", maxAge, t.env),
        log: (level, message) => log(pid, { env: t.env, level, source: "request", message }),
      }, p);
      if (handled) return handled;
    }

    switch (key) {
      case "GET auth/me":
        return json({ user: await auth.userFromSession(pid, token, t.env) });
      case "POST auth/signup": {
        const r = await auth.signUp(pid, (await body()) as never, t.env);
        return json({ user: r.user }, 200, sessionCookie(r.token, 3600 * 24 * 30));
      }
      case "POST auth/login": {
        const r = await auth.signIn(pid, (await body()) as never, t.env);
        return json({ user: r.user }, 200, sessionCookie(r.token, 3600 * 24 * 30));
      }
      case "POST auth/logout":
        if (token) await auth.signOut(pid, token, t.env);
        return json({ ok: true }, 200, sessionCookie("", 0));
      case "POST auth/reset/request":
        await auth.requestPasswordReset(pid, (await body()).email ?? "", t.project.name, t.env);
        return json({ ok: true });
      case "POST auth/reset/confirm":
        await auth.confirmPasswordReset(pid, (await body()) as never, t.env);
        return json({ ok: true });
      case "POST storage/upload": {
        const user = await auth.userFromSession(pid, token, t.env);
        if (!user && t.env === "published") return json({ error: "Inicia sesión para subir archivos." }, 401);
        const contentLength = Number(req.headers.get("content-length") ?? 0);
        if (contentLength > MAX_FILE_BYTES + 1024 * 1024) return json({ error: "La petición supera el límite de carga de 100 MB" }, 413);
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) return json({ error: "Falta el archivo" }, 400);
        if (file.size > MAX_FILE_BYTES) return json({ error: "El archivo supera 100 MB" }, 413);
        const obj = await putObject(pid, new Uint8Array(await file.arrayBuffer()), { filename: file.name, contentType: file.type });
        return json({ ...obj, url: `${t.base}/_baas/storage/files/${encodeURIComponent(obj.key)}` });
      }
      case "POST ai/chat": {
        const user = await auth.userFromSession(pid, token, t.env);
        if (!user) return json({ error: "Inicia sesión para usar la IA." }, 401);
        const b = (await req.json()) as { messages: { role: "user" | "assistant"; content: string }[]; system?: string; model?: string };
        const r = await appAiChat(pid, { messages: b.messages, system: b.system, model: b.model });
        return json({ text: r.text, credits: r.credits });
      }
      case "POST pv": {
        if (t.env !== "published") return new Response(null, { status: 204 });
        const b = JSON.parse(await req.text()) as { path?: string; referrer?: string };
        await recordPageView(pid, {
          ip: t.clientIp ?? "",
          userAgent: req.headers.get("user-agent") ?? "",
          path: String(b.path ?? "/"),
          referrer: b.referrer,
        });
        return new Response(null, { status: 204 });
      }
      case "POST log": {
        const b = JSON.parse(await req.text()) as { level?: string; message?: string };
        log(pid, { env: t.env, level: b.level === "error" ? "error" : "info", source: "client", message: String(b.message ?? "").slice(0, 4000) });
        return new Response(null, { status: 204 });
      }
    }
    if (req.method === "GET" && p.startsWith("storage/files/")) {
      const obj = await getObject(pid, decodeURIComponent(p.slice("storage/files/".length)));
      if (!obj) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(obj.data), { headers: uploadHeaders(obj.contentType, obj.filename) });
    }
    return json({ error: "No encontrado" }, 404);
  } catch (e) {
    if (e instanceof RateLimitError) return json({ error: e.message }, 429, { "retry-after": String(e.retryAfterSec) });
    if (e instanceof auth.AuthError) return json({ error: e.message }, e.status);
    if (e instanceof StorageLimitError) return json({ error: e.message }, e.status);
    if (e instanceof AiUnavailableError) return json({ error: e.message }, 402);
    throw e;
  }
}
