# Closer Signals contract fixtures

Closer and the signals service test against these files. Change a file here and
in the signals service in the same change.

| File | Route |
| --- | --- |
| `lead-qualified.request.json` | `POST /api/signals/events`, signed |
| `lead-qualified.response.json` | its `200` answer |
| `attach-to-deal.request.json` | `POST /api/deals/{deal_id}/signals`, signed |
| `attach-to-deal.response.json` | its `200` answer |
| `deals-updated-since.response.json` | `GET /rest/signals/deals?since=<ISO time>`, with `x-api-key` |

Signed means the `X-Signature` header holds the hex HMAC-SHA256 of the raw body,
keyed by `SIGNALS_WEBHOOK_SECRET`. A `sha256=` prefix is accepted.

`extracted.email` is optional. With it, an existing contact is linked and the
signal counts as influenced. Without it, a new contact is always created.

`GET /rest/signals/deals` also takes `limit` (1 to 500, default 200) and
`cursor`. Send `next_cursor` back as `cursor` until it is `null`. Only deals
with a linked signal are returned. `deleted` is `true` for an archived deal and
for a purged one; a purged deal has `null` for stage, status, amount, currency
and closed date.
