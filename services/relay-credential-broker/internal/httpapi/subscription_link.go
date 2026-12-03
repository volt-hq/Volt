package httpapi

import (
	"crypto/sha256"
	"errors"
	"net/http"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appattest"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/broker"
)

// linkSubscriptionRequest names the paired endpoint authenticated by the
// bearer refresh secret, and carries the proofs its App Attest assertion signs.
type linkSubscriptionRequest struct {
	EndpointID                    string `json:"endpointId"`
	HostNodeID                    string `json:"hostNodeId"`
	AppNodeID                     string `json:"appNodeId"`
	KeyID                         string `json:"keyId"`
	BundleVersion                 string `json:"bundleVersion"`
	SignedAppTransaction          string `json:"signedAppTransaction"`
	AppStoreDeviceVerificationID  string `json:"appStoreDeviceVerificationId"`
	SignedSubscriptionTransaction string `json:"signedSubscriptionTransaction"`
	Challenge                     string `json:"challenge,omitempty"`
	Assertion                     string `json:"assertion,omitempty"`
}

// verifyLinkInput authenticates the bearer shape, App Check, and installation
// evidence, and checks the subscription proof offline. The broker checks that
// the request names the endpoint the bearer owns.
func (s *Server) verifyLinkInput(writer http.ResponseWriter, request *http.Request, body linkSubscriptionRequest) (string, appattest.Request, broker.AppCheckProof, appstore.Device, bool) {
	fail := func() (string, appattest.Request, broker.AppCheckProof, appstore.Device, bool) {
		return "", appattest.Request{}, broker.AppCheckProof{}, appstore.Device{}, false
	}
	refreshToken, ok := bearerToken(request)
	if !ok {
		writeError(writer, http.StatusUnauthorized, "refresh_token_required")
		return fail()
	}
	check, err := s.appCheck.Verify(request)
	if err != nil || !check.ReplayProtected {
		s.logger.Warn("subscription link rejected", "stage", "input", "reason", "app_check")
		writeError(writer, http.StatusUnauthorized, "app_check_invalid")
		return fail()
	}
	if body.SignedSubscriptionTransaction == "" {
		writeError(writer, http.StatusBadRequest, "invalid_request")
		return fail()
	}
	device, err := s.appStore.VerifyDevice(request.Context(), appstore.Proof{SignedAppTransaction: body.SignedAppTransaction, DeviceVerificationID: body.AppStoreDeviceVerificationID})
	if err != nil {
		s.logger.Warn("subscription link rejected", "stage", "input", "reason", "app_store")
		s.writeAppStoreError(writer, err)
		return fail()
	}
	subscriptionProofHash, err := s.appStore.SubscriptionProofHash(device, body.SignedSubscriptionTransaction)
	if err != nil {
		s.logger.Warn("subscription link rejected", "stage", "input", "reason", "app_store_subscription")
		s.writeAppStoreError(writer, err)
		return fail()
	}
	token, _ := singleHeaderValue(request.Header, "X-Firebase-AppCheck")
	bound := appattest.Request{Issuer: s.credentialIssuer, Subject: body.EndpointID, HostNodeID: body.HostNodeID,
		AppNodeID: body.AppNodeID, RefreshHash: sha256.Sum256([]byte(refreshToken)), ProofHash: device.ProofHash,
		SubscriptionProofHash: subscriptionProofHash, DeviceID: body.AppStoreDeviceVerificationID, KeyID: body.KeyID,
		AppCheckHash: sha256.Sum256([]byte(token)), BundleVersion: body.BundleVersion}
	if bound.Validate() != nil {
		writeError(writer, http.StatusBadRequest, "invalid_attestation_request")
		return fail()
	}
	return refreshToken, bound, broker.AppCheckProof{AppID: check.AppID, JTIHash: check.JTIHash, ExpiresAt: check.ExpiresAt, ReplayProtected: check.ReplayProtected}, device, true
}

func (s *Server) handleLinkChallenge(writer http.ResponseWriter, request *http.Request) {
	if !enforceRequestBudget(writer, s.approvalBudget) {
		return
	}
	var body linkSubscriptionRequest
	if decodeJSON(writer, request, &body) != nil || body.Challenge != "" || body.Assertion != "" {
		writeError(writer, http.StatusBadRequest, "invalid_request")
		return
	}
	refreshToken, bound, check, _, ok := s.verifyLinkInput(writer, request, body)
	if !ok {
		return
	}
	challenge, err := s.broker.CreateLinkChallenge(request.Context(), refreshToken, bound, check)
	if err != nil {
		s.writeLinkError(writer, "challenge", err)
		return
	}
	writeJSON(writer, http.StatusOK, challenge)
}

func (s *Server) handleLinkSubscription(writer http.ResponseWriter, request *http.Request) {
	if !enforceRequestBudget(writer, s.approvalBudget) {
		return
	}
	var body linkSubscriptionRequest
	if decodeJSON(writer, request, &body) != nil || body.Challenge == "" {
		writeError(writer, http.StatusBadRequest, "invalid_request")
		return
	}
	refreshToken, bound, check, device, ok := s.verifyLinkInput(writer, request, body)
	if !ok {
		return
	}
	assertion, err := decodeAttestationObject(body.Assertion, 1024)
	if err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_attestation_request")
		return
	}
	// The device's transaction can be stale; Apple's current status decides.
	subscription, err := s.appStore.VerifySubscription(request.Context(), device, body.SignedSubscriptionTransaction)
	if err != nil {
		s.writeAppStoreError(writer, err)
		return
	}
	link, err := s.broker.LinkSubscription(request.Context(), refreshToken, check, device, subscription,
		broker.ApprovalAttestation{Request: bound, Challenge: body.Challenge, Assertion: assertion})
	if err != nil {
		s.writeLinkError(writer, "link", err)
		return
	}
	writeJSON(writer, http.StatusOK, link)
}

// writeLinkError reports bearer failures like other refresh-authenticated
// routes and attestation or subscription failures like pairing approval.
func (s *Server) writeLinkError(writer http.ResponseWriter, stage string, err error) {
	switch {
	case errors.Is(err, broker.ErrRefreshExpired):
		writeError(writer, http.StatusGone, "refresh_token_expired")
		return
	case errors.Is(err, broker.ErrRefreshInvalid), errors.Is(err, broker.ErrGrantRevoked):
		writeError(writer, http.StatusUnauthorized, "refresh_token_invalid")
		return
	case errors.Is(err, broker.ErrEndpointForbidden):
		writeError(writer, http.StatusForbidden, "endpoint_forbidden")
		return
	}
	_, code, _ := brokerErrorResponse(err, "invalid_attestation_request")
	s.logger.Warn("subscription link rejected", "stage", stage, "reason", broker.AttestationRejectionReason(err), "code", code)
	s.writeBrokerError(writer, err, "invalid_attestation_request")
}
