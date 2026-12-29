package com.masonx.paygateway.domain.payment;

import com.masonx.paygateway.domain.apikey.ApiKeyMode;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.orm.jpa.DataJpaTest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.TestPropertySource;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

@DataJpaTest
@ActiveProfiles("test")
@TestPropertySource(properties = "spring.jpa.hibernate.ddl-auto=create-drop")
class RefundRepositoryTest {

    @Autowired
    private RefundRepository repository;

    @Test
    void refundSums_followALateFailure() {
        UUID intentId = UUID.randomUUID();
        Refund failsLater = repository.save(refund(intentId, "re_fails_later", 2_000L, RefundStatus.SUCCEEDED));
        repository.save(refund(intentId, "re_stays", 3_000L, RefundStatus.SUCCEEDED));
        repository.flush();
        assertThat(repository.sumSucceededByPaymentIntentId(intentId)).isEqualTo(5_000L);

        failsLater.setStatus(RefundStatus.FAILED);
        repository.saveAndFlush(failsLater);

        assertThat(repository.sumSucceededByPaymentIntentId(intentId)).isEqualTo(3_000L);
        assertThat(repository.sumActiveByPaymentIntentId(intentId)).isEqualTo(3_000L);
    }

    private Refund refund(UUID intentId, String providerRefundId, long amount, RefundStatus status) {
        Refund refund = new Refund();
        refund.setPaymentIntentId(intentId);
        refund.setMerchantId(UUID.randomUUID());
        refund.setMode(ApiKeyMode.TEST);
        refund.setAmount(amount);
        refund.setCurrency("USD");
        refund.setStatus(status);
        refund.setProviderRefundId(providerRefundId);
        return refund;
    }
}
