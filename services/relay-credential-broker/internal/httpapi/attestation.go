package httpapi

import (
	"crypto/sha256"
	"encoding/base64"
	"net/http"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appattest"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/broker"
)

type challengeRequest struct {
	approveClaimRequest
	Purpose string `json:"purpose"`
}

type registrationRequest struct {
	approveClaimRequest
	Attestation string `json:"attestation"`
}

// verifyAttestationInput verifies App Check and installation evidence, then
// builds the canonical request the App Attest assertion signs. A presented
// subscription transaction is checked offline here; operations that act on
// it read Apple's current status themselves.
// attestationRejectionAttributes adds the bounded rejection reason and, for a
// launch validation category mismatch, the category the device reported.
func attestationRejectionAttributes(err error, attributes ...any) []any {
	attributes = append(attributes, "reason", broker.AttestationRejectionReason(err))
	if category, ok := appattest.RejectionCategory(err); ok {
		attributes = append(attributes, "observedCategory", category)
	}
	return attributes
}

func (s *Server) verifyAttestationInput(writer http.ResponseWriter, request *http.Request, body approveClaimRequest) (appattest.Request, broker.AppCheckProof, appstore.Device, bool) {
	fail := func() (appattest.Request, broker.AppCheckProof, appstore.Device, bool) {
		return appattest.Request{}, broker.AppCheckProof{}, appstore.Device{}, false
	}
	check, err := s.appCheck.Verify(request)
	if err != nil || !check.ReplayProtected {
		s.logger.Warn("pairing attestation rejected", "stage", "input", "reason", "app_check")
		writeError(writer, http.StatusUnauthorized, "app_check_invalid")
		return fail()
	}
	refreshHash, err := broker.ParseSecretHash(body.AppRefreshTokenHash)
	if err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_app_refresh_token_hash")
		return fail()
	}
	device, err := s.appStore.VerifyDevice(request.Context(), appstore.Proof{SignedAppTransaction: body.SignedAppTransaction, DeviceVerificationID: body.AppStoreDeviceVerificationID})
	if err != nil {
		s.writeAppStoreError(writer, err)
		s.logger.Warn("pairing attestation rejected", "stage", "input", "reason", "app_store")
		return fail()
	}
	var subscriptionProofHash [32]byte
	if body.SignedSubscriptionTransaction != "" {
		subscriptionProofHash, err = s.appStore.SubscriptionProofHash(device, body.SignedSubscriptionTransaction)
		if err != nil {
			s.writeAppStoreError(writer, err)
			s.logger.Warn("pairing attestation rejected", "stage", "input", "reason", "app_store_subscription")
			return fail()
		}
	}
	token, _ := singleHeaderValue(request.Header, "X-Firebase-AppCheck")
	bound := appattest.Request{Issuer: s.credentialIssuer, Subject: request.PathValue("claimID"), HostNodeID: body.HostNodeID,
		AppNodeID: body.AppNodeID, RefreshHash: [32]byte(refreshHash), ProofHash: device.ProofHash,
		SubscriptionProofHash: subscriptionProofHash, DeviceID: body.AppStoreDeviceVerificationID, KeyID: body.KeyID,
		AppCheckHash: sha256.Sum256([]byte(token)), BundleVersion: body.BundleVersion}
	if bound.Validate() != nil {
		writeError(writer, http.StatusBadRequest, "invalid_attestation_request")
		return fail()
	}
	return bound, broker.AppCheckProof{AppID: check.AppID, JTIHash: check.JTIHash, ExpiresAt: check.ExpiresAt, ReplayProtected: check.ReplayProtected}, device, true
}

func (s *Server) handleAttestationChallenge(writer http.ResponseWriter, request *http.Request) {
	if !enforceRequestBudget(writer, s.approvalBudget) {
		return
	}
	var body challengeRequest
	if decodeJSON(writer, request, &body) != nil || (body.Purpose != "register" && body.Purpose != "approve") || body.Challenge != "" || body.Assertion != "" {
		writeError(writer, http.StatusBadRequest, "invalid_request")
		return
	}
	bound, check, _, ok := s.verifyAttestationInput(writer, request, body.approveClaimRequest)
	if !ok {
		return
	}
	challenge, err := s.broker.CreateAttestationChallenge(request.Context(), bound, body.Purpose, check)
	if err != nil {
		s.writeBrokerError(writer, err, "invalid_attestation_request")
		return
	}
	writeJSON(writer, http.StatusOK, challenge)
}

func (s *Server) handleAttestationRegister(writer http.ResponseWriter, request *http.Request) {
	if !enforceRequestBudget(writer, s.approvalBudget) {
		return
	}
	var body registrationRequest
	if decodeJSON(writer, request, &body) != nil || body.Assertion != "" {
		writeError(writer, http.StatusBadRequest, "invalid_request")
		return
	}
	object, err := decodeAttestationObject(body.Attestation, 24*1024)
	if err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_attestation_request")
		return
	}
	bound, check, device, ok := s.verifyAttestationInput(writer, request, body.approveClaimRequest)
	if !ok {
		return
	}
	if err = s.broker.RegisterAttestationKey(request.Context(), bound, body.Challenge, object, check, device); err != nil {
		_, code, _ := brokerErrorResponse(err, "invalid_attestation_request")
		s.logger.Warn("pairing attestation rejected", attestationRejectionAttributes(err, "stage", "register", "code", code)...)
		s.writeBrokerError(writer, err, "invalid_attestation_request")
		return
	}
	writeJSON(writer, http.StatusOK, map[string]string{"status": "registered"})
}

func decodeAttestationObject(value string, limit int) ([]byte, error) {
	if len(value) == 0 || len(value) > base64.StdEncoding.EncodedLen(limit) {
		return nil, appattest.ErrInvalid
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(decoded) == 0 || len(decoded) > limit || base64.StdEncoding.EncodeToString(decoded) != value {
		return nil, appattest.ErrInvalid
	}
	return decoded, nil
}

func (s *Server) handleAttestationStatus(writer http.ResponseWriter, request *http.Request) {
	if !enforceRequestBudget(writer, s.approvalBudget) {
		return
	}
	var body approveClaimRequest
	if decodeJSON(writer, request, &body) != nil || body.Challenge != "" || body.Assertion != "" {
		writeError(writer, http.StatusBadRequest, "invalid_request")
		return
	}
	bound, check, device, ok := s.verifyAttestationInput(writer, request, body)
	if !ok {
		return
	}
	registered, err := s.broker.AttestationKeyRegistered(request.Context(), bound, check, device)
	if err != nil {
		s.writeBrokerError(writer, err, "invalid_attestation_request")
		return
	}
	writeJSON(writer, http.StatusOK, map[string]bool{"keyRegistered": registered})
}
