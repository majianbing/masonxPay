# Verify a paid report locally

Run from the repository root with Bash, OpenSSL and Docker Compose v2 or newer. The first build needs network access to download images, Maven artifacts and locked npm packages. No provider account, dashboard session, local JDK or npm install is required.

```bash
./masonxpay capabilities --json
./masonxpay verify paid-report --json
```

The first command only describes the interface. The second runs an isolated reference application. It ignores the repository's Compose environment file, generates disposable credentials and starts PostgreSQL 17, the gateway and a Node runner on an internal Docker network. It publishes no host ports and mounts no host data. The only connector is the TEST simulator with rails disabled. The first build can take several minutes. Build cache can speed up subsequent runs.

## Bring your own app

Try the [paid CSV export](../examples/paid-export.mjs). It imports `@gateway/server`, creates a USD 3.75 order and stores the export in SQLite. The example has no imports from the verifier.

```bash
./masonxpay verify paid-report --app sdk/server/examples/paid-export.mjs --json
```

The CLI resolves the path from your current directory and streams only that file into the disposable runner. **Use trusted, synthetic test code only.** The file runs as a child process in the same container as the verifier, with access to the internal network and disposable merchant credentials. It must be a self-contained Node 22 ES module using Node built-ins and the packaged SDK interface. Bundle local dependencies first. Leave secrets, customer data, real provider calls and production URLs out of the file.

To resolve `@gateway/server` in a separate directory for local tests, use [`./masonxpay sdk pack --json`](../README.md#local-installation). The Docker verifier already includes the SDK and needs no separate install.

### Adapter contract

Export `createApp(options)` returning an object with four fields.

| Field | Meaning |
|---|---|
| `server` | An unbound Node HTTP server. The runner binds the port and restarts the process. |
| `amount`, `currency` | Positive integer price in minor units and uppercase three-letter currency. |
| `expectedReport` | Nonempty expected text for a deterministic fixture, specified independently of the generated output. |

The runner supplies `baseUrl`, `merchantId`, a TEST `secretKey`, `signingSecret`, a synthetic `buyer` bearer value and a `directory` retained across the process restart. It supplies two synchronous counters. Call `onVerified()` for each verified, matching callback, including replays. Call `onJob()` at the start of every generation attempt, even if the result would overwrite an existing file. These counters rely on honest instrumentation.

| HTTP request | App behavior |
|---|---|
| `POST /order` | Require the buyer bearer token. Return an empty 403 for missing or wrong credentials. Create or retrieve the same order via the SDK and return JSON with `paymentId` equal to the gateway intent's UUID. The runner owns the single TEST confirmation. |
| `GET /report` | Require the buyer bearer token. Return an empty 403 for missing or wrong credentials, an empty 402 before payment and 200 with the expected UTF-8 text after fulfillment. |
| `POST /webhook` | Reject unsigned callbacks with 400, 401 or 403. Verify the raw body with the SDK, check the order and terms, persist fulfillment once and acknowledge duplicate delivery. |

Match the [verified callback](../README.md#webhook-verification) against the creation response's `intent.id` UUID. Intents created through `paymentIntents.create` use uppercase currency. For a USD 4.25 purchase compare `payment.amount === 425` and `payment.currency === 'USD'`.

## What an agent can conclude

1. The runner registers a fresh merchant and webhook endpoint. Two order requests must identify the same intent. With `--app` the runner also checks the unpaid response and sends an unsigned synthetic callback, then checks that the report remains locked.
2. The runner confirms once and reads the gateway intent. The report app checks the signature on the raw HTTP body and matches merchant, mode, payment, amount, currency and status to its TEST order. Only then does it generate a report.
3. The verifier reads the original result for comparison. The buyer drops a download after headers. The runner restarts the app, retries the same order and checks that the buyer recovers the original result. Another buyer and an anonymous client must receive empty denials.
4. The runner asks the gateway to replay the same event. A new delivery and verified callback must occur. It checks the result again and counts report executions separately from the saved result. The merchant's TEST payment list must contain only the original intent with one successful simulated payment attempt.

Stdout contains one JSON object. Diagnostics go to stderr. Check both the exit code and the JSON outcome.

On a pass, `amountMinor` and `currency` come from the final gateway read after matching the requested terms. For the supplied CSV example, expect `"amountMinor":375` and `"currency":"USD"`. These are simulated payment amounts. Early failures may have no verified price.

| Exit | Meaning | Next action |
|---|---|---|
| 0 | `pass` | Check `suppliedApp` to distinguish a supplied module from the built-in example. Record evidence only for that run. |
| 1 | `fail` | Inspect `reason` and fix the observed mismatch before changing the check. |
| 2 | `unverified` | A required observation or dependency is missing. Check Docker, build access or the reported stage. Do not infer a declined payment or initiate another payment. |
| 64 | Invalid command | Read `capabilities` and use a supported invocation. |

If the report is correct but an observation is missing, check that your app calls `onJob()` for `missing_job_evidence` and `onVerified()` for `missing_callback_evidence`.

The runner allows 90 seconds for the scenario after startup. The launcher removes its Compose project on exit. If Docker becomes unavailable during cleanup, use the unique `mxverify-` project name printed to stderr to identify only that run. Avoid sharing raw container logs.

## Limits

This is a single-purchase check with one worker and ephemeral storage. It tests loss of the response **after** commit and a process restart. It does not simulate a crash during work or guarantee exactly-once processing in a distributed service. Payment evidence comes from gateway attempts. There is no independent external provider or settlement observation. The checker exercises the database outbox poller and one isolated TEST merchant. It cannot certify a running production service, Kafka delivery, shared TEST/LIVE mode isolation or readiness for live funds.

For the fast SDK tests use `npm --prefix sdk/server test` after installing the locked dependencies. See [webhook migration](../README.md#migrating-existing-handlers) for changes to existing integrations.
