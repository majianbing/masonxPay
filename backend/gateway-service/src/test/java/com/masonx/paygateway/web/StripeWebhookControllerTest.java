package com.masonx.paygateway.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.masonx.paygateway.domain.payment.PaymentIntentRepository;
import com.masonx.paygateway.domain.payment.PaymentProvider;
import com.masonx.paygateway.domain.webhook.ProcessedWebhookEventRepository;
import com.masonx.paygateway.service.DisputeService;
import com.masonx.paygateway.service.RefundService;
import com.masonx.paygateway.service.RefundService.ProviderRefundFailure;
import com.stripe.net.Webhook;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.util.ReflectionTestUtils;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class StripeWebhookControllerTest {

    private static final String SECRET = "whsec_test_fixture";

    private ProcessedWebhookEventRepository processedEvents;
    private RefundService refundService;
    private StripeWebhookController controller;

    @BeforeEach
    void setUp() {
        processedEvents = mock(ProcessedWebhookEventRepository.class);
        refundService = mock(RefundService.class);
        controller = new StripeWebhookController(
                mock(PaymentIntentRepository.class),
                processedEvents,
                mock(DisputeService.class),
                refundService,
                new ObjectMapper());
        ReflectionTestUtils.setField(controller, "webhookSecret", SECRET);
    }

    @Test
    void refundFailed_recordsProviderFailureWithProviderModeAndReferences() throws Exception {
        String payload = refundEvent("refund.failed", false, "failed", "\"expired_or_canceled_card\"");

        ResponseEntity<Void> response = controller.handleWebhook(payload, sign(payload, SECRET));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(recordedFailure()).isEqualTo(new ProviderRefundFailure(
                PaymentProvider.STRIPE, "re_fixture", "pi_fixture", "expired_or_canceled_card"));
        verifyNoInteractions(processedEvents);
    }

    @Test
    void liveRefundFailure_isPassedOnLikeATestOne() throws Exception {
        String payload = refundEvent("refund.failed", true, "failed", "\"declined\"");

        controller.handleWebhook(payload, sign(payload, SECRET));

        assertThat(recordedFailure().providerRefundId()).isEqualTo("re_fixture");
    }

    @Test
    void refundFailureThatMatchesNothing_isAcknowledged() throws Exception {
        String payload = refundEvent("refund.failed", false, "failed", "\"declined\"");
        when(refundService.recordProviderRefundFailure(any())).thenReturn(false);

        ResponseEntity<Void> response = controller.handleWebhook(payload, sign(payload, SECRET));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
    }

    @Test
    void refundFailureWithoutPaymentReference_isPassedOnWithNullReference() throws Exception {
        String payload = refundEvent("refund.failed", false, "failed", "\"declined\"")
                .replace("\"payment_intent\": \"pi_fixture\"", "\"payment_intent\": null");

        controller.handleWebhook(payload, sign(payload, SECRET));

        assertThat(recordedFailure().providerPaymentId()).isNull();
    }

    @Test
    void olderChargeRefundUpdatedName_isHandledTheSameWay() throws Exception {
        String payload = refundEvent("charge.refund.updated", false, "failed", "\"declined\"");

        controller.handleWebhook(payload, sign(payload, SECRET));

        assertThat(recordedFailure().providerRefundId()).isEqualTo("re_fixture");
    }

    @Test
    void canceledRefundWithoutReason_isRecordedWithItsStatusAsReason() throws Exception {
        String payload = refundEvent("refund.updated", false, "canceled", "null");

        controller.handleWebhook(payload, sign(payload, SECRET));

        assertThat(recordedFailure().failureReason()).isEqualTo("canceled");
    }

    @Test
    void refundUpdateThatIsNotAFailure_changesNothing() throws Exception {
        for (String status : new String[]{"succeeded", "pending", "requires_action"}) {
            String payload = refundEvent("refund.updated", false, status, "null");

            ResponseEntity<Void> response = controller.handleWebhook(payload, sign(payload, SECRET));

            assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        }
        verifyNoInteractions(refundService);
    }

    @Test
    void refundFailureSignedWithAnotherSecret_isRejected() throws Exception {
        String payload = refundEvent("refund.failed", false, "failed", "\"declined\"");

        ResponseEntity<Void> response = controller.handleWebhook(payload, sign(payload, "whsec_other"));

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
        verifyNoInteractions(refundService);
    }

    @Test
    void refundFailureThatCannotBeStored_propagatesSoStripeRedelivers() throws Exception {
        String payload = refundEvent("refund.failed", false, "failed", "\"declined\"");
        when(refundService.recordProviderRefundFailure(any()))
                .thenThrow(new IllegalStateException("database unavailable"));

        assertThatThrownBy(() -> controller.handleWebhook(payload, sign(payload, SECRET)))
                .isInstanceOf(IllegalStateException.class);
        verifyNoInteractions(processedEvents);
    }

    private ProviderRefundFailure recordedFailure() {
        ArgumentCaptor<ProviderRefundFailure> captor = ArgumentCaptor.forClass(ProviderRefundFailure.class);
        verify(refundService).recordProviderRefundFailure(captor.capture());
        return captor.getValue();
    }

    private static String refundEvent(String type, boolean livemode, String status, String failureReasonJson) {
        return """
                {
                  "id": "evt_fixture",
                  "object": "event",
                  "api_version": "2023-10-16",
                  "type": "%s",
                  "livemode": %s,
                  "data": {
                    "object": {
                      "id": "re_fixture",
                      "object": "refund",
                      "amount": 2000,
                      "currency": "usd",
                      "payment_intent": "pi_fixture",
                      "status": "%s",
                      "failure_reason": %s
                    }
                  }
                }
                """.formatted(type, livemode, status, failureReasonJson);
    }

    private static String sign(String payload, String secret) throws Exception {
        long timestamp = System.currentTimeMillis() / 1000;
        String signature = Webhook.Util.computeHmacSha256(secret, timestamp + "." + payload);
        return "t=" + timestamp + ",v1=" + signature;
    }
}
