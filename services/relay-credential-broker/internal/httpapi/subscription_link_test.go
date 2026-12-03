package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appattest"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/broker"
)

type linkingPhone struct {
	refresh    string
	endpointID string
	hostNodeID string
	appNodeID  string
	keyID      string
	tokens     int
}

// The live failure: the computer's grant is tied to identity X, whose
// subscription lapsed; Volt Pro was renewed under identity Y on the same
// phone. Linking Y from the paired phone restores the computer's relay access
// without resetting credentials.
func TestLinkSubscriptionRestoresGrantBoundToLapsedIdentity(t *testing.T) {
	s := newTestService(t)
	phone, hostRefresh := s.pairLinkingPhone(t, "subscription-x", 11)
	s.now = s.now.Add(time.Minute)
	if err := s.handler.broker.ApplyEntitlementReconciliation(context.Background(), appstore.Entitlement{
		AppTransactionID: "subscription-x", Environment: "Sandbox", Status: appstore.StatusExpired,
		SourceSignedAt: s.now, VerifiedAt: s.now,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.handler.broker.RefreshAccessToken(context.Background(), hostRefresh); !errors.Is(err, broker.ErrSubscriptionRequired) {
		t.Fatalf("lapsed host refresh = %v, want %v", err, broker.ErrSubscriptionRequired)
	}

	body, headers := s.linkRequest(t, phone, "subscription-y::renewal")
	response := s.request(t, http.MethodPost, "/v1/grant/subscription", body, headers)
	if response.Code != http.StatusOK {
		t.Fatalf("link status = %d, body = %s", response.Code, response.Body.String())
	}
	var link broker.SubscriptionLink
	decodeResponse(t, response, &link)
	if link.SubscriptionState != "active" || !link.EntitledUntil.After(s.now) {
		t.Fatalf("unexpected link: %+v", link)
	}
	if payer := s.grantPayer(t, phone.endpointID); payer != "subscription-y" {
		t.Fatalf("payer = %q, want subscription-y", payer)
	}

	s.now = s.now.Add(time.Minute)
	refresh := s.request(t, http.MethodPost, "/v1/tokens/refresh", "", map[string]string{"Authorization": "Bearer " + hostRefresh})
	if refresh.Code != http.StatusOK || !strings.Contains(refresh.Body.String(), `"accessToken"`) {
		t.Fatalf("host refresh after link = %d, body = %s", refresh.Code, refresh.Body.String())
	}

	// A consumed challenge and assertion cannot link again.
	if replay := s.request(t, http.MethodPost, "/v1/grant/subscription", body, headers); replay.Code != http.StatusUnauthorized {
		t.Fatalf("replayed link = %d, body = %s", replay.Code, replay.Body.String())
	}
}

func TestNewerLinkReplacesActivePayerAndRevokesOtherHolder(t *testing.T) {
	s := newTestService(t)
	phone, hostRefresh := s.pairLinkingPhone(t, "subscription-first", 21)

	// A second computer is paid for by subscription-other.
	otherClaimSecret := testSecret("vpc_", 31)
	otherHostRefresh := testSecret("vrr_", 32)
	otherClaim := s.createBootstrapClaim(t, strings.Repeat("d", 64), otherClaimSecret, otherHostRefresh)
	s.approveClaimWithSubscription(t, otherClaim.ClaimID, strings.Repeat("e", 64), testSecret("vrr_", 33), "subscription-other")
	s.exchangeClaim(t, otherClaim.ClaimID, otherClaimSecret)

	s.now = s.now.Add(time.Minute)
	if response := s.link(t, phone, "subscription-second::newer"); response.Code != http.StatusOK {
		t.Fatalf("replacing an active payer = %d, body = %s", response.Code, response.Body.String())
	}
	if payer := s.grantPayer(t, phone.endpointID); payer != "subscription-second" {
		t.Fatalf("payer = %q, want subscription-second", payer)
	}

	s.now = s.now.Add(time.Minute)
	if response := s.link(t, phone, "subscription-other::moved"); response.Code != http.StatusOK {
		t.Fatalf("moving a held subscription = %d, body = %s", response.Code, response.Body.String())
	}
	if _, err := s.handler.broker.RefreshAccessToken(context.Background(), otherHostRefresh); !errors.Is(err, broker.ErrRefreshInvalid) {
		t.Fatalf("previous holder refresh = %v, want %v", err, broker.ErrRefreshInvalid)
	}
	s.now = s.now.Add(time.Minute)
	if _, err := s.handler.broker.RefreshAccessToken(context.Background(), hostRefresh); err != nil {
		t.Fatalf("linked host refresh: %v", err)
	}
}

func TestLinkSubscriptionRejections(t *testing.T) {
	s := newTestService(t)
	phone, hostRefresh := s.pairLinkingPhone(t, "subscription-first", 41)

	if response := s.link(t, phone, "inactive-identity::lapsed"); response.Code != http.StatusPaymentRequired ||
		!strings.Contains(response.Body.String(), "subscription_inactive") {
		t.Fatalf("inactive identity = %d, body = %s", response.Code, response.Body.String())
	}
	if payer := s.grantPayer(t, phone.endpointID); payer != "subscription-first" {
		t.Fatalf("inactive link changed payer to %q", payer)
	}

	// The computer's own credential is not a paired phone.
	host := *phone
	host.refresh = hostRefresh
	body, headers := s.linkBody(t, &host, "subscription-y::host")
	if response := s.request(t, http.MethodPost, "/v1/grant/subscription/challenge", body, headers); response.Code != http.StatusForbidden {
		t.Fatalf("host bearer = %d, body = %s", response.Code, response.Body.String())
	}

	// A request naming another endpoint than the bearer's is rejected.
	other := *phone
	other.endpointID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	body, headers = s.linkBody(t, &other, "subscription-y::mismatch")
	if response := s.request(t, http.MethodPost, "/v1/grant/subscription/challenge", body, headers); response.Code != http.StatusUnauthorized ||
		!strings.Contains(response.Body.String(), "app_attest_invalid") {
		t.Fatalf("mismatched endpoint = %d, body = %s", response.Code, response.Body.String())
	}

	// A phone the computer revoked can no longer link.
	revoke := s.request(t, http.MethodPost, "/v1/grant/endpoints/revoke", encodeBody(t, map[string]string{"endpointId": phone.endpointID}),
		map[string]string{"Authorization": "Bearer " + hostRefresh})
	if revoke.Code != http.StatusNoContent {
		t.Fatalf("revoke = %d, body = %s", revoke.Code, revoke.Body.String())
	}
	body, headers = s.linkBody(t, phone, "subscription-y::revoked")
	if response := s.request(t, http.MethodPost, "/v1/grant/subscription/challenge", body, headers); response.Code != http.StatusUnauthorized ||
		!strings.Contains(response.Body.String(), "refresh_token_invalid") {
		t.Fatalf("revoked endpoint = %d, body = %s", response.Code, response.Body.String())
	}
}

// pairLinkingPhone bootstraps a computer paid for by subscriptionID and
// returns its paired phone, with the App Attest key that approved it, and
// the computer's host refresh secret.
func (s *testService) pairLinkingPhone(t *testing.T, subscriptionID string, fill byte) (*linkingPhone, string) {
	t.Helper()
	claimSecret := testSecret("vpc_", fill)
	hostRefresh := testSecret("vrr_", fill+1)
	appRefresh := testSecret("vrr_", fill+2)
	claim := s.createBootstrapClaim(t, strings.Repeat("a", 64), claimSecret, hostRefresh)
	path := "/v1/pairing-claims/" + claim.ClaimID + "/approve"
	body, headers := s.attestedBody(t, path, encodeBody(t, map[string]string{
		"appNodeId":                    strings.Repeat("b", 64),
		"appRefreshTokenHash":          secretHash(appRefresh),
		"signedAppTransaction":         testSignedAppTransaction(subscriptionID, claim.ClaimID),
		"appStoreDeviceVerificationId": testDeviceVerificationID,
	}), nil)
	response := s.request(t, http.MethodPost, path, body, headers)
	if response.Code != http.StatusOK {
		t.Fatalf("approval status = %d, body = %s", response.Code, response.Body.String())
	}
	var approval broker.Approval
	decodeResponse(t, response, &approval)
	var fields map[string]string
	if err := json.Unmarshal([]byte(body), &fields); err != nil {
		t.Fatal(err)
	}
	s.exchangeClaim(t, claim.ClaimID, claimSecret)
	return &linkingPhone{refresh: appRefresh, endpointID: approval.EndpointID, hostNodeID: approval.HostNodeID,
		appNodeID: approval.AppNodeID, keyID: fields["keyId"]}, hostRefresh
}

func (s *testService) link(t *testing.T, phone *linkingPhone, subscription string) *httptest.ResponseRecorder {
	t.Helper()
	body, headers := s.linkRequest(t, phone, subscription)
	return s.request(t, http.MethodPost, "/v1/grant/subscription", body, headers)
}

// linkBody builds the challenge request body for phone with a fresh App Check token.
func (s *testService) linkBody(t *testing.T, phone *linkingPhone, subscription string) (string, map[string]string) {
	t.Helper()
	phone.tokens++
	token := developmentAppCheckToken + phone.endpointID + "-" + strings.Repeat("x", phone.tokens)
	return encodeBody(t, map[string]string{
		"endpointId":                    phone.endpointID,
		"hostNodeId":                    phone.hostNodeID,
		"appNodeId":                     phone.appNodeID,
		"keyId":                         phone.keyID,
		"bundleVersion":                 "4",
		"signedAppTransaction":          "installation::" + phone.endpointID,
		"appStoreDeviceVerificationId":  testDeviceVerificationID,
		"signedSubscriptionTransaction": subscription,
	}), map[string]string{"X-Firebase-AppCheck": token, "Authorization": "Bearer " + phone.refresh}
}

// linkRequest obtains a link challenge and signs it with the next counter.
func (s *testService) linkRequest(t *testing.T, phone *linkingPhone, subscription string) (string, map[string]string) {
	t.Helper()
	body, headers := s.linkBody(t, phone, subscription)
	response := s.request(t, http.MethodPost, "/v1/grant/subscription/challenge", body, headers)
	if response.Code != http.StatusOK {
		t.Fatalf("link challenge = %d, body = %s", response.Code, response.Body.String())
	}
	var challenge broker.AttestationChallenge
	decodeResponse(t, response, &challenge)
	nonce, err := base64.RawURLEncoding.DecodeString(challenge.Challenge)
	if err != nil {
		t.Fatal(err)
	}
	device, err := s.handler.appStore.VerifyDevice(context.Background(), appstore.Proof{
		SignedAppTransaction: "installation::" + phone.endpointID, DeviceVerificationID: testDeviceVerificationID,
	})
	if err != nil {
		t.Fatal(err)
	}
	subscriptionHash, err := s.handler.appStore.SubscriptionProofHash(device, subscription)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := appattest.Request{Issuer: "https://credentials.volt.test", Subject: phone.endpointID,
		HostNodeID: phone.hostNodeID, AppNodeID: phone.appNodeID, RefreshHash: sha256.Sum256([]byte(phone.refresh)),
		ProofHash: device.ProofHash, SubscriptionProofHash: subscriptionHash, DeviceID: testDeviceVerificationID,
		KeyID: phone.keyID, AppCheckHash: sha256.Sum256([]byte(headers["X-Firebase-AppCheck"])), BundleVersion: "4",
	}.Hash("link", [32]byte(nonce))
	if err != nil {
		t.Fatal(err)
	}
	// The device's counter is shared by every use of its key.
	var counter int64
	if err := s.pool.QueryRow(context.Background(), `SELECT assertion_counter FROM pairing_attestation_keys WHERE key_id = $1`, phone.keyID).Scan(&counter); err != nil {
		t.Fatal(err)
	}
	assertion := make([]byte, 36)
	binary.BigEndian.PutUint32(assertion, uint32(counter+1))
	copy(assertion[4:], digest[:])
	var fields map[string]string
	if err := json.Unmarshal([]byte(body), &fields); err != nil {
		t.Fatal(err)
	}
	fields["challenge"] = challenge.Challenge
	fields["assertion"] = base64.StdEncoding.EncodeToString(assertion)
	return encodeBody(t, fields), headers
}

func (s *testService) grantPayer(t *testing.T, endpointID string) string {
	t.Helper()
	var payer string
	if err := s.pool.QueryRow(context.Background(), `
		SELECT binding.app_transaction_id FROM grant_entitlements AS binding
		JOIN endpoints ON endpoints.grant_id = binding.grant_id
		WHERE endpoints.id = $1
	`, endpointID).Scan(&payer); err != nil {
		t.Fatalf("read payer: %v", err)
	}
	return payer
}
