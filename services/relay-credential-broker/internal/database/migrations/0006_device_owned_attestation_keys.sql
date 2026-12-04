-- Subscription linking is separate from device pairing. An App Attest key
-- belongs to the device that registered it, not to the App Store identity that
-- happened to pay at registration, so a phone keeps its key across account
-- switches and can pair without a subscription.
ALTER TABLE pairing_attestation_keys DROP COLUMN app_transaction_id;

-- An app endpoint records the key that approved it. Privacy requests reach a
-- device's key through the grants it paired with.
ALTER TABLE endpoints
    ADD COLUMN attestation_key_id text
    REFERENCES pairing_attestation_keys(key_id) ON DELETE SET NULL;
-- Key pruning and privacy scoping look keys up by referencing endpoint.
CREATE INDEX endpoints_attestation_key
    ON endpoints (attestation_key_id) WHERE attestation_key_id IS NOT NULL;

-- A challenge is bound either to a pairing claim (register, approve) or to the
-- paired app endpoint that links a subscription to its grant (link).
ALTER TABLE pairing_attestation_challenges ALTER COLUMN claim_id DROP NOT NULL;
-- A link fences subscription transfers by when its challenge was issued.
ALTER TABLE pairing_attestation_challenges
    ADD COLUMN endpoint_id uuid REFERENCES endpoints(id) ON DELETE CASCADE,
    ADD COLUMN issued_at timestamptz;
ALTER TABLE pairing_attestation_challenges
    DROP CONSTRAINT pairing_attestation_challenges_purpose_check;
ALTER TABLE pairing_attestation_challenges
    ADD CONSTRAINT pairing_attestation_challenges_subject_check CHECK (
        (purpose IN ('register', 'approve') AND claim_id IS NOT NULL AND endpoint_id IS NULL)
        OR (purpose = 'link' AND endpoint_id IS NOT NULL AND claim_id IS NULL AND issued_at IS NOT NULL)
    );
CREATE INDEX pairing_attestation_challenges_endpoint
    ON pairing_attestation_challenges (endpoint_id) WHERE endpoint_id IS NOT NULL;

-- A binding is fenced by the claim creation (pairing) or challenge issuance
-- (link) that made it; a newer fence moves the subscription, an older loses.
ALTER TABLE grant_entitlements RENAME COLUMN bound_claim_created_at TO fence_at;
