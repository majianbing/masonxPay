# Payment Core

The payment core owns money-moving state transitions. It must remain deterministic, idempotent, tenant-scoped, and auditable.

## Source Of Truth

Postgres payment tables and logical shards are authoritative for financial state. Redis, Kafka, read projections, OpenSearch, dashboard caches, and provider callbacks support operations but do not decide payment truth.

Strong consistency is required for:

- payment creation
- confirm, capture, cancel, and refund transitions
- idempotency records
- provider reference mappings
- ledger entries
- outbox event creation
- webhook deduplication

## Idempotency

Every action that moves funds must have two protections:

- an idempotent database state check before executing
- a deterministic provider idempotency key derived from stable identifiers

Provider idempotency keys must not be random UUIDs. They should be derived from payment intent, refund, invoice, attempt, or operation identifiers so retries and concurrent workers cannot double-charge or double-refund.

## Transaction Discipline

Provider calls must happen outside database transactions. Keep transactions short and wrap only state changes, lock acquisition, idempotency reservation, provider-reference persistence, and outbox writes.

Do not add `@Transactional` to methods that perform remote provider calls. Use two-phase service flows where the system reserves or validates state, calls the provider, then records the result in a separate transaction.

## Outbox And Webhooks

Webhook/outbox writes must stay atomic with payment state changes. The database outbox is the recovery source. Kafka publication, webhook fan-out, dashboard projections, and read-model updates consume committed outbox data and must be idempotent.

Provider webhook controllers must deduplicate inbound events before processing and must reconcile into normal payment state services rather than directly mutating state.

## Refund Failure After Acceptance

A provider can accept a refund and report later that the money did not reach the customer. Refund status follows these transitions:

- `PENDING` to `SUCCEEDED` or `FAILED`
- `SUCCEEDED` to `FAILED`, only on a signed provider report
- `FAILED` to `SUCCEEDED`, only when a retry that was already in flight returns a different provider refund id
- otherwise `FAILED` is final

`RefundService.recordProviderRefundFailure` applies the provider report. It matches the provider refund id, then confirms the provider and the provider payment reference before changing a row. It does not compare the provider's test or live flag with the refund's mode, because those two references already identify one refund. It writes `refund.failed` to the outbox in the same transaction, and fails the transaction if that event cannot be written. A merchant can therefore receive `refund.failed` after `refund.succeeded` for the same refund.

The failed amount becomes refundable again only through a new refund request, which carries a new provider idempotency key. The retry worker never re-sends a `FAILED` refund. If a retry already in flight returns a different provider refund id for a refund that failed meanwhile, the provider created a second refund, and the worker records that success.

A report can arrive before the refund's provider reference is stored. When the payment has a `PENDING` refund without a provider reference that is less than one hour old, the report is rejected with a non-2xx response so the provider delivers it again. Any other unmatched report is acknowledged, because the refund may have been made outside MasonXPay.

Stripe is the only provider wired to this path. Its endpoint must be subscribed to `refund.failed` and `refund.updated`. These events skip the event-id deduplication above. The transition is idempotent on the refund's own state, and a processing error returns a non-2xx response so Stripe delivers the event again.

The payment read model takes `refunded_amount_succeeded` from the refunds table on every refund event, so a late failure lowers it.

Known gaps:

- Only events signed with the single platform Stripe webhook secret are accepted. A merchant's own Stripe account is not covered until connectors carry their own webhook secret.
- A Stripe refund that is `pending` when created is never moved to `SUCCEEDED` by a later `refund.updated`. With refund auto-retry on, the worker can mark it `FAILED` while Stripe still pays the customer.
- A refund whose provider call timed out has no provider reference, so a failure report for it cannot be matched until a retry stores the reference. After one hour without a reference the report is acknowledged and not recorded.
- The worker's `FAILED` to `SUCCEEDED` transition writes no audit entry.

## Module Ownership

Payment/refund state transitions belong in backend services, not controllers. Cross-module interactions should go through service interfaces or outbox events. Controllers translate API requests and responses only.

## References

- [Security boundaries](security-boundaries.md)
- [Sharding, Kafka, and Redis](sharding-kafka-redis.md)
- [High-throughput payment core plan](../planning/high-throughput-payment-core-plan.md)
