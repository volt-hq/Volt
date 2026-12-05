-- Key pruning and privacy scoping look keys up by referencing endpoint.
CREATE INDEX endpoints_attestation_key
    ON endpoints (attestation_key_id) WHERE attestation_key_id IS NOT NULL;
