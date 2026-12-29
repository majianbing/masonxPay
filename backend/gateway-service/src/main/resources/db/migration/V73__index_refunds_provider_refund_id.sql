-- Provider refund webhooks identify a refund only by the provider's refund id.
CREATE INDEX idx_refunds_provider_refund_id ON refunds (provider_refund_id) WHERE provider_refund_id IS NOT NULL;
