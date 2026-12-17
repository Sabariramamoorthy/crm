# Closer Signals — rules for AI agents

Closer Signals is a separate service. It finds public posts that show buying
intent, qualifies them, and sends them here with a signal id. The CRM stores
that id so revenue can be traced to the signal. `apps/api/src/signals` is the
whole integration. Read `docs/api.md` first.

## The integration is optional

Four variables, all optional, documented in `.env.example`:
`SIGNALS_WEBHOOK_SECRET`, `SIGNALS_URL`, `SIGNALS_PRIVATE_KEY`, `SIGNALS_ISSUER`.

- **No secret**: both inbound routes answer 503. Nothing else changes.
- **No key or no address**: `signals.token` answers `configured: false`.
- **A bad key**: logged once at boot, then the same as no key. Never a throw.

## No scoring here

Signals scores and qualifies. The API stores ids and copies them. It does not
judge a lead, and it does not match people by name. The one lookup for an
existing contact is the exact email, the same key `contacts.create` refuses a
duplicate on.

## The attribution rules

`signal-attribution.ts` is the only writer of `sourceSignalId` on a deal and of
`DealSignal`. Every rule below has a test in
`test/signals-attribution.integration.spec.ts`. These tests protect revenue
numbers: change a rule and its test in the same commit.

- **First touch, never overwritten.** `sourceSignalId` is set when a record is
  created from a signal. No code path updates a value that is already set. The
  deal write is `updateMany({ where: { sourceSignalId: null } })`, so the guard
  is in the statement.
- **A new deal takes its company's source.** A deal needs a company and has no
  contacts at creation, so `deals.create` copies from the company.
- **Then from the first linked contact that has one.** `deals.attachContact`
  copies the contact's source when the deal has none **and the signal arrived
  before the deal existed**. A signal that arrives later is `INFLUENCED`.
- **A sourced deal has a `SOURCED` `DealSignal` row.** Every other signal that
  reaches the deal is `INFLUENCED`. The pair `(dealId, signalId)` is the key.
- **An existing contact keeps its source.** The signal is recorded in
  `ContactSignal` as `INFLUENCED`, lands on that contact's open deals, and
  follows the contact onto later deals.
- **`ContactSignal` is the idempotency record.** One row per signal id. A
  repeat of `lead.qualified` answers from it and writes nothing.

## The three routes

| Route | Auth | Does |
| --- | --- | --- |
| `POST /api/signals/events` | `X-Signature` | `lead.qualified` creates or links a contact and a company |
| `POST /api/deals/{id}/signals` | `X-Signature` | Links a signal to a deal as influenced |
| `GET /rest/signals/deals?since=` | `x-api-key` | Deals with a signal, changed since a time |

`X-Signature` is the hex HMAC-SHA256 of the raw body. The body is read from the
stream, never from a parsed object, because a re-serialised body has other
bytes.

The pull is the tRPC procedure `signals.dealsUpdatedSince` on the REST bridge.
It returns only deals with a linked signal. Anything that links a signal to a
deal also moves the deal's `updatedAt`, or the pull never sees the link.

## Deleted deals leave a row

`purge` removes the deal, so `recordDeletedDealSignals` writes a
`DeletedDealSignal` row first, inside the purge transaction. A company purge
cascades to its deals and calls the same function. The pull returns those rows
with `deleted: true`. An archived deal is also `deleted: true` until restored.

## The token

`signals.token` signs a five-minute JWT with the install's private key:
`iss`, `aud` (`closer-signals`), `sub`, `role` (`admin` for an owner or admin,
else `member`), `iat`, `exp`, and `email` and `name` when known. It is
session-only: an API key cannot mint one. `signals.status` returns the public
key to register in Signals.

## Contract fixtures

`apps/api/test/fixtures/signals` holds the example bodies. The signals service
tests against the same files. A change to a contract changes the fixture.
