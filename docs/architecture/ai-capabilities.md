# AI Capabilities

MasonXPay has one planned AI surface: the payment operations agent. It will investigate telemetry incidents, explain impact, and draft routing-policy proposals for deterministic validation and human approval.

The agent is advisory. It may not execute payment decisions, directly mutate payment configuration, bypass tenant/RBAC checks, or receive sensitive payment data.

An earlier docs-only RAG support assistant (Python `ai-service/` plus Qdrant) was removed; it is available in git history.

## Authority Boundary

This section is the canonical statement of the AI safety and authority model (Phase AI0). Its executable form lives in `gateway-service` under `com.masonx.paygateway.ai.policy` (`AiAction`, `AiAuthority`, `AiDeploymentMode`, `AiSensitiveDataCategory`, `AiAuthorityPolicy`), and later AI phases must build on those types rather than restate the rules. If this text and the code disagree, fix both in the same change.

| Stage | Decides | AI role |
|---|---|---|
| Payment authorize / decline / route / capture / refund | Deterministic gateway services and routing engine | None |
| Incident detection | Deterministic detector over telemetry | May explain and enrich the candidate |
| Investigation and recommendation | AI workflow over redacted evidence | Advisory draft |
| Proposal validation | Deterministic validator | None |
| Approval | Human with RBAC | None |
| Applying and rolling back config | Deterministic workers and versioned routing config | None |

AI may:

- analyze telemetry
- explain incidents
- recommend routing-policy changes
- draft safe configuration updates

AI may not:

- authorize or decline payments
- route payments directly
- directly mutate routing rules
- bypass tenant scope, RBAC, validators, or approval
- receive secrets, raw payment payloads, card data, provider credentials, webhook signatures, private keys, tokens, or unredacted PII

Deterministic validators and human approval remain between AI output and production routing changes. Runtime routing executes explicit, versioned configuration only.

## Evidence Policy

Model-bound evidence must be narrow and purpose-built. Prefer provider aliases, country, currency, card brand, payment method type, coarse region, aggregated success rate, latency, retry/failover counts, error-code metrics, incident IDs, and redacted trace references.

Do not send raw database rows by default. Do not let models call arbitrary SQL, arbitrary HTTP, filesystem-like tools, or broad write-capable tools.

For the operations agent, model-bound evidence must be redacted before leaving the gateway for a model provider. The Java gateway remains responsible for tenant scope, RBAC, approval state, route-policy persistence, and all payment-domain invariants.

## Deployment Modes

The architecture should support:

- `external-redacted`: hosted models with redacted and aggregated evidence
- `external-restricted`: hosted models with stricter enterprise controls and explicitly approved limited context
- `internal-only`: self-hosted or internal model gateway with policy-filtered context
- `disabled`: no model calls; deterministic detection, validation, dashboard review, and rollback still work

## Audit And Evaluation

Log model provider, model name, prompt/template version, redacted evidence references, model output, validator result, approver, and final applied config version. Run evaluations for incident classification, recommendation quality, policy validation, and explanation clarity before changing default models or prompts.

## Service Boundary

The operations agent lives in `gateway-service`. Model providers are called from the gateway behind a stable `AiModelProvider` interface; there is no separate AI service. The gateway is the policy gate for user identity, merchant scope, RBAC, model deployment mode, and any payment-domain mutation.

```text
dashboard
  -> gateway-service
       -> model providers (redacted evidence only)
```

The dashboard must not call model providers directly. AI-specific state such as prompt versions, redacted model-call audit logs, and eval runs is gateway-owned and tenant-scoped like any other table.

## References

- [Security boundaries](security-boundaries.md)
- [Routing and orchestration](routing-orchestration.md)
- [Payment operations agent plan](../planning/payment-operations-agent-plan.md)
