package com.masonx.paygateway.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.masonx.paygateway.domain.audit.AuditAction;
import com.masonx.paygateway.domain.outbox.OutboxEvent;
import com.masonx.paygateway.domain.outbox.OutboxEventRepository;
import com.masonx.paygateway.domain.payment.*;
import com.masonx.paygateway.domain.retry.ScheduledRetryOperation;
import com.masonx.paygateway.metrics.PaymentMetrics;
import com.masonx.paygateway.provider.PaymentProviderDispatcher;
import com.masonx.paygateway.provider.RefundRequest;
import com.masonx.paygateway.provider.RefundResult;
import com.masonx.paygateway.provider.credentials.ProviderCredentials;
import com.masonx.paygateway.service.retry.ScheduledRetryRequest;
import com.masonx.paygateway.service.retry.ScheduledRetryService;
import com.masonx.paygateway.web.dto.CreateRefundRequest;
import com.masonx.paygateway.web.dto.RefundResponse;

import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

@Service
public class RefundService {

    private static final Logger log = LoggerFactory.getLogger(RefundService.class);

    /**
     * How long a refund without a provider reference can still receive one. It covers the gap
     * between the provider call and its result being stored, and the default retry schedule.
     * Past it, an unmatched report is acknowledged so the provider does not redeliver for days.
     */
    private static final Duration PROVIDER_REFERENCE_WAIT = Duration.ofHours(1);

    private final PaymentIntentRepository paymentIntentRepository;
    private final RefundRepository refundRepository;
    private final PaymentProviderDispatcher dispatcher;
    private final ProviderAccountService providerAccountService;
    private final OutboxEventRepository outboxEventRepository;
    private final ObjectMapper objectMapper;
    private final TransactionTemplate txTemplate;
    private final PaymentMetrics metrics;
    private final ScheduledRetryService scheduledRetryService;
    private final MerchantAuditLogService auditLogService;
    private final GatewayIdService gatewayIdService;

    @Value("${app.scheduled-retry.refund-delay-seconds:900}")
    private long refundRetryDelaySeconds;

    @Value("${app.scheduled-retry.refund-max-attempts:3}")
    private int refundRetryMaxAttempts;

    @Value("${app.scheduled-retry.refund-auto-retry-enabled:false}")
    private boolean refundAutoRetryEnabled;

    RefundService(PaymentIntentRepository paymentIntentRepository,
                  RefundRepository refundRepository,
                  PaymentProviderDispatcher dispatcher,
                  ProviderAccountService providerAccountService,
                  OutboxEventRepository outboxEventRepository,
                  ObjectMapper objectMapper,
                  PlatformTransactionManager txManager,
                  PaymentMetrics metrics,
                  ScheduledRetryService scheduledRetryService,
                  MerchantAuditLogService auditLogService) {
        this(paymentIntentRepository, refundRepository, dispatcher, providerAccountService, outboxEventRepository,
                objectMapper, txManager, metrics, scheduledRetryService, auditLogService, defaultGatewayIdService());
    }

    @org.springframework.beans.factory.annotation.Autowired
    public RefundService(PaymentIntentRepository paymentIntentRepository,
                         RefundRepository refundRepository,
                         PaymentProviderDispatcher dispatcher,
                         ProviderAccountService providerAccountService,
                         OutboxEventRepository outboxEventRepository,
                         ObjectMapper objectMapper,
                         PlatformTransactionManager txManager,
                         PaymentMetrics metrics,
                         ScheduledRetryService scheduledRetryService,
                         MerchantAuditLogService auditLogService,
                         GatewayIdService gatewayIdService) {
        this.paymentIntentRepository = paymentIntentRepository;
        this.refundRepository = refundRepository;
        this.dispatcher = dispatcher;
        this.providerAccountService = providerAccountService;
        this.outboxEventRepository = outboxEventRepository;
        this.objectMapper = objectMapper;
        this.txTemplate = new TransactionTemplate(txManager);
        this.metrics = metrics;
        this.scheduledRetryService = scheduledRetryService;
        this.auditLogService = auditLogService;
        this.gatewayIdService = gatewayIdService;
    }

    private static GatewayIdService defaultGatewayIdService() {
        return new GatewayIdService(new com.masonx.common.id.SnowflakeIdGenerator(0));
    }

    /**
     * No class-level @Transactional — the remote refund call must not hold a DB connection.
     * TX 1: validate + create PENDING refund row
     * Remote call (outside TX)
     * TX 2: update refund with outcome
     */
    public RefundResponse createRefund(UUID merchantId, UUID paymentIntentId, CreateRefundRequest req) {
        // TX 1: validate intent, create PENDING refund, resolve credentials
        record RefundSetup(Refund refund, PaymentIntent intent, ProviderCredentials creds) {}

        RefundSetup setup = txTemplate.execute(ts -> {
            PaymentIntent intent = paymentIntentRepository.findByIdAndMerchantIdForUpdate(paymentIntentId, merchantId)
                    .orElseThrow(() -> new IllegalArgumentException("PaymentIntent not found"));

            if (intent.getStatus() != PaymentIntentStatus.SUCCEEDED) {
                throw new IllegalStateException("Can only refund SUCCEEDED payment intents");
            }

            long refundAmount = req.amount() != null ? req.amount() : intent.getAmount();
            if (refundAmount <= 0) {
                throw new IllegalArgumentException("Refund amount must be positive");
            }

            long alreadyRefunded = refundRepository.sumActiveByPaymentIntentId(paymentIntentId);
            long availableRefundAmount = intent.getAmount() - alreadyRefunded;
            if (refundAmount > availableRefundAmount) {
                throw new IllegalArgumentException(
                        "Refund amount exceeds available refundable amount " +
                        "(original: " + intent.getAmount() +
                        ", already refunded: " + alreadyRefunded +
                        ", available: " + availableRefundAmount +
                        ", requested: " + refundAmount + ")");
            }

            Refund refund = new Refund();
            gatewayIdService.assignRefund(refund);
            refund.setPaymentIntentId(paymentIntentId);
            refund.setMerchantId(merchantId);
            refund.setMode(intent.getMode());
            refund.setAmount(refundAmount);
            refund.setCurrency(intent.getCurrency());
            refund.setStatus(RefundStatus.PENDING);
            if (req.reason() != null) {
                try {
                    refund.setReason(RefundReason.valueOf(req.reason().toUpperCase()));
                } catch (IllegalArgumentException ignored) {
                    refund.setReason(RefundReason.CUSTOMER_REQUEST);
                }
            }
            refund = refundRepository.save(refund);
            auditLogService.record(merchantId, AuditAction.REFUND_ISSUED,
                    "REFUND", refund.getId().toString(), paymentIntentId.toString(),
                    Map.of("payment_intent_id", paymentIntentId.toString(),
                            "amount", refund.getAmount(),
                            "currency", refund.getCurrency()));

            ProviderCredentials creds = intent.getConnectorAccountId() != null
                    ? providerAccountService.loadCredentials(intent.getConnectorAccountId())
                    : providerAccountService.resolveCredentials(
                            merchantId, intent.getResolvedProvider(), intent.getMode());

            return new RefundSetup(refund, intent, creds);
        });

        // Record metric before the remote call (intent is already validated at this point)
        metrics.recordRefundInitiated(setup.intent().getResolvedProvider() != null
                ? setup.intent().getResolvedProvider().name() : null);

        // Remote call — intentionally outside any transaction
        RefundResult result = dispatcher.refund(
                setup.intent().getResolvedProvider(),
                new RefundRequest(setup.refund().getId(), setup.intent().getProviderPaymentId(),
                        setup.refund().getAmount(), req.reason()),
                setup.creds());

        // TX 2: persist the outcome
        final RefundResult r = result;
        return txTemplate.execute(ts -> {
            Refund refund = refundRepository.findById(setup.refund().getId()).orElseThrow();
            refund.setStatus(r.success() ? RefundStatus.SUCCEEDED : RefundStatus.PENDING);
            refund.setProviderRefundId(r.providerRefundId());
            refund.setFailureReason(r.failureReason());
            refund = refundRepository.save(refund);
            RefundResponse response = RefundResponse.from(refund, setup.intent().getExternalId());
            if (r.success()) {
                writeOutboxEvent(refund.getMerchantId(), "refund.succeeded", refund.getId(), response);
            } else if (refundAutoRetryEnabled) {
                scheduleRefundRecovery(refund);
            }
            return response;
        });
    }

    /** A failure the provider reports for a refund it accepted earlier. */
    public record ProviderRefundFailure(PaymentProvider provider,
                                        String providerRefundId,
                                        String providerPaymentId,
                                        String failureReason) {}

    /**
     * Moves a PENDING or SUCCEEDED refund to FAILED when the provider reports that the money did
     * not reach the customer. A repeated or late delivery changes nothing, and the refunded amount
     * becomes refundable again only through a new refund request.
     *
     * The provider's test or live flag is not compared with the refund's mode. The provider refund
     * id and payment reference already identify one refund, and a connector may hold a key of the
     * other kind, in which case the comparison would only discard a true report.
     *
     * @return true when this call recorded the failure
     * @throws IllegalStateException when the report may belong to a refund whose provider reference
     *         is not stored yet, so the caller can ask the provider to deliver it again
     */
    public boolean recordProviderRefundFailure(ProviderRefundFailure failure) {
        if (isBlank(failure.providerRefundId()) || isBlank(failure.providerPaymentId())
                || failure.provider() == null) {
            return false;
        }

        return Boolean.TRUE.equals(txTemplate.execute(ts -> {
            Refund refund = null;
            PaymentIntent intent = null;
            for (Refund candidate : refundRepository.findByProviderRefundIdForUpdate(failure.providerRefundId())) {
                Optional<PaymentIntent> owner = matchingIntent(candidate, failure);
                if (owner.isEmpty()) {
                    continue;
                }
                if (refund != null) {
                    log.warn("Provider refund {} matches more than one refund; leaving all unchanged",
                            failure.providerRefundId());
                    return false;
                }
                refund = candidate;
                intent = owner.get();
            }
            if (refund == null) {
                if (awaitsProviderReference(failure)) {
                    log.warn("Provider refund {} reported failed before its reference was stored; asking for redelivery",
                            failure.providerRefundId());
                    throw new IllegalStateException(
                            "Refund failure report arrived before the refund's provider reference was stored");
                }
                log.info("No {} refund matches provider refund {}",
                        failure.provider(), failure.providerRefundId());
                return false;
            }
            if (refund.getStatus() == RefundStatus.FAILED) {
                return false;
            }

            RefundStatus previousStatus = refund.getStatus();
            refund.setStatus(RefundStatus.FAILED);
            refund.setFailureReason(isBlank(failure.failureReason()) ? "provider_reported_failure"
                    : failure.failureReason());
            // Flush so the event payload carries the time of this change, not of the earlier success.
            refund = refundRepository.saveAndFlush(refund);

            auditLogService.record(refund.getMerchantId(), AuditAction.REFUND_FAILED,
                    "REFUND", refund.getId().toString(), refund.getPaymentIntentId().toString(),
                    Map.of("payment_intent_id", refund.getPaymentIntentId().toString(),
                            "amount", refund.getAmount(),
                            "currency", refund.getCurrency(),
                            "previous_status", previousStatus.name(),
                            "source", "provider_webhook"));
            writeRequiredOutboxEvent(refund.getMerchantId(), "refund.failed", refund.getId(),
                    RefundResponse.from(refund, intent.getExternalId()));
            metrics.recordRefundFailedByProvider(failure.provider().name(), previousStatus.name());
            log.info("Refund {} moved {} -> FAILED on provider report", refund.getId(), previousStatus);
            return true;
        }));
    }

    private Optional<PaymentIntent> matchingIntent(Refund candidate, ProviderRefundFailure failure) {
        return paymentIntentRepository
                .findByIdAndMerchantId(candidate.getPaymentIntentId(), candidate.getMerchantId())
                .filter(intent -> intent.getResolvedProvider() == failure.provider())
                .filter(intent -> failure.providerPaymentId().equals(intent.getProviderPaymentId()));
    }

    /**
     * True when the payment is ours and the report could be about one of its refunds: either a
     * recent refund that was sent to the provider and has no provider reference yet, or one whose
     * reference was stored after the lookup above ran.
     */
    private boolean awaitsProviderReference(ProviderRefundFailure failure) {
        Instant oldestStillWaiting = Instant.now().minus(PROVIDER_REFERENCE_WAIT);
        return paymentIntentRepository.findByProviderPaymentId(failure.providerPaymentId())
                .filter(intent -> intent.getResolvedProvider() == failure.provider())
                .map(intent -> refundRepository.findByPaymentIntentId(intent.getId()).stream()
                        .filter(refund -> refund.getMerchantId().equals(intent.getMerchantId()))
                        .anyMatch(refund -> failure.providerRefundId().equals(refund.getProviderRefundId())
                                || (refund.getStatus() == RefundStatus.PENDING
                                && refund.getProviderRefundId() == null
                                && refund.getCreatedAt().isAfter(oldestStillWaiting))))
                .orElse(false);
    }

    /** FAILED is final, so a lost event could never be sent later. Roll the change back instead. */
    private void writeRequiredOutboxEvent(UUID merchantId, String eventType, UUID resourceId,
                                          RefundResponse payload) {
        try {
            String json = objectMapper.writeValueAsString(payload);
            outboxEventRepository.save(gatewayIdService.outboxEvent(merchantId, eventType, resourceId, json));
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Could not serialize " + eventType + " for refund " + resourceId, e);
        }
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    private void scheduleRefundRecovery(Refund refund) {
        scheduledRetryService.schedule(new ScheduledRetryRequest(
                refund.getMerchantId(),
                ScheduledRetryOperation.REFUND,
                refund.getPaymentIntentId(),
                refund.getId(),
                null,
                refundRetryMaxAttempts,
                Instant.now().plusSeconds(Math.max(1, refundRetryDelaySeconds)),
                "Refund failed; scheduled delayed recovery retry",
                "refund_failed",
                refund.getFailureReason(),
                null));
    }

    private void writeOutboxEvent(UUID merchantId, String eventType, UUID resourceId,
                                  RefundResponse payload) {
        try {
            String json = objectMapper.writeValueAsString(payload);
            outboxEventRepository.save(gatewayIdService.outboxEvent(merchantId, eventType, resourceId, json));
        } catch (JsonProcessingException e) {
            // Refund outcome is already persisted. Do not roll back the financial state because
            // a webhook/search side-effect payload could not be serialized.
            log.warn("Failed to serialize outbox payload for event {} on refund {}: {}",
                    eventType, resourceId, e.getMessage());
        }
    }
}
