# Crave

A personal, local-first Swiggy Food assistant. Describe a meal, compare menu estimates, customize a cart, review its exact bill, choose an eligible payment method, and approve each order separately. TypeScript, Express, OpenAI, MCP and SQLite; no hosted backend.

**Demo:** the credential-free sample flow includes simulated COD/UPI, order confirmation and tracking. It never submits a real purchase.

| Capability | Demo | Live |
| --- | --- | --- |
| Chat, refinements, shared CLI/API ranking | Offline deterministic flow | OpenAI optional; authenticated menu reads |
| Address, variants, add-ons, cart replacement consent | Simulated | Existing MCP adapters, read-back verification |
| Coupons and bill | Sample charges; best supported coupon | Returned eligible codes; only read-back savings verified |
| Final approval, durable attempts, duplicate prevention | Implemented and tested | Implemented; negotiated capability/schema gates |
| COD, UPI app/QR, payment resolution, tracking | Simulated end to end | Adapters implemented; **authenticated live payments unverified** |
| Reconnect and restart recovery | Tested | Exact provider order access must be proven; uncertain outcomes stay blocked |
| Editable memory, forget, learning switch | Implemented | Separate connection scopes; no account identity guessed |

Live access is an external prerequisite. An OpenAI key does **not** authorize Swiggy. Each person connects their own account and supplies their own credentials.

## Prerequisites

Node **24.21.0** (also pinned in `.nvmrc`), npm and a modern browser. SQLite runs locally using `better-sqlite3`. No Docker or external database is required. Install Node with your preferred manager, or `nvm install && nvm use` when nvm is available.

## Quickstart

From the extracted repository root:

```sh
npm ci
cp .env.example .env
# Optional: set your own OPENAI_API_KEY in .env using a text editor.
npm start
```

Open **http://localhost:3000**. `npm start` builds and starts the web app on loopback. PowerShell: use `Copy-Item .env.example .env` instead of `cp`. Demo works without any credentials. Select the sample delivery address, then try “You decide: pizza up to ₹900”.

For development use `npm run dev:web`. For the CLI use `npm run dev`, or `npm run build` then `npm run start:cli`. The CLI shares discovery/ranking and retains its response format; final purchases use the web review flow.

## Connect and order

1. Choose **Use live Swiggy** in the address/onboarding dialog, or start with `USE_MOCK_MCP=false`. Click **Connect Swiggy**. Complete phone/OTP authorization on Swiggy's page, never in chat.
2. Choose a saved address. Addresses are validated server-side; a changed address makes old cards/reviews unusable.
3. Describe a meal. Normally up to three choices are displayed; “you decide” returns one. Open **Review order** to make a local draft.
4. Select required variants, quantities and optional extras. **Update cart & verify total** makes an explicit cart write. An existing cart needs separate replacement consent. Inspect the refreshed fee breakdown and offers.
5. Apply a returned eligible coupon if desired. Demo can compare its known coupon formulas; live cannot promise an exact best discount without provider quotes. No filler items or comparison cart churn occurs. Live coupon removal is disabled when the negotiated catalogue lacks a removal tool; remove it in Swiggy and refresh instead.
6. Choose **Choose payment & review**, then an eligible method. Inspect the exact restaurant, quantities, variants, extras, full address, charges, coupon, total and method. Submit only with the amount-specific final button. General chat “yes” never buys anything.
7. COD placement must return conclusive order evidence. UPI stays **PENDING_PAYMENT** until payment resolution and verified order status. Use the provider-issued UPI app link or QR, then **Check status / tracking** after the shown minimum interval. This custom browser does not embed the official widget or run a competing polling loop. No PIN, OTP, VPA or payment screenshot is requested.
8. Reloading restores durable attempts. After restart, reconnect the original account. Older pending details remain isolated until Swiggy verifies access to that exact order. An interrupted response without an order ID cannot be automatically attributed: check Swiggy; further live purchases stay blocked.

In Demo all order/payment outcomes are simulated and no live commerce call is made. Use **Simulate payment success & check status** to finish the UPI demonstration.

### Live access and environments

The [current authentication guide](https://mcp.swiggy.com/builders/docs/start/authenticate/) documents PKCE and Dynamic Client Registration. This app registers with:

- Name: `Swiggy AI Ordering Agent`
- Redirect: `http://localhost:3000/api/mcp/auth/callback`
- Grant: `authorization_code`; public client (`token_endpoint_auth_method=none`)
- Scope: `mcp:tools`; PKCE `S256`
- Food endpoint: `https://mcp.swiggy.com/food`

Use the exact hostname/port in the registered redirect and browser. If automatic registration or authorization is rejected, apply through [Swiggy access onboarding](https://mcp.swiggy.com/builders/docs/operate/access/) with the exact redirect, Food server, use case and expected volume. Include a demo video. If Swiggy provides an approved public client ID, set `SWIGGY_MCP_CLIENT_ID`. Do not distribute shared tokens or secrets. HTTP 403 does not establish whether a token, account permission, allowlist or provider policy caused the denial.

Staging requires Swiggy allowlisting; set `SWIGGY_MCP_URL=https://mcp-staging.swiggy.com/food` **only after receiving staging access**. Production uses the default endpoint and requires separate approval. No staging or production commerce run has been performed in this implementation. Public hosting is outside this personal loopback release.

## Example prompts

- “Pizza and garlic bread under ₹500”
- “Two burgers and fries under ₹500”, then “make it faster”
- “Actually remove garlic bread”
- “You decide”, or “show options”
- “Pizza” (a budget is optional)
- “No mushrooms today” (temporary), or set persistent exclusions in Preferences
- “Second one” (resolves the latest displayed, unexpired result)
- “Reorder my last order” (only verified saved outcomes; revalidates current menus)

## Payment safety and privacy

Each approval expires after two minutes and is bound to the connection, review/version, address, normalized cart/bill, coupon and payment method. Immediately before placement the server re-reads the cart, checks the hard cap in integer paise and revalidates method eligibility. A SQLite transaction consumes the approval and records a unique attempt **before** the placement call. Writes are serialized in the single local process. Remote exactly-once delivery is not promised: an interrupted request becomes UNKNOWN and is never automatically replayed.

Swiggy's documented Builders Club ₹1000 live cap is also enforced. Payment-dependent discounts are not guessed: live UPI with an existing discount is blocked if the connection cannot quote that discount for UPI before placement. Choose a supported compatible method or remove the discount in Swiggy and review again. The provider has no documented atomic expected-total argument, so local checks cannot eliminate every external cart race.

OpenAI receives the current request, relevant constraints and bounded recent chat context. Its usage incurs your account's API charges. Swiggy receives the delivery/cart/payment identifiers needed for requested actions; real orders cost real money. Browser payment apps receive only provider-issued instructions. QR encoding is local. Keys stay server-side; Swiggy tokens remain in memory. Restart requires login again. Payment links are never written to SQLite or chat history and may disappear on restart; use Swiggy to resume an unresolved payment rather than paying twice.

Data is stored in `swiggy-agent.db` by default: chats, explicit preferences, reviews, transaction snapshots, sanitized state events and verified order outcomes. This file contains private address/order information; protect local disk access. Preferences supports correction, deletion, reset and a learning switch. Deleting a chat removes preference signals derived from it. **Forget preferences & conversations** removes personalization but retains unresolved transactions for safety. Disconnect in onboarding clears local credentials and opens a fresh scope; it does not cancel orders or revoke payment authorizations. Swiggy account/session revocation is managed in Swiggy.

## Architecture

```mermaid
flowchart LR
  UI[Vanilla JS chat and checkout] --> API[Express and SSE]
  CLI[CLI / legacy API] --> Shared[Shared intent and ranking]
  API --> Shared
  API --> Reviews[Cart review service]
  API --> Orders[Durable ordering state machine]
  Shared --> MCP[Typed MCP client and schema gates]
  Reviews --> MCP
  Orders --> MCP
  MCP --> Demo[Offline demo]
  MCP --> Food[Official Food MCP]
  Orders --> DB[(Local SQLite)]
  Reviews --> DB
  API --> DB
```

`src/chat/agent.ts` interprets set/clear/unchanged patches; `src/recommendation/service.ts` handles deterministic matching/ranking. `src/agent/orchestrator.ts` adapts that same pipeline for CLI/legacy consumers. `src/checkout/service.ts` preserves customization, cart replacement and interrupted-write reconciliation. `src/checkout/ordering.ts` owns approvals, durable attempts, payment resolution and recovery. `src/mcp/payments.ts` maps only eligible returned methods. `src/memory/sqlite.ts` applies additive versioned migrations automatically. `public/checkout.js` renders payment/recovery controls using safe text nodes. No commerce tool is executable by the model.

Estimates cover only bounded candidates checked: up to 10 restaurants per query, existing menu pagination limits, 20,000 combinations per restaurant, 80 read operations / 90 seconds per chat search (individual requests also time out). Hard constraints filter first; score balances price, rating, ETA and bounded recency/frequency preference. “Cheaper” changes ranking without changing the hard budget. Ties use total, restaurant name and normalized items. Quantities are menu items, not inferred servings. Unknown fees stay labelled as estimates; menu-name dietary filtering cannot certify ingredients, allergens or nutrition.

## Configuration

| Variable | Default / purpose |
| --- | --- |
| `OPENAI_API_KEY` | Empty: deterministic parsing and replies; optional in demo/live |
| `OPENAI_MODEL` | `gpt-4.1-mini`; configurable chat model |
| `USE_MOCK_MCP` | `true`; first-launch mode, also changeable in onboarding |
| `PORT` | `3000`; server binds `127.0.0.1` |
| `SQLITE_DB_PATH` | `swiggy-agent.db`; private local database |
| `SWIGGY_MCP_URL` | `https://mcp.swiggy.com/food` |
| `SWIGGY_MCP_CLIENT_ID` | Empty: try supported registration |
| `SWIGGY_MCP_REDIRECT_URI` | `http://localhost:3000/api/mcp/auth/callback` |
| `SWIGGY_MCP_ACCESS_TOKEN` | Optional CLI token only; never inherited by web sessions |
| `SWIGGY_MCP_TIMEOUT_MS` | `15000`; request timeout, 100–120000 |
| `SWIGGY_MCP_MAX_RESTAURANTS` | `10`; 1–10 |

The deprecated `SWIGGY_MCP_BASE_URL` remains an origin fallback when the endpoint is unset. No flags are required beyond `.env.example`. Mode changes isolate histories/carts/reviews and do not resolve pending payments. Validation errors name fields without printing secret values. Keep `.env`, databases, backups and logs out of version control.

## Testing and developer onboarding

```sh
npm run check
npm test
npm run build
npx playwright install chromium
npm run test:browser
npm run test:clean
```

`npm test` uses deterministic, local SDK/HTTP fixtures, not personal credentials. `test:browser` launches an actual headless Chromium and isolated database, blocks all remote requests, exercises simulated COD/UPI, replacement, reload recovery, tracking and a narrow viewport. `test:clean` copies source into a new ZIP-style directory without `.env`, a database or `node_modules`, runs `npm ci`, type checks, fixtures, build and browser verification. Dependency/browser downloads require network access; the commerce tests remain offline. CI runs the same fixture/build/browser checks.

The versioned evaluation set is `tests/evaluations/intent-v1.json`. Paid model evaluations are intentionally separate. Before pushing, run `npm run privacy:check` and `npm run privacy:history` to inspect tracked files and untracked publishable candidates for private file types, credential patterns and personal filesystem paths. This is a guard, not a guarantee; review your diff too.

### Backups and manual live verification

Migrations apply automatically and add tables/indexes without deleting the original data. Stop the app before making a private database backup. Restore a backup only with the matching source version and only after reconciling unresolved purchases in Swiggy; an old snapshot can erase evidence of an in-flight order. Never delete the database to fix a migration error.

For a manual staging/live check: obtain approved access, connect your own account, select an address, inspect the negotiated catalogue, and verify discovery. Cart updates and coupon changes require your explicit consent. Inspect the exact final summary and payment choices, then **stop before Place order / Continue to UPI**. Automated verification must never make a real purchase. Live payment behavior remains unverified until the owner independently authorizes and verifies an actual transaction.

### Sharing and independent installations

Multiple people can clone or download this repository and run independent local installations. Each person installs dependencies, creates a private `.env`, supplies their own OpenAI key if desired, and connects their own Swiggy account. No developer-owned account, shared token or hosted database is required. This does not make a shared public server multi-tenant; public hosting still requires separate authentication and tenant isolation.

Only `README.md` is shared Markdown. Local handoffs, reports and notes, credentials, SQLite files, browser sessions, assistant settings, OS metadata and generated artifacts are ignored. Keep `.env.example` blank for credential fields. Source, tests, the lockfile and CI configuration remain shareable. `.gitignore` affects future additions; it does not remove previously committed data or its history. If a secret was ever committed, revoke it and clean the history before publishing. Never upload your working folder as an unfiltered ZIP. Run `npm run export:source` to create a clean temporary folder containing only privacy-checked source files, with no Git history. Review and archive that folder for a history-free download. For GitHub sharing, review the Git history too; export does not rewrite your existing repository.

The repository history has been sanitized to remove local browser profiles, OS metadata and personal commit email addresses. After a history rewrite, use a fresh clone; merging an old clone can restore removed information. Future commits should use a GitHub no-reply email. GitHub-managed old pull-request refs and cached commit pages may require GitHub Support to purge; a force-push cannot delete those internal references.

## Troubleshooting

- **Invalid configuration:** fix named fields in `.env.example`; never paste keys into issues.
- **SQLite native install failure:** verify Node 24.21.0 and platform build tools (Xcode Command Line Tools on macOS; Python/C++ tools on Windows). Re-run `npm ci`; never delete the database to fix a native module problem.
- **“Requests must come from this app”:** open `http://localhost:3000` through the running server and use the same hostname as your configured callback. Restart after updating the code. Top-level login redirects and home-page navigation are allowed; cross-site API requests remain blocked.
- **Invalid callback/state:** use the exact registered localhost URL and restart Connect. OAuth state expires after ten minutes and is single-use.
- **Expired login / 401:** reconnect, then obtain a fresh review. No write is replayed.
- **403 / registration denied:** follow the allowlisting steps above. Local code cannot grant provider access.
- **429:** the app respects `Retry-After` or a bounded precautionary cooldown. Wait for the displayed earliest retry; recovery is not guaranteed. Nothing automatically replays when it ends.
- **Unavailable payment method/schema:** use another returned supported choice or finish in Swiggy. A server tool name alone does not establish input compatibility.
- **UNKNOWN / debit without order / refund pending:** reconcile the saved attempt; check Swiggy before another order or payment. No absence or local timeout proves failure.
- **Missing QR/link after restart:** sensitive payment instructions were intentionally not persisted. Resume in Swiggy; do not create a second charge.
- **Browser tests cannot launch:** install Chromium with the command above; Linux CI may need `npx playwright install --with-deps chromium`.

## Limitations and contributions

Live OAuth, payment and provider-specific response parity require an authorized staging/live account. Missing fee quotes, coupon comparison/removal or account identity capabilities remain explicit limitations, not simulated live success. This is one local user and one running Node process, not a public/multi-instance service. No scheduling, autonomous orders, mobile application, payment secrets collection or alternate commerce provider is included.

Keep changes incremental, preserve adapter contracts and data, add meaningful failure fixtures, then run the checks above. **No repository license file was present; the owner must choose a license before distribution.** No license was invented or replaced.
