import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Skills that ship with Forja: focused how-tos an agent loads only when the job calls for
 * them (load_skill), instead of every prompt carrying every topic. Each one is written
 * against the exact libraries and versions of the kit, because models know older APIs.
 *
 * Code samples avoid backticks and ${} so they can live in plain template strings; the
 * samples are compiled in test/unit/skills.test.ts, so they cannot drift from the kit.
 */
export interface Skill {
  name: string;
  /** One line shown in every prompt: it decides whether the agent loads the skill. */
  description: string;
  body: string;
  /** Extra reference files by relative path without .md (for example "reference/critique"), loaded one at a time with load_skill and part. Only the skills copied from open-source projects have them. */
  parts?: Record<string, string>;
  /** Set on skills copied from open-source projects: where they come from and under which license. */
  origin?: { source: string; license: string };
}

const AUTHORED_SKILLS: Skill[] = [
  {
    name: "forms",
    description: "Forms with several fields, validation and a submit state (react-hook-form with the contract's zod schema)",
    body: `Install once: add_dependency react-hook-form and @hookform/resolvers.
- Validate with the same zod schema the endpoint parses (contract["POST x/y"].input from helpers/contract.ts): the form and the server can never disagree.
- Use the project's field components from components/ui/ (designed variants built on Input, Textarea and Select from @forja/ui with label and error; those forward refs, so register() works through them). The sample below uses the primitives directly to stay short. Put the form in its feature folder (components/<feature>/NoteForm.tsx).
- Disable the submit with loading while it runs, report success and failure with toast, reset the form after success.

  import { useForm } from "react-hook-form";
  import { zodResolver } from "@hookform/resolvers/zod";
  import { z } from "zod";
  import { api } from "@forja/client";
  import { Button, Input, toast } from "@forja/ui";

  const Schema = z.object({ title: z.string().trim().min(1, "Escribe un título").max(200) });
  type Values = z.infer<typeof Schema>;

  export function NoteForm({ onCreated }: { onCreated: () => void }) {
    const { register, handleSubmit, reset, formState: { errors, isSubmitting } } = useForm<Values>({ resolver: zodResolver(Schema) });
    const submit = handleSubmit(async (values) => {
      try {
        await api.post("notes/create", values);
        toast.success("Nota creada");
        reset();
        onCreated();
      } catch (e) {
        toast.error((e as Error).message);
      }
    });
    return (
      <form onSubmit={submit} noValidate>
        <Input label="Título" error={errors.title?.message} {...register("title")} />
        <Button type="submit" loading={isSubmitting}>Guardar</Button>
      </form>
    );
  }

With a contract, call the typed client (helpers/api.ts) instead of api.post.`,
  },
  {
    name: "charts",
    description: "Charts and dashboards (recharts): bars, lines, areas, pies, with tokens, empty state and accessible labels",
    body: `Install once: add_dependency recharts (version 3).
- Colors come from the tokens: stroke="var(--primary)", fill="var(--primary)", axes and grid with var(--muted) and var(--border). Never hex colors: dark mode would break.
- Always wrap in ResponsiveContainer with a fixed height, give the chart role="img" and an aria-label, and show an EmptyState when there is no data.
- Aggregate in the endpoint (group by day in SQL), not in the browser: send a few dozen points, never thousands.

  import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
  import { EmptyState } from "@forja/ui";

  type Point = { day: string; total: number };

  export function SalesChart({ data }: { data: Point[] }) {
    if (!data.length) return <EmptyState title="Sin ventas todavía" description="Cuando registres la primera venta aparecerá aquí." />;
    return (
      <div role="img" aria-label="Ventas por día">
        <ResponsiveContainer width="100%" height={280}>
          <BarChart data={data}>
            <CartesianGrid stroke="var(--border)" vertical={false} />
            <XAxis dataKey="day" stroke="var(--muted)" tickLine={false} />
            <YAxis stroke="var(--muted)" tickLine={false} width={48} />
            <Tooltip contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: "var(--radius)", color: "var(--text)" }} />
            <Bar dataKey="total" fill="var(--primary)" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    );
  }

For several series use one token per series (--primary, --success, --danger) and a legend; do not rely on color alone.`,
  },
  {
    name: "data-tables",
    description: "Sortable, filterable, always-paginated tables (@tanstack/react-table v8, server-side pages) with loading and empty states",
    body: `Install once: add_dependency @tanstack/react-table (version 8: useReactTable, flexRender).
- Every table is paginated, always, also when it has few rows today. Paginate in the endpoint: limit (zod int 1-100, default 25) plus page/offset (when the screen shows "Página X de Y") or a keyset cursor (feeds and big, growing tables), a fixed allow-list for the sort column, and return { items, total } or { items, nextCursor }. The adapter's query always ends with limit; count(*) only when you show the total.
- The table runs in manual mode (manualPagination, manualSorting, rowCount) and the page and sort live in the URL query, so reload and back keep the place. Fetch with the typed client: xApi.useGet("products/list", { page, limit, sort }).
- Pagination controls: previous/next buttons (disabled at the ends), "Página X de Y", optionally a page size select; keep the previous rows visible while the next page loads.
- Header cells are buttons, so sorting works from the keyboard. Show Skeleton rows while loading and EmptyState when there are no rows.

  import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type OnChangeFn, type PaginationState, type SortingState } from "@tanstack/react-table";
  type Row = { id: number; name: string; stock: number };
  const columns: ColumnDef<Row>[] = [
    { accessorKey: "name", header: "Producto" },
    { accessorKey: "stock", header: "Stock" },
  ];
  type Props = {
    rows: Row[]; total: number;
    pagination: PaginationState; onPaginationChange: OnChangeFn<PaginationState>;
    sorting: SortingState; onSortingChange: OnChangeFn<SortingState>;
  };
  export function ProductsTable({ rows, total, pagination, onPaginationChange, sorting, onSortingChange }: Props) {
    const table = useReactTable({
      data: rows, columns, rowCount: total, state: { pagination, sorting }, onPaginationChange, onSortingChange,
      manualPagination: true, manualSorting: true, getCoreRowModel: getCoreRowModel(),
    });
    return (
      <div>
        <table>
          <thead>
            {table.getHeaderGroups().map((g) => (
              <tr key={g.id}>
                {g.headers.map((h) => (
                  <th key={h.id} aria-sort={h.column.getIsSorted() === "asc" ? "ascending" : h.column.getIsSorted() === "desc" ? "descending" : "none"}>
                    <button type="button" onClick={h.column.getToggleSortingHandler()}>{flexRender(h.column.columnDef.header, h.getContext())}</button>
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((r) => (
              <tr key={r.id}>
                {r.getVisibleCells().map((c) => (
                  <td key={c.id}>{flexRender(c.column.columnDef.cell, c.getContext())}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <nav aria-label="Paginación">
          <button type="button" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>Anterior</button>
          <span>Página {pagination.pageIndex + 1} de {Math.max(table.getPageCount(), 1)}</span>
          <button type="button" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>Siguiente</button>
        </nav>
      </div>
    );
  }

Use the project's components/ui/ buttons for the controls. Style the table in a CSS Module with tokens; wrap it in an overflow-x: auto container so it works at 375 px.`,
  },
  {
    name: "drag-and-drop",
    description: "Reorderable lists and drag and drop (@dnd-kit) with keyboard support and persisted order",
    body: `Install once: add_dependency @dnd-kit/core, @dnd-kit/sortable and @dnd-kit/utilities.
- Keep the order in the database (a position column) and save it with one POST that receives the ids in order; update the screen first and roll back with a toast if the call fails.
- Always add the keyboard sensor so the list can be reordered without a mouse.

  import { useState } from "react";
  import { api } from "@forja/client";
  import { toast } from "@forja/ui";
  import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
  import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
  import { CSS } from "@dnd-kit/utilities";

  type Item = { id: number; label: string };

  function Row({ item }: { item: Item }) {
    const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: item.id });
    return (
      <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }} {...attributes} {...listeners}>
        {item.label}
      </li>
    );
  }

  export function SortableList({ initial }: { initial: Item[] }) {
    const [items, setItems] = useState(initial);
    const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
    const onDragEnd = ({ active, over }: DragEndEvent) => {
      if (!over || active.id === over.id) return;
      const next = arrayMove(items, items.findIndex((i) => i.id === active.id), items.findIndex((i) => i.id === over.id));
      const before = items;
      setItems(next);
      api.post("tasks/reorder", { ids: next.map((i) => i.id) }).catch(() => {
        setItems(before);
        toast.error("No se pudo guardar el orden");
      });
    };
    return (
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
          <ul>{items.map((i) => <Row key={i.id} item={i} />)}</ul>
        </SortableContext>
      </DndContext>
    );
  }`,
  },
  {
    name: "animations",
    description: "Striking, optimized motion (motion/react): orchestrated entrances, scroll reveals, shared layout, springs, lists, reduced motion",
    body: `motion and FadeIn come with Forja (no install). The goal is motion that impresses and still runs at 60 fps on a mid-range phone.
Make it striking:
- Choreograph the first screen: the hero enters in sequence (headline, then supporting text, then the action, then the visual) with staggerChildren 0.06-0.1 and a spring. One memorable sequence beats a fade on every block.
- Scroll reveals: sections and cards rise in with whileInView and viewport { once: true, amount: 0.3 }, staggered within each group.
- Shared layout: layoutId to morph a card into its detail, an active tab indicator, or a selected chip; the layout prop for reorders and size changes; AnimatePresence with mode "popLayout" for lists, and mode "wait" for page or step transitions.
- Micro-interactions: whileHover and whileTap with springs (scale 0.97-1.03, lift y -2), animated counters and progress, success checkmarks, and skeletons that cross-fade into content.
- Depth with useScroll and useTransform (parallax, a progress bar, a sticky scene), driven by motion values, never by React state.
Keep it optimized:
- Animate only transform and opacity, plus filter or clip-path on a few elements. Never width, height, top, left, margin or box-shadow; fake shadows with an opacity pseudo-element. Never use transition: all.
- Prefer springs (type "spring", stiffness 300-500, damping 25-35) and ease-out. Interaction feedback takes 120-250 ms, entrances up to about 600 ms, and exits are shorter than entrances.
- Never block input and never keep content hidden waiting for an animation; staggered groups stay small (about 12 items), and long lists animate only rows that enter or leave.
- Bundle: on pages with heavy motion wrap them in <LazyMotion features={domAnimation} strict> and use m.div instead of motion.div.
- Reduced motion: wrap the app in <MotionConfig reducedMotion="user"> (in pages/_layout.tsx); it keeps opacity and drops movement. For custom values, check useReducedMotion().
- Use will-change only while an element animates, and never on many elements. Pure CSS (@keyframes, transitions, animation-timeline: view()) is fine and costs no JavaScript.
- Verify: walk the flow with browser_test on mobile, and confirm nothing jumps, overlaps or remains invisible.

  import type { ReactNode } from "react";
  import { LazyMotion, domAnimation, m } from "motion/react";
  const group = { hidden: {}, show: { transition: { staggerChildren: 0.08, delayChildren: 0.05 } } };
  const item = { hidden: { opacity: 0, y: 24 }, show: { opacity: 1, y: 0, transition: { type: "spring" as const, stiffness: 380, damping: 30 } } };
  export function Hero({ title, text, action }: { title: string; text: string; action: ReactNode }) {
    return (
      <LazyMotion features={domAnimation} strict>
        <m.section variants={group} initial="hidden" animate="show">
          <m.h1 variants={item}>{title}</m.h1>
          <m.p variants={item}>{text}</m.p>
          <m.div variants={item} whileHover={{ y: -2 }} whileTap={{ scale: 0.97 }}>{action}</m.div>
        </m.section>
      </LazyMotion>
    );
  }

  import { AnimatePresence, motion, useReducedMotion } from "motion/react";

  export function AnimatedList({ items }: { items: { id: number; label: string }[] }) {
    const reduce = useReducedMotion();
    return (
      <ul>
        <AnimatePresence initial={false}>
          {items.map((i) => (
            <motion.li
              key={i.id}
              layout={!reduce}
              initial={reduce ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, y: -8 }}
              transition={{ duration: 0.2 }}
            >
              {i.label}
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
    );
  }`,
  },
  {
    name: "payments",
    description: "Charging with Stripe Checkout: amounts computed on the server, pending orders, confirmation",
    body: `Needs the secret STRIPE_SECRET_KEY: call request_secret and tell the owner to fill it in the Secrets tab. Never ask for it in chat.
- ctx.payments.checkout({ lineItems: [{ name, amountCents, currency?, quantity?, interval? }], successUrl, cancelUrl, mode? }) returns { url }; ctx.payments.getCheckout(id) reads a session back.
- The endpoint takes only ids (product, plan, quantity), signs in the user with ctx.requireUser(), loads the price from your own table and builds the line items from it. The amount NEVER comes from the request (security_scan flags it).
- Order flow: insert an orders row with status 'pending' first (user_id, amount_cents, currency), then create the checkout and return the url; the page does window.location.href = url.
- Confirm on the success page: read the session with getCheckout, and only then mark the order 'paid' (idempotent: update ... where id = $1 and status = 'pending'). Check the exact shape getCheckout returns with call_endpoint before relying on its fields.
- Money is integer cents everywhere; format with Intl.NumberFormat only for display.`,
  },
  {
    name: "email",
    description: "Sending email from endpoints and jobs: confirmations, reminders, limits, safe HTML",
    body: `- ctx.email.send({ to, subject, html, from? }). Until the owner verifies a sending domain, mail to anyone but the owner is redirected to the owner: tell them so in your summary.
- Sending is rate-sensitive: do it behind sign-in and keep a per-user counter in the database (for example an email_log table with user_id and created_at; refuse over a sensible daily number).
- Never put raw user text into html: escape it, or send plain text inside a <p>.
- Reminders: ctx.jobs.runAt("send-reminder", { id }, whenOrDelayMs) works from 1 minute to 7 days ahead; for recurring mail use a job with a cron schedule. Durable enqueue delivery is at-least-once with bounded retries: use provider idempotency keys for mail, since recording sent_at alone cannot prevent a duplicate after a crash.
- Keep the template in a helper (helpers/emails.ts) that returns { subject, html } and cover it with a spec.

  import type { Ctx } from "@forja/server";
  export default async function handler(ctx: Ctx) {
    const user = ctx.requireUser();
    await ctx.email.send({ to: user.email, subject: "Tu cita está confirmada", html: "<p>Te esperamos.</p>" });
    return { ok: true };
  }`,
  },
  {
    name: "file-uploads",
    description: "Uploading and showing files and images: limits, validation, storage keys",
    body: `- Browser: storage.upload(file) from @forja/client returns { key, url, filename, size, contentType }; keep the key (and url) in your table, never the file itself.
- Validate before uploading: accept="image/*" or an explicit list, a size limit (for example 5 MB) and a visible error with ErrorState-style text; show a preview with the returned url.
- Server side, ctx.storage.put(data, { filename, contentType }) / get / delete / list / url. Check the content type against an allow-list and the size against a limit, and never use the client's filename as a path.
- Private files: store the key and serve them through an endpoint that checks ownership (where id = $1 and user_id = $2) instead of exposing the url.

  import { useRef, useState } from "react";
  import { storage } from "@forja/client";
  import { Button, toast } from "@forja/ui";

  export function AvatarUpload({ onUploaded }: { onUploaded: (key: string, url: string) => void }) {
    const input = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);
    const pick = async (file: File | undefined) => {
      if (!file) return;
      if (file.size > 5_000_000) {
        toast.error("La imagen pesa más de 5 MB");
        return;
      }
      setBusy(true);
      try {
        const up = await storage.upload(file);
        onUploaded(up.key, up.url);
      } catch (err) {
        toast.error((err as Error).message);
      } finally {
        setBusy(false);
      }
    };
    return (
      <>
        <input ref={input} type="file" accept="image/*" hidden onChange={(e) => void pick(e.target.files?.[0])} />
        <Button type="button" variant="secondary" loading={busy} onClick={() => input.current?.click()}>Subir imagen</Button>
      </>
    );
  }`,
  },
  {
    name: "dates-and-money",
    description: "Dates, time zones and money: timestamptz, Intl formatting, date-fns for date math, integer cents",
    body: `- Store instants as timestamptz and send ISO strings; store plain calendar days as date. Money is integer cents (amount_cents) in the database and in the contract.
- Format for display with Intl: new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) and new Intl.NumberFormat("es", { style: "currency", currency }).format(cents / 100). Use the owner's language and currency, never a hard-coded locale.
- Date math (add days, start of week, same day) with date-fns: add_dependency date-fns (version 4), import { addDays, startOfWeek, isSameDay } from "date-fns", and the Spanish locale from "date-fns/locale" when it prints names.
- Time zones: a business has one (store it in a table or setting). Compute slots, "today" and reports on the server in that zone, not in the visitor's browser; jobs can set export const timezone = "America/Mexico_City".
- Put formatting in helpers/format.ts with a spec so every screen prints dates and money the same way.

  export const formatDateTime = (iso: string, locale = "es") => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  export const formatMoney = (cents: number, currency = "MXN", locale = "es") => new Intl.NumberFormat(locale, { style: "currency", currency }).format(cents / 100);`,
  },
  {
    name: "jobs",
    description: "Background and scheduled work (jobs/<name>.ts): cron schedule, time zone, limits, safe re-runs",
    body: `A job is a file jobs/<name>.ts (letters, digits, - and _). ctx.jobs.enqueue(name, payload?) returns a durable queue ID after acceptance, not execution. Delivery is at-least-once with bounded retries; a crash can replay an attempt. ctx.jobs.run(name, payload?) starts immediately in the background and resolves before completion; failures go to project logs. Use enqueue when durable acceptance and retries matter. ctx.jobs.runAt(name, payload, dateOrDelayMs) schedules it between 1 minute and 7 days ahead. Cron schedules remain supported.
- export const schedule is optional, only runs in the published app, at most every 5 minutes, at most 10 scheduled jobs per project. export const timezone is optional (default UTC): set the business's zone, for example "America/Mexico_City".
- ctx.payload carries the arguments; the job has the same services as an endpoint (db, email, storage, ai, jobs, realtime, env, log).
- A run may last 15 minutes. Make durable jobs idempotent: a unique business key (for example invoice.order_id), INSERT ... ON CONFLICT and a transaction updating output + status. External effects need provider idempotency keys; a database transaction cannot atomically commit email or payments.
- Optional extraction: forja.services.json = {"version":1,"services":{"orders":{"kind":"service","endpoints":["endpoints/orders/create_POST.ts"],"jobs":[],"replicas":2,"maxConcurrency":8},"invoices":{"kind":"worker","endpoints":[],"jobs":["jobs/invoice.ts"],"replicas":2,"maxConcurrency":1}}}. Assign existing exact endpoint/job filenames once only; workers cannot expose endpoints. Service names are lowercase letters/digits/hyphens, start with a letter, at most 40 characters, and cannot be monolith. Unknown fields fail validation. replicas: 1–8 per service, at most 64 total; maxConcurrency: 1–32. Unassigned files stay in the monolith.
- Many microservices: a manifest holds up to 64 services, so add as many as the domain needs. Create one service per bounded context (orders, billing, notifications…) with kind "service" for its endpoints/<area>/ files and a separate kind "worker" for its jobs; a service cannot mix ownership of a file. Extend an existing manifest by editing forja.services.json (read it first, keep every existing service and setting) rather than rewriting it: create the new endpoint/job files first, then add one entry naming those exact filenames. Start new services at replicas 1 (processes start lazily; raise only for load). The Studio "Servicios → Centro de control" panel lists every service, its entries, queue and lets the user scale or restart each one; no extra code is needed there.
- Routes remain /_api/<route>; imports work normally. All services share the project database owned by app-runtime; this is execution/process isolation, not database-per-service isolation. Local replica pools are not separate Docker containers. Independently scale the existing Docker worker service; never attach several app-runtime containers to shared PGlite.
- For existing apps, inspect tables and migrate additively before assigning entrypoints. Use enqueue for API → worker handoff and read persisted status through an authorized endpoint. Database writes + queue acceptance are not one transaction: handle enqueue failure with safe retries or an outbox/reconciler.
- Try it with the run_job tool and read the result with get_logs; a schedule only fires once published.

  import type { JobCtx } from "@forja/server";

  export const schedule = "0 8 * * 1-5";
  export const timezone = "America/Mexico_City";

  export default async function (ctx: JobCtx) {
    const due = await ctx.db.query<{ id: number; email: string }>("select id, email from reminders where sent_at is null and due_at <= now() order by id limit 100");
    for (const r of due) {
      await ctx.email.send({ to: r.email, subject: "Recordatorio", html: "<p>Te esperamos hoy.</p>" });
      await ctx.db.exec("update reminders set sent_at = now() where id = " + Number(r.id));
    }
    ctx.log("recordatorios enviados", due.length);
  }`,
  },
  {
    name: "microservices-ddd",
    description: "Microservices with DDD and hexagonal architecture, using Forja's service topology and durable jobs",
    body: `Load this skill whenever a request involves multiple services or bounded contexts.
- Decide first whether separate services are justified by independent ownership, deployment or scaling; keep the default monolith when they are not.
- Model domain-driven design around bounded contexts, domain invariants and explicit contracts. Give each service a clear data owner; table ownership is a code convention because all services share one project database and its credentials.
- Keep the domain pure: no ctx, SQL, SDK or runtime imports. Put use cases behind ports; define repository and queue interfaces next to the context. Implement adapters separately and inject them at the endpoint/job entrypoint.
- Every Forja app already uses one bounded context per feature in helpers/<context>/ (domain.ts, ports.ts, application.ts, adapters.ts or adapters/*.ts; see the manual's "Backend"). Splitting into services moves entrypoints, not code: endpoints/<context>/<action>_<METHOD>.ts and jobs/<name>.ts stay inbound adapters and composition roots. Database adapters under helpers must be imported only by server entrypoints, never by pages or browser components.
- Create entrypoint files before assigning them in forja.services.json. Assign exact endpoint/job paths once; workers cannot expose endpoints. Unassigned entrypoints remain in the monolith.
- For real separate apps and services (a monorepo), declare components in forja.json first: {"version":1,"components":{"admin":{"kind":"web","root":"apps/admin","mount":"/admin"},"orders":{"kind":"api","root":"services/orders","replicas":2},"billing":{"kind":"worker","root":"services/billing"},"domain":{"kind":"library","root":"packages/domain"}}}. Inside a service root use services/<name>/domain/, application/, ports.ts, infrastructure/ (adapters) and endpoints/<action>_<METHOD>.ts (served at /_api/<route>/<action>) or jobs/<name>.ts (enqueued as "<component>.<name>"). A web component has its own pages/ (with _layout.tsx), features/ or components/, static/ and base.css. Share code through a library and import it with "~/packages/<lib>/..."; a web component never imports a service's application or infrastructure. Components with replicas or maxConcurrency get their own process pool (scale them in forja.json, not in forja.services.json). Give each service that owns data "database": true: it gets its own schema and its ctx.db runs as a role that can only use it, so a service never reads another's tables. Create its tables with execute_sql and component: "<name>"; share data through HTTP or events (enqueue "<component>.<job>" and keep a local copy of what the receiver needs), handlers idempotent. Never delete or rename an applied migration of a schema in use; to retire a service's database remove "database" and then delete its migrations (its schema and data are kept, publishing warns). Root folders stay the implicit app; do not move them unless asked.
- The native cross-service async mechanism is ctx.jobs.enqueue. It confirms durable acceptance, not completion; delivery is at least once, so handlers must be idempotent. Include only the data the receiver needs, validate payloads, and handle enqueue failure. A database write and enqueue are not atomic; use an outbox/reconciler when losing an event is unacceptable.
- ctx.cache is shared across service replicas for the same project and environment. Include user/tenant IDs in keys for private data, never cache secrets, and invalidate after writes that change the cached result.
- Keep HTTP contracts explicit. Forja preserves /_api/<route> but has no native gRPC listener, per-service credentials or separate databases. Its ctx.cache is JSON storage shared by replicas through the project database, namespaced by environment and bounded by TTL, entry count and value size; it is not Redis or a low-latency cache. Process-local caches are per replica and not durable. Do not invent unsupported infrastructure.
- Verify domain and use cases through ports with run_tests, then check_build, exercise endpoints and jobs, inspect logs/problems, and run security_scan after backend changes. Test retries and duplicate delivery, not only the happy path.

  // Endpoint/job entrypoints compose adapters with application use cases:
  const orders = createPostgresOrders(ctx.db);
  return createOrder({ orders, jobs: ctx.jobs }, input);`,
  },
  {
    name: "migrate-to-components",
    description: "Migrate a legacy project (pages/, endpoints/, helpers/, jobs/, forja.services.json) to forja.json components, one bounded context at a time, without breaking it",
    body: `Load this skill when the owner asks to split a legacy app into services, a monorepo or microservices, or to move a context to its own component or database.
- Legacy projects keep working exactly as they are: never migrate unasked, and never all at once. Say what will move and what stays before extracting.
- 1. Run architecture_migration_plan. It lists each context (endpoints/<ctx>/, helpers/<ctx>/, forja.services.json services), the files that go to services/<ctx>/ and what pages import (that goes to a library in packages/<ctx>/), the routes, jobs, tables (exclusive vs shared) and warnings.
- 2. Fix blocking warnings first: a route prefix that cannot be kept, server adapters imported from pages, cross-context imports between helpers (route them through HTTP or events, or move the shared part to a library).
- 3. extract_component with one context. It compiles the result before writing and undoes everything if something fails. Public routes (/_api/<ctx>/...) and job names stay the same (legacyJobNames), so callers, queued jobs, timers and ctx.jobs.enqueue("name") keep working; scale moves from forja.services.json to forja.json.
- Whole monolith to the standard structure (apps/web, services/api, packages/shared) without splitting it into services: migrate_to_standard. Without apply it only shows the plan; with apply: true it moves everything, keeps every /_api URL, job name and table (api has route "" and no database of its own) and leaves a checkpoint first. /_api/v1 and a schema of its own are separate, later steps.
- 4. Verify: check_build, call_endpoint on every moved route, get_problems, run_tests if the context has specs. Only then extract the next context.
- 5. Database per service is a separate, later step: extract (or re-extract a new context) with database: true and move_tables with tables only that context uses. Shared tables first have to stop being used from outside (API or events). The generated migration runs in preview now and in production when publishing.
- Pages stay in the app; split a frontend into a web component (apps/<name>/ with its own mount) only when the owner asks, and remember a new mount changes URLs.
- If extract_component refuses (unknown context, an existing component already serves the route, non-exclusive tables), explain the reason to the owner; do not move files by hand to get around it.
- A project with a foreign structure (imported repo, src/routes, public/, handlers/create.post.ts...) does not need moving: map it. Declare components whose root is its folders, with "paths" (pages, components, static, styles / endpoints, jobs, migrations) and "conventions" (pages "folders", endpoints "dot" or "folders"); assign process pools in forja.services.json with patterns. Preview every change with check_manifest until nothing important is left outside a component, then write_file the manifests and run check_build.
- Code of another stack (Next.js, TanStack Start, Vite, Express, FastAPI, Go, Rust, Spring Boot) is not mapped with paths: give its web or api component a "runtime" ("nextjs", or { "stack": "fastapi", "entry": "app.main:app", "commands": { ... } }). Forja runs install + dev in the preview and install + build + start when publishing or exporting; commands have no shell (use a list of steps or a script) and only $PORT, $HOST, $BASE_PATH and $ENTRY expand. The process listens on PORT/HOST and must reject requests without X-Forja-Proxy-Token. check_build reports the failing command with its output.`,
  },
  {
    name: "spring-boot",
    description: "Backend in Java with Spring Boot (pom.xml + src/main/java): when the user asks for Java/Spring instead of TypeScript endpoints",
    body: `Use only when the user asks for Java or Spring Boot; TypeScript endpoints stay the default. Forja builds the project with Maven inside an isolated sandbox (Java 17) and runs one JVM per environment, started on the first request and stopped when idle.
- Layout: pom.xml at the project root with parent org.springframework.boot:spring-boot-starter-parent 3.x, <java.version>17</java.version>, spring-boot-starter-web and spring-boot-maven-plugin. Sources in src/main/java/<package>/, config in src/main/resources/application.properties. Frontend files (pages/, components/) are not part of the Maven build. Gradle is not available.
- Keep the backend hexagonal with DDD: <package>/<context>/domain (entities, value objects, pure rules, no Spring), application (use cases + ports as interfaces), adapters/in/web (@RestController), adapters/out/data (port implementations). Wire them in a @Configuration class per context.
- Routing: the browser calls /_api/<path>; Spring receives /<path> (no /_api prefix in @RequestMapping). TypeScript endpoints with the same route win, so do not mix both for one route. Do not set server.port or server.address: Forja passes SERVER_PORT and binds 127.0.0.1.
- Security, required: every request from Forja carries X-Forja-Proxy-Token. Add the filter below so the JVM rejects anything else (other processes on the host can reach its port). The signed-in user arrives in X-Forja-User as base64url JSON {id,email,name,role} (absent when anonymous); never trust a user ID from the body. X-Forja-Env is preview or published.
- Data: the project database is not reachable over JDBC, so do not add JPA, Hibernate, Flyway or a datasource. Call the data bridge: POST {FORJA_DATA_URL}/query with {"sql","params"} returns {"rows":[...]}; POST {FORJA_DATA_URL}/exec with {"sql"} returns {"ok":true}, both with Authorization: Bearer {FORJA_DATA_TOKEN}. /query runs reads and writes (INSERT ... RETURNING, UPDATE ... WHERE id = $1) with $1, $2 parameters (PostgreSQL); /exec takes no parameters, so use it only for fixed SQL without user input. Never concatenate values into SQL. Schema changes stay in migrations/*.sql like any Forja app. Every list endpoint is paginated (limit + offset or a cursor, with a maximum page size).
- Secrets created with request_secret are environment variables (System.getenv). Logs go to stdout and appear in get_logs.
- Verify with check_build (javac errors point at the .java file and line), then call_endpoint and get_logs. The first build downloads dependencies and can take minutes; later builds reuse the cache and only rerun when Java sources or pom.xml change.

  // src/main/java/app/shared/ForjaProxyFilter.java
  @Component
  public class ForjaProxyFilter extends OncePerRequestFilter {
    private final byte[] expected = System.getenv("FORJA_PROXY_TOKEN").getBytes(StandardCharsets.UTF_8);
    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws ServletException, IOException {
      String got = req.getHeader("X-Forja-Proxy-Token");
      if (got == null || !MessageDigest.isEqual(expected, got.getBytes(StandardCharsets.UTF_8))) { res.sendError(403); return; }
      chain.doFilter(req, res);
    }
  }

  // src/main/java/app/shared/ForjaData.java: the outbound data adapter used by every repository.
  @Component
  public class ForjaData {
    private final RestClient http = RestClient.builder().baseUrl(System.getenv("FORJA_DATA_URL"))
      .defaultHeader("Authorization", "Bearer " + System.getenv("FORJA_DATA_TOKEN")).build();
    public List<Map<String, Object>> query(String sql, Object... params) {
      Map<String, List<Map<String, Object>>> res = http.post().uri("/query").body(Map.of("sql", sql, "params", List.of(params)))
        .retrieve().body(new ParameterizedTypeReference<>() {});
      return res.get("rows");
    }
    public void exec(String sql) { http.post().uri("/exec").body(Map.of("sql", sql)).retrieve().toBodilessEntity(); }
  }`,
  },
  {
    name: "auth",
    description: "Accounts: setup_auth, login, sign-up and forgot-password pages, social and OAuth sign-in (Google, Facebook, any OIDC/OAuth 2.0 service), guarding pages and endpoints",
    body: `When the app needs accounts:
- Server: call setup_auth once (it creates the owner's admin account, with no password) and protect every private endpoint with ctx.requireUser() (ctx.requireUser("admin") for admin-only), checking that the row belongs to that user.
- Pages: build pages/login.tsx with sign-in, sign-up and the full forgot-password flow (request a code with auth.requestPasswordReset(email), then auth.resetPassword({ email, code, password }) with the 8-digit code). Use auth.signIn, auth.signUp and auth.signOut from @forja/client, the project's components/ui/ fields with inline errors, and toast for failures.
- Guard private pages with useUser(): undefined means loading (show a Spinner), null means signed out (navigate to /login), an object is the user { id, email, name, role }.
- Tell the owner to set their own admin password with "forgot password".
- Hiding a button is not security: every check that matters is server-side.
- Social / OAuth sign-in (only when the owner asks for Google, Facebook, GitHub, Apple, Microsoft, X, LinkedIn, a company SSO, or any OAuth/OIDC service): call setup_oauth with providers: ["google", "facebook"] (built-in names) and/or providers_json for others ({ "empresa": { "type": "oidc", "discoveryUrl": "https://sso.example.com/.well-known/openid-configuration" } }, or "type": "oauth2" with authorizationUrl, tokenUrl, userInfoUrl, scopes and profile paths { "id", "email", "name", "image" }). It writes forja.auth.json, requests <ID>_CLIENT_ID / <ID>_CLIENT_SECRET as secrets and returns the redirect URLs: give them to the owner exactly, one per provider and environment. Never write credentials in forja.auth.json. These users land in the same accounts as email/password (same useUser(), ctx.requireUser(), roles); a provider account joins an existing one only when the provider vouches for the address.
- Login page buttons: const [providers, setProviders] = useState<AuthProvider[]>([]); useEffect(() => { auth.providers().then(setProviders); const e = auth.oauthError(); if (e) toast.error(e); }, []); then one Button per provider: onClick={() => auth.signInWith(p.id, { redirectTo: "/" })}. In the studio's preview it opens a popup and resolves with the user; published, it leaves the page and comes back signed in. A provider whose secrets are still missing is not listed, so the page works before the owner adds them.

  import { useEffect, type ReactNode } from "react";
  import { navigate, useUser } from "@forja/client";
  import { Spinner } from "@forja/ui";

  export function RequireUser({ children }: { children: ReactNode }) {
    const user = useUser();
    useEffect(() => {
      if (user === null) navigate("/login");
    }, [user]);
    if (user === undefined) return <Spinner />;
    return user ? <>{children}</> : null;
  }`,
  },
  {
    name: "realtime",
    description: "Live updates between users and tabs: channels, publish after writes, refreshing screens",
    body: `- Server: after a write, ctx.realtime.publish(channel, data) in the same endpoint. Name channels by what changes and who may see it: "orders:" + user.id for private data, "orders" only for data every signed-in user may see. Never publish another user's private data on a shared channel.
- Browser: useChannel(channel, handler) from @forja/client, with the handler wrapped in useCallback. Treat the event as a signal and reload with the typed client (reload() of useApi) instead of patching local state by hand.
- Realtime is best effort: the first load always comes from the endpoint, never only from events.

  import { useCallback } from "react";
  import { useApi, useChannel } from "@forja/client";

  export function useOrders(userId: string) {
    const orders = useApi<{ orders: { id: number }[] }>(userId ? "orders/list" : null);
    useChannel("orders:" + userId, useCallback(() => void orders.reload(), [orders.reload]));
    return orders;
  }`,
  },
  {
    name: "seo",
    description: "Search and sharing basics for public pages: title, description, headings, landmarks, images, structured data",
    body: `For every public page (landing, product, article, event, FAQ); private pages (dashboards, settings) only need a title.
- useHead from @forja/client on each page: a specific title under 60 characters and a description under 160, plus a canonical URL when the same content has several addresses. Different pages, different titles.
- Exactly one h1 per page, and the headings below it in order. Semantic landmarks: header, nav, main, section, footer.
- Images: descriptive alt on every meaningful image (empty alt for decoration), width and height set, loading="lazy" below the fold.
- Structured data: a <script type="application/ld+json"> block when the page shows a product, article, event, FAQ, local business or recipe. Use the schema.org type that matches and only facts the page really states; never invent ratings, reviews or prices.
- Links between pages use Link from @forja/client; give links descriptive text ("Ver el menú", not "Haz clic aquí").
- The project's SEO settings (site name, description, robots, sitemap, theme color) are set in the project settings; do not duplicate them in code.

  import { useHead } from "@forja/client";

  export default function Menu() {
    useHead({ title: "Menú del día | Café Aurora", description: "Platos de temporada, desayunos y café de especialidad en el centro de Querétaro." });
    return (
      <main>
        <h1>Menú del día</h1>
        <script type="application/ld+json">{JSON.stringify({ "@context": "https://schema.org", "@type": "CafeOrCoffeeShop", name: "Café Aurora", servesCuisine: "Mexicana" })}</script>
      </main>
    );
  }`,
  },
  {
    name: "design-brief",
    description: "Start here for any new screen or app: decide purpose, audience, tone and one signature idea before writing UI",
    body: `Decide these in a few lines BEFORE writing code; they are what makes the result look intentional instead of generic.
1. Purpose and audience: who opens this, what is the one thing they come to do, on what device (phone in a shop, laptop at a desk)?
2. Tone: pick ONE and commit (editorial and calm, clean and clinical, warm and friendly, dense and technical, playful and bold). The tone chooses the type, the palette, the density and the motion; load "design-system" to turn it into tokens and "frontend-design" for the process of a design lead.
3. One signature idea: a single memorable element (a big numeric readout, a distinctive color block, an unusual layout of the main list). Everything else stays quiet so that one thing is seen.
4. Content first: write the real copy, the real labels and a few realistic sample rows before styling. A layout that only works with lorem ipsum does not work.
5. Hierarchy: one primary action per screen, one h1, a clear second level. If two things shout, one of them is wrong.
Then build with the project's own kit: tokens in base.css, the components/ui/ variants that carry this tone (on @forja/ui and radix primitives, never their stock look), features composed in components/<feature>/, your own CSS Modules for layout. Verify at 375 px and desktop, in light and dark, and run check_standards.
Before you finish, load the skill "impeccable" (part "reference/critique") and judge the result the way a reviewer would.`,
  },
  {
    name: "design-system",
    description: "Turn a tone into tokens: type scale, spacing, radius, shadows and four tested palettes (light and dark)",
    body: `Everything visual comes from the tokens in base.css; change them there and the whole app (and @forja/ui) follows. Never hard-code colors in components.
Type: system font stacks need no loading and look native. For character put a font file in static/ (woff2) and declare it with @font-face in base.css, one family for headings and one for text at most. Scale: --text-sm 0.875rem, --text-md 1rem, --text-lg 1.25rem, --text-xl 2rem; line-height 1.5 for text and 1.15 for large headings; keep text lines under 70 characters.
Spacing: a 4px base (--space-1..5 = 4, 8, 16, 24, 40); use only those values, so rhythm is consistent. Radius: one value (6-8 px sharp, 10-12 friendly, 16+ playful) plus a pill for badges. Shadows: at most two (a subtle one for cards, a strong one for overlays); on dark themes prefer borders to shadows.
Palette recipe: one accent (--primary) with a readable --primary-text, neutrals tinted toward the accent hue, --danger and --success used only for meaning. Contrast: body text 4.5:1 or more, the accent as text or icon on the background 3:1 or more, button text on the accent 4.5:1 or more, in BOTH themes.
These four palettes already pass those ratios in light and dark. They are neutral starting points, not an answer: when the subject has colors of its own (its materials, its street, its landscape), take the accent from there and re-check the contrast. Avoid the look every generated page shares: cream background with a terracotta accent, or near-black with one acid-green accent, unless the brief asks for it.

  Paper (calm, neutral; pair a serif for headings if the tone is editorial):
  light  --bg:#f7f8f6 --surface:#ffffff --text:#1a1c1a --muted:#5d625c --border:#dfe2dc --primary:#0f5f5a --primary-text:#ffffff
  dark   --bg:#0e1211 --surface:#151a19 --text:#eef2f0 --muted:#a3aea9 --border:#28312f --primary:#5eead4 --primary-text:#04201d

  Product (clean, trustworthy):
  light  --bg:#f8fafc --surface:#ffffff --text:#0f172a --muted:#526071 --border:#dbe3ec --primary:#1d4ed8 --primary-text:#ffffff
  dark   --bg:#0b1120 --surface:#111a2e --text:#e6edf7 --muted:#9db0c9 --border:#223049 --primary:#7aa2ff --primary-text:#0b1120

  Fresh (food, health, outdoors):
  light  --bg:#f6faf6 --surface:#ffffff --text:#14231a --muted:#4f6657 --border:#d6e4d9 --primary:#166534 --primary-text:#ffffff
  dark   --bg:#0c140f --surface:#131f17 --text:#e8f3ea --muted:#9bb5a3 --border:#23362a --primary:#4ade80 --primary-text:#06210f

  Ink (technical, creative, dark-leaning):
  light  --bg:#f4f5f6 --surface:#ffffff --text:#15171a --muted:#596068 --border:#dcdfe3 --primary:#0e7490 --primary-text:#ffffff
  dark   --bg:#0d0f11 --surface:#15181b --text:#eceff2 --muted:#a0a8b0 --border:#2a2f35 --primary:#67e8f9 --primary-text:#04222a

Put the light values in :root and the dark ones in @media (prefers-color-scheme: dark) { :root { … } }. Keep --danger #b91c1c (light) and #f87171 (dark), --success #15803d and #4ade80.
Components: turn the tokens into the project's own components/ui/ (Button, Field, Card, Badge, Dialog, EmptyState, ErrorState, Skeleton…) before any screen. Each wraps an @forja/ui or radix-ui primitive for behaviour and accessibility, passes its own class from a .module.css, and exposes the variants this product needs (e.g. Button variant "accent" | "quiet" | "outline", shape "pill" | "square"; Card tone "raised" | "flat" | "inset"). Decide per tone: borders or shadows, radius, density, weight of headings, how the accent appears (fill, underline, outline). Features import only these components, so changing the design is one folder.`,
  },
];

/**
 * Skills copied from open-source projects live as folders next to this file, exactly as
 * published (SKILL.md, references, scripts, data, assets) plus the LICENSE they came with.
 * Nothing in them is edited: Forja only reads their text (SKILL.md and every .md file become
 * "parts" an agent can load) and prepends a note when it serves them (see skills.ts). The
 * scripts and data stay on disk untouched; the agents have no shell to run them.
 * See skills/NOTICE.md for the sources and licenses.
 */
const VENDORED = fileURLToPath(new URL("./skills/", import.meta.url));

/** One line for the index (the upstream descriptions are paragraphs) and where each skill comes from. */
const VENDORED_INFO: Record<string, { description: string; source: string; license: string }> = {
  "frontend-design": {
    description: "Anthropic's design-lead process: ground the design in the subject, avoid templated defaults, plan tokens and layout, build, self-critique",
    source: "Anthropic, github.com/anthropics/skills (skills/frontend-design)",
    license: "Apache-2.0",
  },
  impeccable: {
    description: "Design, critique, audit and polish an interface: craft floor, UX review, layout, type, color, motion, copy and hardening",
    source: "Paul Bakaus, github.com/pbakaus/impeccable (plugin/skills/impeccable)",
    license: "Apache-2.0",
  },
  hallmark: {
    description: "Make new UI look designed, not generated: a hard floor against model defaults, one idea per screen, a sweep before handing back",
    source: "github.com/Nutlope/hallmark (skills/hallmark)",
    license: "MIT",
  },
  "taste-skill": {
    description: "Art direction against the generic look: find the idea in the subject, write the argument and the copy, keep a strict no-ornament house style",
    source: "Leonxlnx, github.com/Leonxlnx/taste-skill (skills/taste-skill)",
    license: "MIT",
  },
  "ui-ux-pro-max": {
    description: "UI/UX design intelligence: ten priority categories of rules, style, palette and font choice, UX guidelines, design dials",
    source: "Next Level Builder, github.com/nextlevelbuilder/ui-ux-pro-max-skill (.claude/skills/ui-ux-pro-max)",
    license: "MIT",
  },
  "web-design-guidelines": {
    description: "Audit UI for accessibility, focus, forms, animation, typography, performance and UX with Vercel's Web Interface Guidelines",
    source: "Vercel Labs, github.com/vercel-labs/web-interface-guidelines",
    license: "MIT",
  },
};

const unix = (text: string) => text.replace(/\r\n/g, "\n");
const SKIPPED_DIRS = /(^|\/)(node_modules|\.git|evals|tests?)(\/|$)/;
const NOT_PARTS = /(^|\/)(SKILL|LICENSE|NOTICE)(\.\w+)?$/i;

function readVendored(): Skill[] {
  if (!existsSync(VENDORED)) return [];
  const out: Skill[] = [];
  for (const dir of readdirSync(VENDORED, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const root = `${VENDORED}${dir}/`;
    if (!existsSync(`${root}SKILL.md`)) continue;
    const text = unix(readFileSync(`${root}SKILL.md`, "utf8"));
    const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
    const info = VENDORED_INFO[dir];
    const description = info?.description ?? /^description:\s*(.+)$/m.exec(m?.[1] ?? "")?.[1]?.trim();
    const body = (m ? m[2]! : text).trim();
    if (!description || !body) continue;
    const parts: Record<string, string> = {};
    const found = readdirSync(root, { recursive: true })
      .map((f) => String(f).replace(/\\/g, "/"))
      .filter((f) => f.endsWith(".md") && !NOT_PARTS.test(f) && !SKIPPED_DIRS.test(f))
      .sort();
    for (const f of found) parts[f.slice(0, -3)] = unix(readFileSync(root + f, "utf8")).trim();
    out.push({ name: dir, description, body, ...(Object.keys(parts).length ? { parts } : {}), ...(info ? { origin: { source: info.source, license: info.license } } : {}) });
  }
  return out;
}

export const BUILTIN_SKILLS: Skill[] = [...AUTHORED_SKILLS, ...readVendored()];
