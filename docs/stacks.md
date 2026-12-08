# Componentes con su propio stack (`runtime` en `forja.json`)

Un componente `web` o `api` de `forja.json` puede declarar `runtime`: Forja deja de compilarlo con
su bundler y lo levanta con los comandos de ese stack (Next.js, TanStack Start, Vite, Node/Express,
FastAPI/Python, Go, Rust, Spring Boot o uno propio). El resto del proyecto (páginas, endpoints y
tareas de Forja, otros componentes) sigue igual.

```json
{
  "version": 1,
  "components": {
    "web":    { "kind": "web", "root": "apps/web", "mount": "/", "runtime": "nextjs" },
    "admin":  { "kind": "web", "root": "apps/admin", "mount": "/admin" },
    "py":     { "kind": "api", "root": "services/py", "route": "py",
                "runtime": { "stack": "fastapi", "entry": "app.main:app", "healthcheck": "/health" } },
    "ledger": { "kind": "api", "root": "services/ledger", "route": "ledger",
                "runtime": { "stack": "rust", "env": { "RUST_LOG": "info" } } },
    "orders": { "kind": "api", "root": "services/orders", "route": "orders", "database": true }
  }
}
```

`admin` y `orders` son componentes de Forja de siempre; `web`, `py` y `ledger` los levanta su stack.

## Campos de `runtime`

| Campo | Qué es |
|---|---|
| `stack` | `nextjs`, `tanstack-start`, `vite`, `node`, `express`, `fastapi`, `python`, `go`, `rust`, `spring-boot` o `custom`. `"runtime": "nextjs"` es la forma corta. |
| `commands` | Cambia solo las fases que nombra. `install` y `build`: un comando o una lista de pasos. `dev` (vista previa) y `start` (publicación y exportación): un proceso que se queda escuchando. `null` desactiva una fase. `custom` exige `start`. |
| `entry` | Lo que vale `$ENTRY`: `main:app` (FastAPI), `server.js` (Express), el jar de Spring o el binario de Rust (por defecto, el `name` de `Cargo.toml`). |
| `port` | Puerto del contenedor exportado (Forja asigna el suyo en la vista previa). Por defecto 3000, 8000 (Python) u 8080 (Go, Rust, Spring). |
| `healthcheck` | Ruta que debe responder < 500 antes de recibir tráfico. Sin ella basta con que el puerto acepte conexiones. |
| `env` | Variables **no secretas**. Los secretos siguen en los secretos del proyecto. No admite `PORT`, `HOST`, `NODE_ENV`, `FORJA_*`… |
| `version` | Versión de la imagen base al exportar (`"22"`, `"3.12"`, `"1.23"`, `"21"`). |
| `image` | Imagen base propia al exportar (`"oven/bun:1"`). |

Un componente con `runtime` no admite `paths`, `conventions`, `database`, `replicas`, `maxConcurrency`
ni `legacyJobNames`: son convenciones del bundler de Forja. `worker` y `library` no pueden declararlo.

### Comandos por defecto

| Stack | install | dev (vista previa) | build | start (producción) |
|---|---|---|---|---|
| nextjs | `npm install` | `next dev --port $PORT --hostname $HOST` | `next build` | `next start --port $PORT --hostname $HOST` |
| tanstack-start | `npm install` | `vite dev --port $PORT --host $HOST --strictPort` | `vite build` | `node .output/server/index.mjs` (plugin Nitro) |
| vite | `npm install` | `vite dev … --base $BASE_PATH/` | `vite build --base $BASE_PATH/` | `vite preview …` |
| node | `npm install` | `npm run dev` | — | `npm start` |
| express | `npm install` | `node --watch $ENTRY` | — | `node $ENTRY` |
| fastapi | venv + `pip install -r requirements.txt` | `uvicorn $ENTRY --reload` | — | `uvicorn $ENTRY --proxy-headers` |
| python | venv + `pip install -r requirements.txt` | `python $ENTRY` | — | `python $ENTRY` |
| go | `go mod download` | `go run .` | `go build -o .forja/bin/app .` | `.forja/bin/app` |
| rust | `cargo fetch` | `cargo run` | `cargo build --release` | `target/release/$ENTRY` |
| spring-boot | — | `mvn spring-boot:run` | `mvn package -DskipTests` | `java -jar target/*.jar` |

Los binarios de Node se llaman desde `node_modules/.bin` (nunca `npx`, que descargaría uno que falte).
Para `pnpm`, `bun`, `uv` o `poetry`, cambia `commands.install` (y la `image` al exportar).

### Sin shell

Cada comando es un programa con sus argumentos; las comillas agrupan palabras. No se admiten `&&`,
`|`, `;`, `>`, `$(…)` ni comillas invertidas: usa una lista de pasos o un script del proyecto. Así el
mismo comando significa lo mismo en el sandbox, en Windows (modo `unsafe`) y en el `CMD` del
Dockerfile. Solo se expanden `$PORT`, `$HOST`, `$BASE_PATH` y `$ENTRY`.

Esto **no** es la frontera de seguridad (`npm run x` ejecuta código del proyecto igualmente): la
frontera es el sandbox de [language-runtimes.md](language-runtimes.md).

## Cómo se ejecuta en Forja

- **Vista previa:** un espacio de trabajo por proyecto y componente. Los cambios de código se
  escriben en su sitio y el servidor de desarrollo los recarga; si cambian las dependencias
  (`package.json`, `requirements.txt`, `go.mod`, `Cargo.toml`, `pom.xml`…) se vuelve a ejecutar
  `install` y se reinicia. Sin `dev`, la vista previa compila y arranca como producción.
- **Publicación y `check_build`:** `install` + `build` en una carpeta nueva por contenido; luego
  `start`. El proceso nuevo recibe tráfico cuando responde y el anterior termina sus peticiones.
  `check_build` muestra el comando que falló con su salida.
- **Rutas:** un `web` recibe la ruta completa con su mount (en Next.js, `basePath:
  process.env.BASE_PATH` si el mount no es `/`); un `api` recibe la ruta sin `/_api/<route>`, igual
  que el backend Spring. Los endpoints TypeScript de Forja tienen prioridad en `/_api/`.
- **Entorno del proceso:** `PORT`, `HOST`/`HOSTNAME` (127.0.0.1), `BASE_PATH`, `NODE_ENV`, los
  secretos del proyecto, `env` del manifiesto, `FORJA_ENV`, y `FORJA_DATA_URL` + `FORJA_DATA_TOKEN`
  (mismo puente de datos que Spring: `POST /query` y `POST /exec`).
- **Cabeceras:** `X-Forja-Proxy-Token` (secreto por proceso: **rechaza** peticiones sin él, cualquier
  proceso del host alcanza el puerto), `X-Forja-User` (JSON en base64url), `X-Forja-Env`,
  `X-Forwarded-Host`/`Proto`. Las cookies de Forja no llegan y la app no puede escribir `forja_*`.
- **Límites:** comparten `FORJA_LANG_*` con Spring (procesos vivos, inactividad, tiempo de compilación).
  Las compilaciones e instalaciones van de una en una en el host.

## Exportar para producción

Cada componente con `runtime` se exporta como `services/<nombre>/` con su código (sin
`node_modules`, `.next`, `target`, `.venv`…) y un Dockerfile generado: imagen del toolchain,
`install`, `build`, `ENV` (`PORT`, `HOST=0.0.0.0`, `BASE_PATH`, `env`), `EXPOSE` y `CMD` del `start`.
El gateway nginx lo enruta (web en su mount, api en `/_api/<route>/` quitando el prefijo, con
WebSockets). En la exportación recibe `DATABASE_URL` del rol de la app en lugar del puente de datos.

## Servidor

La imagen trae Node, Python 3 y bubblewrap. Java/Maven con `JAVA=1` (por defecto). Go y Rust son
opcionales: `--build-arg GO=1` / `RUST=1` (o `FORJA_GO=1` / `FORJA_RUST=1` en Compose/Coolify).
Si falta un toolchain, la vista previa y `check_build` lo dicen («Rust (cargo) no está instalado en
este servidor»).

## Pendiente

- Sin WebSockets en la vista previa: el HMR del servidor de desarrollo no llega; recarga la página.
- `worker` con stack propio (Celery, consumidores en Go…).
- Pasar `HTTPS_PROXY`/certificados a `install` en servidores detrás de un proxy corporativo.
- Studio: selector visual de stack (hoy se edita `forja.json` o lo hace el agente).
