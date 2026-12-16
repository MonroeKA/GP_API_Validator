# Global Payments API Validator

Keeps the Global Payments developer portal documentation, sandbox API, and SDKs in sync. Use the terminal shell interactively, or run the same commands in scripts and CI.

```text
   ____ ____       _    ____ ___  __     __    _ _     _       _
  / ___|  _ \     / \  |  _ \_ _| \ \   / /_ _| (_) __| | __ _| |_ ___  _ __
 | |  _| |_) |   / _ \ | |_) | |   \ \ / / _' | | |/ _' |/ _' | __/ _ \| '__|
 | |_| |  __/   / ___ \|  __/| |    \ V / (_| | | | (_| | (_| | || (_) | |
  \____|_|     /_/   \_\_|  |___|    \_/ \__,_|_|_|\__,_|\__,_|\__\___/|_|

  GP API Validator  keep portal docs, sandbox API and SDKs in sync
   SANDBOX   app credentials configured

  /validate   check portal examples against the sandbox
  /monitor    check docs, API and SDKs for drift
  /doctor     check your setup
  /help       every command

  Type / for commands · Tab completes · ↑ history · Ctrl+C clears · /exit leaves

 SANDBOX  ❯ /mo
❯ /monitor  Check portal docs, sandbox API, and SDKs for drift against the baseline
  ↑↓ select · tab complete · ↵ run · esc close
```

## Features

- **Automated Extraction**: Scrapes API documentation using Playwright
  - Extracts code snippets from API Explorer pages and rendered integration guides
  - Discovers every executable Global Payments cURL request in guide code blocks
  - Extracts code snippets in multiple languages (JSON, cURL)
  - Captures request structure (URL, headers, body)
  - Extracts documented HTTP status codes, and the endpoint-specific `error_code` values Global Payments documents for each non-2xx status
  - Handles multi-tab JSON structure (URL & QUERY, HEADERS, BODY)
  - Single-block extraction for cURL commands

- **Live API Testing**: Tests extracted endpoints against the actual API
  - Generates fresh OAuth 2.0 tokens
  - Verifies sandbox authentication through the official Global Payments Node.js SDK
  - Tests multiple HTTP status code scenarios
  - Validates both the HTTP status code *and* that the response body's `error_code`/payload actually matches what's documented for that scenario - a status code alone isn't treated as a pass
  - Skips scenarios (e.g. 500/501/502/504) that can't be safely or deterministically reproduced against the sandbox, and reports them as such instead of a false failure
  - Treats synthetic 403 probes and sandbox-specific 404 error-code responses as skipped when the HTTP status cannot be reproduced or the sandbox returns a different documented-enum value
  - Records test results with timestamps

- **Terminal shell**: An ASCII interface modeled on the [Global Payments CLI](https://github.com/globalpayments/globalpayments-cli)
  - Live command palette as you type `/`, with descriptions, flag hints, and portal page URLs
  - Grey inline suggestions, unique-prefix matching, and persistent history
  - Environment badge in the prompt; non-sandbox environments are shown as blocked
  - Run validation and drift checks, inspect endpoints and baseline pages, and summarize saved reports
  - Explains non-zero exit codes and suggests the next command

## Setup

1. Clone the repository:
```bash
git clone https://github.com/MonroeKA/GP_API_Validator.git
cd GP_API_Validator
```

2. Install dependencies:
```bash
npm install
```

3. Install the PHP and Java SDK verifiers:
```bash
cd sdk-verifiers/php
composer install
cd ../java
mvn package -DskipTests
mvn dependency:build-classpath -Dmdep.outputFile=classpath.txt
cd ../..
```
The Node.js SDK verifier (`sdk-verifiers/node/verify.js`) needs no separate install step — it uses the `globalpayments-api` package already installed by `npm install` at the repo root.

This requires PHP 8+, Composer, Java 8+, and Maven. The Java verifier uses the Developer Portal version `15.1.14`. The PHP portal still lists `2.0.0`, which predates the GP API authentication classes, so the verifier uses the current official release, `14.4.2`.

4. Install Playwright browsers:
```bash
npx playwright install firefox
```

5. Create `.env` file from the example:
```bash
cp .env.example .env
```

6. Edit `.env` and add your Global Payments API credentials:
```
GP_API_APP_ID=your_app_id_here
GP_API_APP_KEY=your_app_key_here
```

Get your credentials from the [Global Payments Developer Portal](https://developer.globalpayments.com/)

## Usage

Start the interactive shell:
```bash
npm start            # or: node shell.js
```

Run `npm link` once to make it available everywhere as `gp-validator`.

Type `/` and a command palette opens under the prompt. It filters as you type and shows a description for each command, flag, and value. After `/validate`, it lists the tracked endpoints and every API reference page on the portal. After a flag that takes a value, such as `--timeout-ms`, it shows what to enter. Grey text after the cursor previews the selected suggestion or a matching history entry.

| Key | Action |
|---|---|
| ↑ / ↓ | Move through the palette, or through history when the palette is closed (filtered by what you've typed) |
| Tab | Accept the selected suggestion, or open suggestions when the palette is closed |
| → / End | Accept the grey inline suggestion |
| Enter | Run the line. A partly typed command runs the palette pick, so `/doc` runs `/doctor`. |
| Esc | Close the palette until you type again |
| Ctrl+C | Clear the line, or stop a running command. Press twice on an empty line to leave. |
| Ctrl+D | Leave (on an empty line) |
| Ctrl+A / Ctrl+E / Ctrl+U / Ctrl+K / Ctrl+W / Ctrl+L | Start / end of line, delete to start / end, delete word, clear screen |

History is saved in `~/.gp-api-validator-history`.

| Command | What it does |
|---|---|
| `/validate [flags]` | Validate `endpoints.json`, or pass a docs URL directly (`/validate <docs-url>` is the same as `--url`). Accepts the same flags as `node cli.js`. |
| `/monitor [flags]` | Check portal docs, sandbox behavior, and SDKs for drift. Accepts the same flags as `node monitor.js`. |
| `/baseline [flags]` | Accept the current portal and SDK state (`monitor.js --update-baseline --skip-live`). |
| `/endpoints` | List the endpoints used by `/validate` |
| `/pages` | List API reference pages and operation counts in the baseline |
| `/reports` | List saved reports in `results/` |
| `/report [latest\|<path>]` | Summarize a validation or drift report in the terminal |
| `/doctor` | Check credentials (never printed), Playwright Firefox, config files, baseline, and SDK toolchains |
| `/help [command]`, `/clear`, `/exit` | Shell utilities |

`/validate`, `/monitor`, and `/baseline` run `cli.js` and `monitor.js` as child processes, so flags, reports, and exit codes match CI. When one fails, the shell explains the exit code: `1` means documentation, API, or SDK drift was found (try `/report latest`), and `2` means the tool could not run (try `/doctor`).

Live validation reports non-reproducible scenarios as skips in the console and each JSON result's `skippedScenarios` array. For example, account-detail GETs use an ID from the sandbox token, while account-edit PATCH requests are not sent against shared sandbox accounts. An operation with every live scenario skipped is reported as `skipped` (not `passed`); review skip reasons before treating it as live-verified.

Commands also run without the interactive prompt:
```bash
node shell.js doctor
node shell.js validate --url "https://developer.globalpayments.com/api/links#post-links"
printf '/validate --extract-only\n/report latest\n' | node shell.js
```
One-shot commands return the command’s exit code. Piped input returns the last non-zero code, or `0` if every command passed.

## CI/CD Pipeline Usage

For automated pipelines, use `cli.js`, a headless batch entrypoint that validates a list of documentation URLs
and reports results in machine-readable form. `/validate` in the shell runs this same script.

```bash
# Validate every URL listed in endpoints.json (extraction + live sandbox test + SDK verification)
node cli.js

# Validate a single operation
node cli.js --url "https://developer.globalpayments.com/api/accounts#getMerchantAccounts"

# Validate every operation on an API reference page (omit #operationId).
# Live testing replays every documented request on the page, including writes, against the sandbox.
node cli.js --url "https://developer.globalpayments.com/api/accounts"

# Validate a custom list of URLs
node cli.js --urls-file path/to/endpoints.json

# Skip live sandbox API calls - just confirm the docs page can still be parsed
node cli.js --extract-only

# Control report locations
node cli.js --out results/report.json --junit results/report.junit.xml
```

Run `node cli.js --help` for the full flag reference (timeouts, `--report-only`, `--quiet`, etc).

**Exit codes** a pipeline can branch on:
| Code | Meaning |
|------|---------|
| `0` | Every tracked endpoint passed |
| `1` | The tool ran fine but found a documentation/API mismatch |
| `2` | The tool itself failed (bad config, missing credentials, crash, timeout) |

**Tracked endpoints** ([endpoints.json](endpoints.json)) is a checked-in list of developer-portal
URLs to validate, so adding a new page to watch is a normal, reviewable PR:
```json
[
  { "name": "Get Merchant's Account info", "url": "https://developer.globalpayments.com/api/accounts#getMerchantAccounts", "liveTest": true }
]
```
A plain array of URL strings also works; `liveTest` defaults to `true` and can be set to `false`
per-entry to only ever run extraction (no sandbox API calls) for that page.

**Reports**: every run writes a JSON report and a JUnit XML report (consumable by most CI
test-reporting integrations) to `results/` by default. These are gitignored - treat them as
build artifacts, not committed files.

**Credentials**: `cli.js` reads `GP_API_APP_ID`/`GP_API_APP_KEY`/`GP_API_ENVIRONMENT` from real
process environment variables first (e.g. CI secrets), falling back to a local `.env` file only
if those aren't already set - so no credentials file needs to be written to disk in a pipeline
workspace.

### Docker

[Dockerfile](Dockerfile) builds a self-contained image (based on Microsoft's official Playwright
image, with the Java/Maven and PHP/Composer toolchains needed by `sdk-verifiers/` layered on top)
so a pipeline doesn't need to install browsers or multiple language runtimes on every run:

```bash
docker build -t gp-api-validator:ci .
docker run --rm \
  -e GP_API_APP_ID -e GP_API_APP_KEY -e GP_API_ENVIRONMENT=sandbox \
  -v "$(pwd)/results:/app/results" \
  gp-api-validator:ci --out /app/results/report.json --junit /app/results/report.junit.xml
```

For extraction only, build with `--target extract-only` to skip installing and building the
Java and PHP SDK verifiers. That image defaults to `--extract-only`.

### GitHub Actions

[.github/workflows/gp-api-validation.yml](.github/workflows/gp-api-validation.yml) builds and runs
the Docker image above:
- **`push` to `endpoints.json`**: validates newly-tracked URLs immediately.
- **`pull_request`** touching the engine (`lib/`, `cli.js`, `monitor.js`, `scripts/`, `test/`,
  `sdk-verifiers/`, `package*.json`, `Dockerfile`): unit tests (`npm test`) plus a secret-free
  smoke test using the `extract-only` Docker target. PRs that change `sdk-verifiers/` still
  build the full image to catch SDK build failures. [endpoints.json](endpoints.json) also includes
  `GET /transactions/{id}` as an extraction-only path-parameter smoke test.
- **`workflow_dispatch`**: on-demand run, optionally against a single URL.

Nightly monitoring is handled by [gp-drift-monitor.yml](.github/workflows/gp-drift-monitor.yml) -
see [Drift monitoring](#drift-monitoring-docs--api--sdks) below.

Set the following as [repository secrets](../../settings/secrets/actions) for the scheduled/push/
dispatch runs to be able to reach the sandbox API:
- `GP_API_APP_ID`
- `GP_API_APP_KEY`

## Drift monitoring (docs ↔ API ↔ SDKs)

[monitor.js](monitor.js) keeps the developer-portal documentation, the live sandbox API and the
Node.js/PHP/Java SDKs in sync. It needs no list of URLs: every run auto-discovers every operation in
the portal's API-reference navigation and downloads each page's published **OpenAPI.json** (the
"OpenAPI.json" export button on every `/api/<page>`), which is used as the documentation source of truth.

| Check (finding category) | What it compares |
|---|---|
| `docs-change` | Today's OpenAPI docs vs the committed snapshot in [baseline/](baseline/) - endpoints, parameters, request fields, response statuses/fields, documented `error_code` values, examples, descriptions |
| `nav-vs-spec` | Portal left-nav (method badge + link) vs the OpenAPI spec the same page publishes |
| `docs-vs-api` | Live sandbox responses vs the docs - status codes, documented `error_code` values, undocumented response fields |
| `docs-vs-sdk` | Static scan of each pinned SDK for documented endpoint paths/request fields. Existing gaps are baselined; only **new** gaps are reported |
| `sdk-release` | npm / Packagist / Maven Central releases newer than the SDK versions this repo pins |
| `sdk-verification` | Each SDK can still authenticate against the sandbox |
| `monitor-error` | The monitor could not complete a check (e.g. the portal structure changed) |

```bash
npm run monitor                          # full run, compare to baseline/
npm run monitor:baseline                 # accept the current docs + SDK state as the new baseline
node monitor.js --only links,accounts --skip-live   # quick partial run
node monitor.js --help
```

Reports go to `results/drift-report.json`, `results/drift-report.junit.xml` and `results/drift-summary.md`;
the downloaded specs go to `results/specs/`. Exit codes: `0` no drift, `1` drift found, `2` the monitor could not run.

**Live tests** only call operations that are safe to run unattended: every `GET` without path parameters,
plus anything listed in `liveTest.include` in [monitor.config.json](monitor.config.json) (minus
`liveTest.exclude`). Scenarios the sandbox app is not permitted to run (GP error `40212`) are reported
as "not verified" instead of as drift. **Known/accepted findings** can be silenced with an `ignore` entry
(`{ "key": "accounts#getMerchantAccounts", "category": "docs-vs-api", "reason": "..." }` or `{ "id": "<finding id>" }`).

The nightly monitor also performs a sandbox-only payment lifecycle when `paymentLifecycle.enabled` is
true: it submits a one-major-unit test sale (100 minor units) from the published CNP MOTO example,
retrieves the resulting transaction, then attempts a refund. The sale uses an idempotency key and
unique reference; if the sale response is lost, the monitor looks it up by that reference before
proceeding. The refund is attempted even if retrieval fails. If the sandbox app lacks transaction
permission, the flow is reported as not verified without creating a sale. A refund failure is
reported as drift and may leave the sandbox test transaction for manual cleanup.

**Nightly process** ([gp-drift-monitor.yml](.github/workflows/gp-drift-monitor.yml), 06:00 UTC + on demand):
1. Runs the monitor in the Docker image and publishes the summary, JUnit report and the report artifact.
2. [scripts/sync-drift-issues.mjs](scripts/sync-drift-issues.mjs) keeps **one `api-drift` issue per drifted
   key** (operation like `links#post-links`, page `api:links`, SDK `sdk:node`, or `portal`): new drift opens an
   issue, changed drift updates it with a comment, and resolved drift closes it automatically.
3. If the documentation changed, it opens/refreshes a **`drift/baseline-update` PR** that contains the new
   `baseline/` snapshot. Review the diff: merge it to accept an intentional docs change (the related issues
   close on the next run), or leave it open and get the docs/API/SDK fixed.
4. Drift is tracked through the issues; monitor or workflow-step errors fail the job.

Each run also includes `drift-handoffs.md` in the `gp-drift-report` artifact. It contains an issue handoff
draft and a fix-PR outline for each finding; neither is posted automatically and no fix is generated.
Set the owner and destination repository placeholders in [.github/drift-routing.json](.github/drift-routing.json).
Populated SDK-specific `docs-vs-sdk:<sdk>` fields take precedence over the category entry. Unconfigured
fields remain `TBD`; the destination is advisory, not an integration. Review the report for sensitive information,
reproduce the finding, check for duplicates and confirm the owning team before manually sharing a draft.
Create a fix PR only after inspecting the owning project and deciding a fix is appropriate. Keep the
validator issue linked to the owning team's issue and PR, and do not accept unresolved gaps into the
baseline just to clear a finding.

[Dependabot](.github/dependabot.yml) opens PRs for new SDK releases (npm, Composer, Maven), which re-runs
the SDK checks against the new version. Repository setting required for step 3: *Settings → Actions →
General → "Allow GitHub Actions to create and approve pull requests"*.

## Example URLs

The portal deep-links operations as `/api/<page>#<operationId>` (the old `#/<Tag>/<operationId>` form is still accepted):
- `https://developer.globalpayments.com/api/accounts#getMerchantAccounts`
- `https://developer.globalpayments.com/api/links#post-links`


## Architecture

### Shared engine (`lib/pipeline.js`)
- Extraction (`extractFromUrl`), live API testing (`testAllSnippets`), and SDK verification
  (`verifyAllGlobalPaymentsSdks`) live here, independent of any CLI framing
- Uses Playwright Firefox headless, OAuth 2.0 token generation with SHA512 secrets, and raw HTTP scenario testing
- Delegates to standalone `sdk-verifiers/node`, `sdk-verifiers/php`, and `sdk-verifiers/java` scripts for official SDK authentication verification

### CI/CD entrypoints (`cli.js`, `monitor.js`)
- `cli.js` validates listed endpoints; see [CI/CD Pipeline Usage](#cicd-pipeline-usage)
- `monitor.js` runs drift monitoring; see [Drift monitoring](#drift-monitoring-docs--api--sdks)

### Terminal shell (`shell.js`, `lib/shell.js`, `lib/line-editor.js`)
- Interactive, one-shot, and piped modes with no extra dependencies
- Runs the CI entrypoints as child processes, so shell and pipeline results always match
- `lib/shell.js` contains the command catalog, suggestions, welcome screen, and report rendering
- `lib/line-editor.js` is a raw-keypress line editor that redraws the prompt and palette on each key

### Extraction Process
API reference pages (`/api/<page>#<operationId>`):
1. Download the page's published OpenAPI.json via the portal's export button ([lib/portal.js](lib/portal.js))
2. Convert the operation into request examples, documented status codes, per-status `error_code` values and response fields ([lib/spec.js](lib/spec.js))
3. Test each request example against every documented status code, then run SDK verification

Guide pages (any other URL) still use the rendered-page scraper:
1. Navigate to documentation page
2. Detect API Explorer controls or rendered guide code blocks
3. For API Explorer pages, process each language:
   - Switch language if needed (2s wait for UI update)
   - JSON: Extract from 3 tabs (URL & QUERY, HEADERS, BODY)
   - cURL: Extract single complete command
4. For guide pages, extract and label every GP API cURL request from Playwright-rendered `<pre>` blocks
5. Parse each request's method, URL, headers, and body
6. Extract the documented response codes, then step through each one in the response-code selector to read the endpoint-specific `error_code` values Global Payments documents for it (the "possible values" list next to the `error_code` field)
7. Test each parsed request independently against every documented status code, then run SDK verification as an additional stage

## Output Files

- `results/report-{timestamp}.json` and `.junit.xml` - Endpoint validation reports (`/validate`, `cli.js`)
- `results/drift-report.json`, `.junit.xml`, and `drift-summary.md` - Drift reports (`/monitor`, `monitor.js`)
- `gp-access-token.json` - Generated OAuth 2.0 access token (auto-refreshed, gitignored)

## Security

⚠️ **Important**: Never commit your `.env` file or any files containing API credentials. These files are excluded in `.gitignore`.

## License

MIT License - see [LICENSE](LICENSE) file for details.

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.
- `gp-access-token.json` - Current OAuth token (auto-generated)

## Configuration Files

- `.env` - API credentials (gitignored)
- `config/credentials.json` - Alternative credentials storage (gitignored)
  
## Dependencies

- `globalpayments-api` - Official Global Payments Node.js SDK
- `playwright` - Browser automation for scraping
- Node.js 18+ (native fetch support)

## Technical Details

### Language Detection
- Finds dropdown with class `request-switcher`
- Extracts available languages from dropdown menu items
- Case-insensitive matching (handles "cURL" vs "curl")

### Tab Structure
- JSON uses container `.api-explorer__try-it__json` with sub-tabs
- cURL uses container `.api-explorer__try-it__curl` with single code block
- Waits 2 seconds after language switch for DOM update

### Token Generation
- Uses OAuth 2.0 client credentials flow
- Secret = SHA512(nonce + appKey)
- Tokens valid for ~24 hours
- Auto-refreshes on each test run

### Validation Layers
- SDK verification authenticates with the official Node.js, PHP, and Java SDKs using the configured sandbox credentials
- Each language runs as an isolated subprocess script (`sdk-verifiers/node/verify.js`, `sdk-verifiers/php/verify.php`, `sdk-verifiers/java/src/main/java/SdkVerifier.java`) that prints a single JSON result line, so the three SDKs stay independent of the validator's own dependency versions
- HTTP validation replays extracted requests because the SDK does not expose every documented endpoint as a generic operation
- A status code scenario is only reported as "matched" when **both** the HTTP status and the response content line up with the documentation:
  - For error scenarios (400/401/403/404/...), the response's `error_code` must be one of the values scraped for that endpoint + status (falling back to a generic reference table from Global Payments' [response definitions](https://developer.globalpayments.com/api/definitions/responses) if nothing endpoint-specific was found)
  - For 2xx scenarios, the response body must not contain an error payload
  - A coincidentally-correct HTTP status with an unrelated error body (e.g. a mistakenly-mangled URL returning 404 with a transaction-related error instead of `RESOURCE_NOT_FOUND`) is reported as a content mismatch, not a pass
- Status codes that require a genuine downstream/server failure or a real duplicate-processing race (405, 409, 500, 501, 502, 503, 504) are recorded as **skipped** with an explanation, rather than being silently dropped or reused against the baseline request and reported as a false failure
- SDK and HTTP results are reported independently

## Troubleshooting

**"No code content found"**
- Increase wait times in language switching (line ~448)
- Check if page structure has changed

**Something is missing or misconfigured**
- Run `node shell.js doctor` to check credentials, browsers, config files, and SDK toolchains

**Token generation fails**
- Verify `.env` credentials are correct
- Check network connection to sandbox environment

**Page load timeout**
- Page uses multiple fallback strategies
- Partial extraction attempted on timeout

## License

MIT
