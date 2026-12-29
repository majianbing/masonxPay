package com.masonx.paygateway.service;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.masonx.paygateway.domain.apikey.ApiKeyMode;
import com.masonx.paygateway.domain.audit.AuditAction;
import com.masonx.paygateway.domain.outbox.OutboxEvent;
import com.masonx.paygateway.domain.outbox.OutboxEventRepository;
import com.masonx.paygateway.domain.payment.PaymentIntent;
import com.masonx.paygateway.domain.payment.PaymentIntentRepository;
import com.masonx.paygateway.domain.payment.PaymentIntentStatus;
import com.masonx.paygateway.domain.payment.PaymentProvider;
import com.masonx.paygateway.domain.payment.Refund;
import com.masonx.paygateway.domain.payment.RefundRepository;
import com.masonx.paygateway.domain.payment.RefundStatus;
import com.masonx.paygateway.metrics.PaymentMetrics;
import com.masonx.paygateway.provider.PaymentProviderDispatcher;
import com.masonx.paygateway.service.RefundService.ProviderRefundFailure;
import com.masonx.paygateway.service.retry.ScheduledRetryService;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.SimpleTransactionStatus;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class RefundProviderFailureTest {

    private static final String PROVIDER_REFUND_ID = "re_late_failure";
    private static final String PROVIDER_PAYMENT_ID = "pi_provider";

    private final UUID merchantId = UUID.randomUUID();
    private final UUID intentId = UUID.randomUUID();
    private final List<OutboxEvent> outbox = new ArrayList<>();
    private final List<Refund> stored = new ArrayList<>();

    private PaymentIntentRepository paymentIntents;
    private RefundRepository refunds;
    private MerchantAuditLogService auditLog;
    private RefundService service;

    @BeforeEach
    void setUp() {
        paymentIntents = mock(PaymentIntentRepository.class);
        refunds = mock(RefundRepository.class);
        auditLog = mock(MerchantAuditLogService.class);
        OutboxEventRepository outboxRepository = mock(OutboxEventRepository.class);

        when(refunds.findByProviderRefundIdForUpdate(any())).thenAnswer(call -> stored.stream()
                .filter(refund -> call.getArgument(0).equals(refund.getProviderRefundId()))
                .toList());
        when(refunds.saveAndFlush(any(Refund.class))).thenAnswer(call -> call.getArgument(0));
        when(refunds.findByPaymentIntentId(any())).thenAnswer(call -> stored.stream()
                .filter(refund -> call.getArgument(0).equals(refund.getPaymentIntentId()))
                .toList());
        when(outboxRepository.save(any(OutboxEvent.class))).thenAnswer(call -> {
            outbox.add(call.getArgument(0));
            return call.getArgument(0);
        });

        service = new RefundService(
                paymentIntents,
                refunds,
                mock(PaymentProviderDispatcher.class),
                mock(ProviderAccountService.class),
                outboxRepository,
                new ObjectMapper().findAndRegisterModules(),
                new NoopTransactionManager(),
                new PaymentMetrics(new SimpleMeterRegistry()),
                mock(ScheduledRetryService.class),
                auditLog);
    }

    @Test
    void succeededRefund_providerReportsFailure_marksFailedAndWritesOneRefundFailedEvent() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        boolean recorded = service.recordProviderRefundFailure(failure());

        assertThat(recorded).isTrue();
        assertThat(refund.getStatus()).isEqualTo(RefundStatus.FAILED);
        assertThat(refund.getFailureReason()).isEqualTo("expired_or_canceled_card");
        assertThat(outbox).hasSize(1);
        OutboxEvent event = outbox.get(0);
        assertThat(event.getMerchantId()).isEqualTo(merchantId);
        assertThat(event.getEventType()).isEqualTo("refund.failed");
        assertThat(event.getResourceId()).isEqualTo(refund.getId());
        assertThat(event.getPayload())
                .contains("\"status\":\"FAILED\"")
                .contains("\"paymentIntentId\":\"" + intentId + "\"")
                .contains("\"paymentIntentExternalId\":\"pay_external\"");
        verify(auditLog).record(eq(merchantId), eq(AuditAction.REFUND_FAILED), eq("REFUND"),
                eq(refund.getId().toString()), eq(intentId.toString()), anyMap());
    }

    @Test
    void failureDeliveredAgain_changesNothingAndWritesNoSecondEvent() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        assertThat(service.recordProviderRefundFailure(failure())).isTrue();
        assertThat(service.recordProviderRefundFailure(failure())).isFalse();
        assertThat(service.recordProviderRefundFailure(failure())).isFalse();

        assertThat(refund.getStatus()).isEqualTo(RefundStatus.FAILED);
        assertThat(outbox).hasSize(1);
    }

    @Test
    void pendingRefund_providerReportsFailure_marksFailed() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.PENDING);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        assertThat(service.recordProviderRefundFailure(failure())).isTrue();

        assertThat(refund.getStatus()).isEqualTo(RefundStatus.FAILED);
        assertThat(outbox).extracting(OutboxEvent::getEventType).containsExactly("refund.failed");
    }

    @Test
    void liveRefund_providerReportsFailure_marksFailed() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.LIVE, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        assertThat(service.recordProviderRefundFailure(failure())).isTrue();

        assertThat(refund.getStatus()).isEqualTo(RefundStatus.FAILED);
    }

    @Test
    void failureArrivingBeforeProviderReferenceIsStored_isRejectedSoItCanBeDeliveredAgain() {
        Refund sentButNotYetRecorded = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.PENDING);
        sentButNotYetRecorded.setProviderRefundId(null);
        PaymentIntent intent = intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);
        when(paymentIntents.findByProviderPaymentId(PROVIDER_PAYMENT_ID)).thenReturn(Optional.of(intent));

        assertThatThrownBy(() -> service.recordProviderRefundFailure(failure()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("before the refund's provider reference was stored");

        assertThat(sentButNotYetRecorded.getStatus()).isEqualTo(RefundStatus.PENDING);
        assertThat(outbox).isEmpty();
    }

    @Test
    void failureWhoseReferenceWasStoredDuringTheLookup_isRejectedSoItCanBeDeliveredAgain() {
        Refund storedJustNow = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        PaymentIntent intent = intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);
        when(paymentIntents.findByProviderPaymentId(PROVIDER_PAYMENT_ID)).thenReturn(Optional.of(intent));
        when(refunds.findByProviderRefundIdForUpdate(PROVIDER_REFUND_ID)).thenReturn(List.of());

        assertThatThrownBy(() -> service.recordProviderRefundFailure(failure()))
                .isInstanceOf(IllegalStateException.class);

        assertUnchanged(storedJustNow);
    }

    @Test
    void failureWhileAnOldRefundNeverGotAReference_isAcknowledgedInsteadOfRedeliveredForDays() {
        Refund stuck = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.PENDING);
        stuck.setProviderRefundId(null);
        ReflectionTestUtils.setField(stuck, "createdAt", Instant.now().minus(Duration.ofHours(2)));
        PaymentIntent intent = intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);
        when(paymentIntents.findByProviderPaymentId(PROVIDER_PAYMENT_ID)).thenReturn(Optional.of(intent));

        assertThat(service.recordProviderRefundFailure(failure())).isFalse();

        assertThat(stuck.getStatus()).isEqualTo(RefundStatus.PENDING);
        assertThat(outbox).isEmpty();
    }

    @Test
    void failureForRefundMadeOutsideTheGateway_isAcknowledgedAndChangesNothing() {
        Refund ours = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        Refund pendingWithKnownReference = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.PENDING);
        pendingWithKnownReference.setProviderRefundId("re_pending_known");
        PaymentIntent intent = intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);
        when(paymentIntents.findByProviderPaymentId(PROVIDER_PAYMENT_ID)).thenReturn(Optional.of(intent));

        boolean recorded = service.recordProviderRefundFailure(new ProviderRefundFailure(
                PaymentProvider.STRIPE, "re_made_in_provider_dashboard", PROVIDER_PAYMENT_ID, "declined"));

        assertThat(recorded).isFalse();
        assertUnchanged(ours);
        assertThat(pendingWithKnownReference.getStatus()).isEqualTo(RefundStatus.PENDING);
    }

    @Test
    void eventThatCannotBeSerialized_failsInsteadOfCommittingWithoutIt() throws Exception {
        storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);
        ObjectMapper failing = mock(ObjectMapper.class);
        when(failing.writeValueAsString(any())).thenThrow(new JsonProcessingException("fixture") {});
        ReflectionTestUtils.setField(service, "objectMapper", failing);

        assertThatThrownBy(() -> service.recordProviderRefundFailure(failure()))
                .isInstanceOf(IllegalStateException.class);

        assertThat(outbox).isEmpty();
    }

    @Test
    void failureNamingAnotherProviderPayment_changesNothing() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, "pi_someone_else");

        assertThat(service.recordProviderRefundFailure(failure())).isFalse();

        assertUnchanged(refund);
    }

    @Test
    void failureFromProviderThatDidNotProcessThePayment_changesNothing() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.SQUARE, PROVIDER_PAYMENT_ID);

        assertThat(service.recordProviderRefundFailure(failure())).isFalse();

        assertUnchanged(refund);
    }

    @Test
    void failureForUnknownProviderRefund_changesNothing() {
        Refund refund = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        boolean recorded = service.recordProviderRefundFailure(new ProviderRefundFailure(
                PaymentProvider.STRIPE, "re_unknown", PROVIDER_PAYMENT_ID, "declined"));

        assertThat(recorded).isFalse();
        assertUnchanged(refund);
    }

    @Test
    void sameProviderRefundIdUnderAnotherMerchant_onlyTheMatchingRefundFails() {
        UUID otherMerchantId = UUID.randomUUID();
        UUID otherIntentId = UUID.randomUUID();
        Refund other = storedRefund(otherMerchantId, otherIntentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(otherMerchantId, otherIntentId, PaymentProvider.STRIPE, "pi_other_merchant");
        Refund mine = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        assertThat(service.recordProviderRefundFailure(failure())).isTrue();

        assertThat(mine.getStatus()).isEqualTo(RefundStatus.FAILED);
        assertThat(other.getStatus()).isEqualTo(RefundStatus.SUCCEEDED);
        assertThat(outbox).extracting(OutboxEvent::getMerchantId).containsExactly(merchantId);
    }

    @Test
    void twoRefundsMatchTheSameProviderRefund_changesNeither() {
        Refund first = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        Refund second = storedRefund(merchantId, intentId, ApiKeyMode.TEST, RefundStatus.SUCCEEDED);
        intent(merchantId, intentId, PaymentProvider.STRIPE, PROVIDER_PAYMENT_ID);

        assertThat(service.recordProviderRefundFailure(failure())).isFalse();

        assertUnchanged(first);
        assertUnchanged(second);
    }

    @Test
    void failureWithoutPaymentReference_isIgnoredBeforeAnyLookup() {
        boolean recorded = service.recordProviderRefundFailure(new ProviderRefundFailure(
                PaymentProvider.STRIPE, PROVIDER_REFUND_ID, null, "declined"));

        assertThat(recorded).isFalse();
        verifyNoInteractions(refunds, paymentIntents);
    }

    private void assertUnchanged(Refund refund) {
        assertThat(refund.getStatus()).isEqualTo(RefundStatus.SUCCEEDED);
        assertThat(refund.getFailureReason()).isNull();
        assertThat(outbox).isEmpty();
        verifyNoInteractions(auditLog);
    }

    private ProviderRefundFailure failure() {
        return new ProviderRefundFailure(PaymentProvider.STRIPE, PROVIDER_REFUND_ID, PROVIDER_PAYMENT_ID,
                "expired_or_canceled_card");
    }

    private Refund storedRefund(UUID merchant, UUID intent, ApiKeyMode mode, RefundStatus status) {
        Refund refund = new Refund();
        ReflectionTestUtils.setField(refund, "id", UUID.randomUUID());
        refund.setMerchantId(merchant);
        refund.setPaymentIntentId(intent);
        refund.setMode(mode);
        refund.setAmount(2_000L);
        refund.setCurrency("USD");
        refund.setStatus(status);
        refund.setProviderRefundId(PROVIDER_REFUND_ID);
        stored.add(refund);
        return refund;
    }

    private PaymentIntent intent(UUID merchant, UUID id, PaymentProvider provider, String providerPaymentId) {
        PaymentIntent intent = new PaymentIntent();
        intent.assignId(id);
        intent.setExternalId("pay_external");
        intent.setMerchantId(merchant);
        intent.setMode(ApiKeyMode.TEST);
        intent.setAmount(10_000L);
        intent.setCurrency("USD");
        intent.setStatus(PaymentIntentStatus.SUCCEEDED);
        intent.setResolvedProvider(provider);
        intent.setProviderPaymentId(providerPaymentId);
        when(paymentIntents.findByIdAndMerchantId(id, merchant)).thenReturn(Optional.of(intent));
        return intent;
    }

    private static final class NoopTransactionManager implements PlatformTransactionManager {
        @Override
        public TransactionStatus getTransaction(TransactionDefinition definition) {
            return new SimpleTransactionStatus();
        }

        @Override
        public void commit(TransactionStatus status) {
        }

        @Override
        public void rollback(TransactionStatus status) {
        }
    }
}
