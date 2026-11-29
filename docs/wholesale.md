# Wholesale on Square (LFPP)

How FarmLink runs SJCA wholesale orders on Square. Design agreed Nov 26, 2026.

## Order flow

| Step | FarmLink status | What happens |
|---|---|---|
| Buyer orders | pending | Square order at the Little Farm Stop location, pickup or delivery, one farm per order. Tax certificate checked first. Per-order buyer fees added. Terms saved to `wholesale_orders/{orderId}`. |
| Farm confirms | confirmed | No invoice yet. |
| Drop-off and check-in | in_transit | Short items fixed (`received_items`), once-per-day delivery fee added, then the invoice is created and texted. |
| Pickup or delivery | delivered | Recorded in order metadata; Square completes the order once it is paid. |
| Tuesday payout | | Sold list per farm for orders completed the Tuesday to Monday before. Draft only. |

## Settings

| Setting | Where | Value |
|---|---|---|
| Location | `SQUARE_LOCATION_ID` | The Little Farm Stop location (decided Nov 29, 2026; no separate location for now) |
| Wholesale category | `SQUARE_CATEGORY_ID` | [Wholesale category id: create the category in the Square Dashboard first] |
| Taxes blocked on wholesale lines | `SQUARE_EXEMPT_BLOCK_TAX_IDS` | [the seller's catalog tax ids, comma separated] |
| Taxes charged on buyer fees | `SQUARE_FEE_TAX_IDS` | Leave blank: fees are not taxed (SJCA is a nonprofit) |
| Invoice terms | `INVOICE_NET_DAYS` | Days after pickup or delivery |
| Fees | `fee_rules` collection, `PUT /api/admin/wholesale/fee-rules/:id` | [amounts set later] |

A fee rule: `name`, `code`, `percent` and/or `flat_cents`, `payer` (buyer or farmer), `applies_to` (all or delivery), `per` (order, or buyer_delivery_day for a delivery fee charged once per buyer per day), optional `farm_id`/`buyer_id` override, `effective_from`/`effective_to`, `active`. A rule with no amounts is a placeholder and is skipped.

## Sharing the store location

Wholesale runs in the Little Farm Stop location for now. What that means:

- FarmLink only treats items in the Wholesale category as farm listings. A store item named like a farm item is ignored.
- Items FarmLink creates go in the Wholesale category, at this location only.
- Wholesale items still show on the store register and in store sales reports. Filter reports by the Wholesale category to separate them.
- An item made before the category was set has no category, so FarmLink won't see it. Add it to the Wholesale category in the Dashboard.

## Staff routes (admin only, under `/api/admin/wholesale`)

| Route | Use |
|---|---|
| `GET /fee-rules`, `PUT /fee-rules/:id` | See and set fee rules |
| `POST /buyers/:id/tax-exempt` | Record a buyer's certificate (ST-391, SST-F0003 or out-of-state permit) and mark it verified |
| `GET /buyers/tax-exempt` | Buyers who cannot order, or whose certificate lapses within a month |
| `POST /payouts/run` | Build the payout draft (also runs Tuesdays 6am CT) |
| `GET /payouts/:payDay`, `PUT /payouts/:payDay/status` | Review it; mark reviewed or paid (then never rebuilt) |

## Sandbox check

`npm run sandbox:wholesale` (with `npm run emulators` running and `npm run seed` done once) runs the real order code against the Square sandbox and prints PASS or FAIL for each step: certificate block, delivery order with no tax, check-in with short items, the once-per-day delivery fee, invoicing, and the payout search. It cancels its orders and restores the test buyer afterwards. It refuses to run unless `SQUARE_ENVIRONMENT=sandbox`. Fee amounts and prices in it are test values only.

## Production test

`npm run prod:wholesale -- --stage=N` tests the same flow on the live Square account and Firebase, in stages, from a staff computer only. Settings go in `.env.prodtest` in the project folder (gitignored):

| Setting | What it is |
| --- | --- |
| `SQUARE_ENVIRONMENT` | `production` |
| `SQUARE_ACCESS_TOKEN` | the live Square token |
| `SQUARE_LOCATION_ID` | the Little Farm Stop location |
| `SQUARE_CATEGORY_ID` | the Wholesale category (required; stage 1 checks it is a real category) |
| `SQUARE_EXEMPT_BLOCK_TAX_IDS` | the live seller tax ids (stage 1 checks they exist) |
| `GOOGLE_CLOUD_PROJECT` | the live Firebase project id; sign in first with `gcloud auth application-default login` |
| `PROD_TEST_PHONE`, `PROD_TEST_EMAIL` | your own phone and email, for the test farm and buyer |
| `PROD_TEST_ITEM_PRICE_CENTS` | price of each test item, in cents |
| `PROD_TEST_MAX_ORDER_CENTS` | no test order may total more than this |
| `ALLOW_REAL_SENDS`, `SEND_ALLOWLIST` | leave both out and every text is simulated; to get the texts, set `true` and your own phone |

Stages (2 to 5 ask you to type the Square location id first):

1. Check only: Square access, the location, the Wholesale category, tax ids, Firebase access, a payout trial run that saves nothing.
2. Set up a test farm and buyer (marked test, hidden from the directory), two test items in the Wholesale category, and test fee rules for the test buyer only.
3. The sandbox check's order flow on test records, then both orders cancelled. No money moves.
4. One pickup order invoiced for one item plus the test service fee. Pay it with your own card at the printed link, run `--stage=4 --after-pay`, then refund it in the Square Dashboard.
5. Clean up: cancel open test orders, set test stock to 0, archive test items, set the test vendor inactive, delete the Firebase test records. The Square test customer stays.

Test orders are numbered `TEST-` and tagged `test` in Square, and the weekly payout leaves them out. The payout code also takes `{ save: false }` for a trial run that saves nothing and closes no orders.

Texts from the deployed app (Square webhooks on test orders) go to the test farm and buyer phone, which is yours.

## Still open

- Whether a restaurant's food purchases count as resale, and certificate retention (rule GR-79).
- Refund policy: refunds are listed on the payout for staff to decide; nothing is deducted automatically.
- Whether fee income counts as LFPP program income.
- Not covered by the sandbox check: taxed fees (fees are untaxed) and paying an invoice. Stage 4 of the production test covers paying.
