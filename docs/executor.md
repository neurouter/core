# Code-mode executor

Code mode (`run_script`) runs agent scripts in Pydantic Monty inside a separate executor process. The server talks to
it over one connection with a small frame protocol: each run is multiplexed by its run id, and every tool call the
script makes comes back to the server as a frame, which checks it against the run's capability and sends it through
the normal policy pipeline. The executor holds no credentials and never calls an API itself.

`NEUROUTER_EXECUTOR_MODE` picks where the executor runs:

| Mode | Where | Use |
|---|---|---|
| `embedded` (default) | a child process of the server, over a Unix socket | single container, local installs |
| `remote` | another process or service, at `NEUROUTER_EXECUTOR_URL` | production: isolate scripts from the server's secrets and network |
| `local` | inside the server process | tests and development only (refused in production) |
| `off` | nowhere | code mode unavailable |

## Remote executor

Start the executor from the same image or the `@neurouter/executor` package:

```sh
NEUROUTER_EXECUTOR_TOKEN=<at least 32 chars> neurouter-executor --tcp 0.0.0.0:7777   # raw TCP (Kubernetes, VMs)
NEUROUTER_EXECUTOR_TOKEN=<at least 32 chars> neurouter-executor --ws :8080           # WebSocket (HTTP-only platforms)
```

In the Docker image (`ghcr.io/neurouter/core`) run `node apps/executor/dist/main.js --ws :8080` as the container's
arguments (the image's CMD), not as its entrypoint: the entrypoint pins the Monty binary (path and sha256) as for the
server. `--ws` alone listens on `$PORT`
(else 8080). Executor settings: `NEUROUTER_EXECUTOR_POOL_MAX` (workers, default 4), `NEUROUTER_EXECUTOR_PREWARM`
(default 2), `MONTY_BINARY_PATH`, `MONTY_BINARY_SHA256`, `LOG_LEVEL`.

Server settings:

| Variable | Meaning |
|---|---|
| `NEUROUTER_EXECUTOR_MODE=remote` | use a remote executor |
| `NEUROUTER_EXECUTOR_URL` | `tcp://host:port`, `unix:///path.sock`, `ws://host:port/` or `wss://host/` |
| `NEUROUTER_EXECUTOR_TOKEN` | the shared secret (at least 32 characters), sent in the protocol's `hello` frame |
| `NEUROUTER_EXECUTOR_AUTH` | WebSocket only: `none` (default) or `gcp-id-token`, see below |
| `NEUROUTER_EXECUTOR_IDLE_SEC` | WebSocket only: close the connection after this many seconds without a run (default 60; `0` keeps it open) |

### WebSocket transport

Platforms that route only HTTP (Cloud Run, most serverless containers, many ingress controllers) can't carry raw TCP.
With `--ws` the executor accepts WebSocket upgrades on any path and answers `GET /` and `GET /healthz` with 200. The frames are the
same as over TCP, so the limits are too: 2 MiB per frame, larger tool results split into parts.

The server keeps one connection per server process and multiplexes every run on it:

- **On demand.** The connection opens for the first run (or the first health check) and closes after
  `NEUROUTER_EXECUTOR_IDLE_SEC` with no run in flight, so an executor that scales to zero can stop. An idle server
  still reports the executor healthy (the last connection worked); it does not wake the executor to check.
- **Cold starts.** A run waits up to 30 s for the connection, which covers the executor starting from zero. The server
  starts connecting at boot, in parallel with its database setup.
- **Reconnects.** If the connection drops, runs in flight on it fail with `executor_disconnected` (the agent can run
  the script again) and the next run reconnects. While the executor can't be reached, health reports it unavailable,
  `run_script` is hidden, and the server retries every 10 s.
- **Long-lived connections.** A connection older than 50 minutes takes no new runs: the next run opens a fresh one and
  the old one closes when its runs finish. Set the platform's request timeout above that (Cloud Run: 3600 s).

### Cloud Run

A layout that keeps scripts away from everything the server holds:

- **Executor service.** Same image, with container arguments `node apps/executor/dist/main.js --ws :8080`
  (`gcloud run deploy --args`; `--command` would replace the entrypoint that pins the Monty binary), the
  executor token as its only secret, and no database attachment. Its service account has no IAM roles. Concurrency
  counts WebSocket connections (one per server instance), not runs; `NEUROUTER_EXECUTOR_POOL_MAX` bounds the
  parallel runs per executor instance.
- **Private.** `--ingress internal`, with `roles/run.invoker` granted only to the server's service account. Set
  `NEUROUTER_EXECUTOR_AUTH=gcp-id-token` on the server: it sends a Google ID token from the metadata server (audience:
  the executor's `https://` URL) on the upgrade, and the `hello` token is still checked.
- **No egress.** Direct VPC egress with `--vpc-egress all-traffic` into a subnet of a VPC network whose firewall
  denies all egress, without Private Google Access. VPC firewall rules don't cover DNS answered by the metadata
  server, so also attach an empty Cloud DNS private zone for `.` to that network: every name then fails to resolve.
  Scripts then can't open connections out or resolve names, even after an escape from the interpreter.
- **Metadata server.** Cloud Run always serves its metadata server, firewall or not: a process in the executor
  container's own network can get an access token and ID tokens for the executor's service account. The Monty
  workers, where a script runs, don't have that network (see *Worker network isolation* below; set
  `NEUROUTER_EXECUTOR_NETWORK_ISOLATION=required`), and the account still gets no IAM roles (nothing grants it
  `run.invoker`) in case something else in the container is compromised.
- **Reaching an internal service.** The server needs Direct VPC egress too. `--vpc-egress private-ranges-only`
  keeps its normal outbound traffic (APIs, model providers, Cloud SQL) on the default path. Its subnet needs Private
  Google Access, and the executor's `run.app` host must resolve to `private.googleapis.com` (199.36.153.8/30): a
  Cloud DNS private zone for exactly that host on the server's network, with an A record to those four addresses.
  Don't point all of `run.app` there, or the server's other `run.app` calls change path too.
  Use that same host in `NEUROUTER_EXECUTOR_URL` (the `<service>-<project number>.<region>.run.app` form): the
  service's other URL form isn't in the zone, leaves through the default path and gets a 404 from internal ingress.
- **Health checks.** Cloud Run reserves paths ending in `z` on `run.app` hosts, so `GET /healthz` doesn't reach the
  executor there; `GET /` answers the same.
- **Scale.** Minimum instances 0 gives a cold start on the first script after idle; set it to 1 to avoid that.

## Worker network isolation

Scripts run in Monty worker processes, which talk to the executor over pipes only. On Linux the executor starts
each worker in its own user and network namespace (`unshare --user --map-current-user --net`, util-linux): the
worker has no network interfaces, so code that escaped the interpreter can't open connections, resolve names,
reach a cloud metadata server (no tokens) or any other host. From the child user namespace it also can't read the
executor's memory or environment. The worker keeps its uid (with util-linux 2.38+, else it runs as the overflow
uid), and the CPU time limit still applies (the wrapper execs the binary, so the worker keeps its pid).

`NEUROUTER_EXECUTOR_NETWORK_ISOLATION` (executor, and the server for embedded and local executors):

| Value | Behaviour |
|---|---|
| `auto` (default) | Isolate when the platform allows unprivileged user namespaces; otherwise log a warning and run workers on the executor's network |
| `required` | Isolate, or refuse every script: the executor still answers, health is not ok and says why (`/readyz`, console), and runs fail with `executor_unavailable` |
| `off` | Don't isolate (logged at startup) |

At startup the executor self-tests the namespace (another network namespace, no interfaces, a connection to the
metadata address and to the internet both fail), and after starting the prewarmed workers it checks that each one
is in a network namespace other than its own. Any failure counts as unavailable. The executor log line
`monty pool started` and the console show `workerNetwork: isolated` or `shared`.

Where it works: Cloud Run (second-generation execution environment) and Linux hosts, VMs, Docker and Kubernetes
nodes that allow unprivileged user namespaces (the container needs no extra capabilities). Some setups block
them, for example Ubuntu's `kernel.apparmor_restrict_unprivileged_userns=1`, a seccomp profile that denies
`unshare`, or sandboxed runtimes: there `auto` falls back with the warning, and `required` refuses scripts. The executor process itself keeps its network (it has to accept connections); it
holds no secrets other than its token.

Console: Settings → Code mode shows the executor as `remote (WebSocket)` with its Monty version and pool size.
`/readyz` includes the executor check.
