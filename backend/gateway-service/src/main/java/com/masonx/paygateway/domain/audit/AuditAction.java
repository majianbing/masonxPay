package com.masonx.paygateway.domain.audit;

public enum AuditAction {
    CONNECTOR_CREATED,
    CONNECTOR_UPDATED,
    CONNECTOR_DELETED,
    REFUND_ISSUED,
    REFUND_FAILED,
    MEMBER_INVITED,
    MEMBER_ROLE_CHANGED,
    MEMBER_REVOKED,
    API_KEY_CREATED,
    API_KEY_REVOKED,
    // Retired with the docs assistant; kept so existing audit rows still deserialize.
    ASSISTANT_QUESTION_ASKED
}
