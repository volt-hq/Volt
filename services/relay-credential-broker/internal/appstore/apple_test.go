package appstore

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const (
	testBundleID            = "com.hansjm10.volt"
	testAppAppleID          = int64(1234567890)
	testSubscriptionGroupID = "group-volt-pro"
	testAnnualProductID     = "com.hansjm10.volt.pro.annual"
)

type appleTestAuthority struct {
	rootCertificate *x509.Certificate
	rootDER         []byte
	intermediateDER []byte
	leafDER         []byte
	leafKey         *ecdsa.PrivateKey
	apiKey          *ecdsa.PrivateKey
}

func TestAppleVerifierAcceptsDeviceBoundActiveSubscription(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	// The App Store account that installed Volt need not be the one that pays.
	subscriberID := "app-transaction-subscriber"
	deviceID := "11111111-1111-4111-8111-111111111111"
	appTransaction := authority.signAppTransaction(t, now, "app-transaction-installer", deviceID)
	transaction := authority.sign(t, testTransactionPayload(subscriberID, now))
	statusServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/inApps/v1/subscriptions/"+subscriberID {
			t.Fatalf("unexpected App Store status path %q", request.URL.Path)
		}
		if !strings.HasPrefix(request.Header.Get("Authorization"), "Bearer ") {
			t.Fatal("missing App Store API authorization")
		}
		writer.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(writer).Encode(testStatusResponse(1, transaction, ""))
	}))
	defer statusServer.Close()
	verifier := authority.verifier(t, now, statusServer.URL)

	device, err := verifier.VerifyDevice(context.Background(), Proof{
		SignedAppTransaction: appTransaction,
		DeviceVerificationID: strings.ToUpper(deviceID),
	})
	if err != nil {
		t.Fatal(err)
	}
	if device.ID != deviceID || device.Environment != "Sandbox" || device.ProofHash == ([32]byte{}) {
		t.Fatalf("unexpected device: %+v", device)
	}
	onDevice := authority.sign(t, withDeviceVerification(testTransactionPayload(subscriberID, now), deviceID))
	entitlement, err := verifier.VerifySubscription(context.Background(), device, onDevice)
	if err != nil {
		t.Fatal(err)
	}
	offline, err := verifier.SubscriptionProofHash(device, onDevice)
	if err != nil || offline != entitlement.ProofHash {
		t.Fatalf("offline proof hash = %x, %v; want %x", offline, err, entitlement.ProofHash)
	}
	if entitlement.AppTransactionID != subscriberID ||
		entitlement.Status != StatusActive ||
		entitlement.ProofHash == ([32]byte{}) || entitlement.ProofHash == device.ProofHash ||
		!entitlement.EntitledUntil.Equal(now.Add(24*time.Hour)) {
		t.Fatalf("unexpected entitlement: %+v", entitlement)
	}
}

func TestAppleVerifierRejectsUnacceptableSubscriptionProofs(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	deviceID := "11111111-1111-4111-8111-111111111111"
	lookups := 0
	statusServer := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		lookups++
	}))
	defer statusServer.Close()
	verifier := authority.verifier(t, now, statusServer.URL)
	device := Device{ID: deviceID, Environment: "Sandbox", ProofHash: [32]byte{1}}
	for _, test := range []struct {
		name    string
		edit    func(map[string]any)
		device  Device
		wantErr error
	}{
		{name: "other product", edit: func(p map[string]any) { p["productId"] = "com.hansjm10.volt.other" }, wantErr: ErrProofInvalid},
		{name: "other subscription group", edit: func(p map[string]any) { p["subscriptionGroupIdentifier"] = "group-other" }, wantErr: ErrProofInvalid},
		{name: "family shared", edit: func(p map[string]any) { p["inAppOwnershipType"] = "FAMILY_SHARED" }, wantErr: ErrProofInvalid},
		{name: "other bundle", edit: func(p map[string]any) { p["bundleId"] = "com.example.other" }, wantErr: ErrAppIdentifierInvalid},
		{name: "environment differs from installation", edit: func(p map[string]any) { p["environment"] = "Production" }, wantErr: ErrEnvironmentInvalid},
		{name: "installation environment not allowed", device: Device{ID: deviceID, Environment: "Production"}, wantErr: ErrEnvironmentInvalid},
		{name: "signed for another device", device: Device{ID: "33333333-3333-4333-8333-333333333333", Environment: "Sandbox"}, wantErr: ErrDeviceInvalid},
		{name: "server copy without device verification", edit: func(p map[string]any) {
			delete(p, "deviceVerification")
			delete(p, "deviceVerificationNonce")
		}, wantErr: ErrDeviceInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			payload := withDeviceVerification(testTransactionPayload("app-transaction-subscriber", now), deviceID)
			if test.edit != nil {
				test.edit(payload)
			}
			target := device
			if test.device != (Device{}) {
				target = test.device
			}
			signed := authority.sign(t, payload)
			entitlement, err := verifier.VerifySubscription(context.Background(), target, signed)
			if !errors.Is(err, test.wantErr) || entitlement != (Entitlement{}) {
				t.Fatalf("entitlement=%+v error=%v, want %v", entitlement, err, test.wantErr)
			}
			if _, err := verifier.SubscriptionProofHash(target, signed); !errors.Is(err, test.wantErr) {
				t.Fatalf("offline error = %v, want %v", err, test.wantErr)
			}
		})
	}
	if lookups != 0 {
		t.Fatalf("rejected proofs reached the App Store status API %d times", lookups)
	}
}

func TestAppleVerifierGracePeriodRenewal(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	appTransactionID := "app-transaction-grace"
	deviceID := "11111111-1111-4111-8111-111111111111"
	device := Device{ID: deviceID, Environment: "Sandbox", ProofHash: [32]byte{1}}
	graceExpiry := now.Add(24 * time.Hour)
	for _, test := range []struct {
		name    string
		field   string
		value   any
		wantErr error
	}{
		{name: "same renewal product"},
		{name: "different renewal product", field: "autoRenewProductId", value: "com.hansjm10.volt.pro.monthly"},
		{name: "missing subscription identity", field: "originalTransactionId", wantErr: ErrProofInvalid},
		{name: "mismatched subscription identity", field: "originalTransactionId", value: "original-other", wantErr: ErrProofInvalid},
		{name: "missing app identity", field: "appTransactionId", wantErr: ErrProofInvalid},
		{name: "mismatched app identity", field: "appTransactionId", value: "app-transaction-other", wantErr: ErrProofInvalid},
		{name: "mismatched environment", field: "environment", value: "Production", wantErr: ErrEnvironmentInvalid},
		{name: "missing grace expiry", field: "gracePeriodExpiresDate", wantErr: ErrProofInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			transactionPayload := map[string]any{
				"appTransactionId":            appTransactionID,
				"originalTransactionId":       "original-grace",
				"transactionId":               "transaction-grace",
				"bundleId":                    testBundleID,
				"productId":                   testAnnualProductID,
				"subscriptionGroupIdentifier": testSubscriptionGroupID,
				"environment":                 "Sandbox",
				"inAppOwnershipType":          "PURCHASED",
				"expiresDate":                 now.Add(-time.Hour).UnixMilli(),
				"signedDate":                  now.Add(-time.Minute).UnixMilli(),
			}
			transaction := authority.sign(t, transactionPayload)
			onDevice := authority.sign(t, withDeviceVerification(transactionPayload, deviceID))
			renewalPayload := map[string]any{
				"appTransactionId":       appTransactionID,
				"originalTransactionId":  "original-grace",
				"productId":              testAnnualProductID,
				"autoRenewProductId":     testAnnualProductID,
				"environment":            "Sandbox",
				"gracePeriodExpiresDate": graceExpiry.UnixMilli(),
				"signedDate":             now.UnixMilli(),
			}
			if test.field != "" {
				if test.value == nil {
					delete(renewalPayload, test.field)
				} else {
					renewalPayload[test.field] = test.value
				}
			}
			renewal := authority.sign(t, renewalPayload)
			statusServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(writer).Encode(map[string]any{
					"environment": "Sandbox",
					"bundleId":    testBundleID,
					"appAppleId":  testAppAppleID,
					"data": []any{map[string]any{
						"subscriptionGroupIdentifier": testSubscriptionGroupID,
						"lastTransactions": []any{map[string]any{
							"status":                4,
							"originalTransactionId": "original-grace",
							"signedTransactionInfo": transaction,
							"signedRenewalInfo":     renewal,
						}},
					}},
				})
			}))
			defer statusServer.Close()
			verifier := authority.verifier(t, now, statusServer.URL)
			for _, reconcile := range []bool{false, true} {
				var entitlement Entitlement
				var err error
				if reconcile {
					entitlement, err = verifier.ReconcileEntitlement(context.Background(), appTransactionID, "Sandbox")
				} else {
					entitlement, err = verifier.VerifySubscription(context.Background(), device, onDevice)
					entitlement.ProofHash = [32]byte{}
				}
				if err != test.wantErr {
					t.Fatalf("reconcile=%t: error = %v, want %v", reconcile, err, test.wantErr)
				}
				if test.wantErr != nil {
					if entitlement != (Entitlement{}) {
						t.Fatalf("reconcile=%t: rejected renewal returned entitlement: %+v", reconcile, entitlement)
					}
					continue
				}
				if entitlement.AppTransactionID != appTransactionID ||
					entitlement.ProductID != testAnnualProductID ||
					entitlement.Status != StatusGrace ||
					!entitlement.EntitledUntil.Equal(graceExpiry) ||
					!entitlement.SourceSignedAt.Equal(now) ||
					!entitlement.Active(now) || entitlement.Active(graceExpiry) {
					t.Fatalf("reconcile=%t: unexpected grace entitlement: %+v", reconcile, entitlement)
				}
			}
		})
	}
}

func TestAppleVerifierRejectsProofFromAnotherDevice(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	appTransaction := authority.signAppTransaction(t, now, "app-transaction-one", "11111111-1111-4111-8111-111111111111")
	verifier := authority.verifier(t, now, "http://127.0.0.1")

	device, err := verifier.VerifyDevice(context.Background(), Proof{
		SignedAppTransaction: appTransaction,
		DeviceVerificationID: "33333333-3333-4333-8333-333333333333",
	})
	if err != ErrDeviceInvalid || device != (Device{}) {
		t.Fatalf("wrong-device device=%+v error=%v, want %v", device, err, ErrDeviceInvalid)
	}
}

func TestRegression387CachedInstallationRequiresCurrentSubscription(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	deviceID := "11111111-1111-4111-8111-111111111111"
	// The device's transaction copy is cached; it still says active.
	payload := withDeviceVerification(testTransactionPayload("app-transaction-stale", now.Add(-11*time.Minute)), deviceID)
	lookups := 0
	statusServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lookups++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"environment": "Sandbox", "bundleId": testBundleID, "appAppleId": testAppAppleID, "data": []any{}})
	}))
	defer statusServer.Close()
	verifier := authority.verifier(t, now, statusServer.URL)
	entitlement, err := verifier.VerifySubscription(context.Background(), Device{ID: deviceID, Environment: "Sandbox"}, authority.sign(t, payload))
	if err != nil || lookups != 1 || entitlement.Active(now) || entitlement.Status != StatusInactive {
		t.Fatalf("cached transaction skipped current subscription lookup: lookups=%d status=%s error=%v", lookups, entitlement.Status, err)
	}
	if entitlement.ProofHash == ([32]byte{}) || entitlement.AppTransactionID != "app-transaction-stale" {
		t.Fatal("cached transaction lost its signed identity")
	}
}

func TestAppleVerifierReconcilesSignedNotification(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	appTransactionID := "app-transaction-notification"
	transaction := authority.sign(t, map[string]any{
		"appTransactionId":            appTransactionID,
		"originalTransactionId":       "original-notification",
		"transactionId":               "transaction-notification",
		"bundleId":                    testBundleID,
		"productId":                   testAnnualProductID,
		"subscriptionGroupIdentifier": testSubscriptionGroupID,
		"environment":                 "Sandbox",
		"inAppOwnershipType":          "PURCHASED",
		"expiresDate":                 now.Add(48 * time.Hour).UnixMilli(),
		"signedDate":                  now.UnixMilli(),
	})
	statusServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{
			"environment": "Sandbox",
			"bundleId":    testBundleID,
			"appAppleId":  testAppAppleID,
			"data": []any{map[string]any{
				"subscriptionGroupIdentifier": testSubscriptionGroupID,
				"lastTransactions": []any{map[string]any{
					"status":                1,
					"originalTransactionId": "original-notification",
					"signedTransactionInfo": transaction,
					"signedRenewalInfo":     "",
				}},
			}},
		})
	}))
	defer statusServer.Close()
	verifier := authority.verifier(t, now, statusServer.URL)
	signedNotification := authority.sign(t, map[string]any{
		"notificationType": "DID_RENEW",
		"notificationUUID": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		"signedDate":       now.UnixMilli(),
		"data": map[string]any{
			"appAppleId":            testAppAppleID,
			"bundleId":              testBundleID,
			"environment":           "Sandbox",
			"status":                1,
			"signedTransactionInfo": transaction,
			"signedRenewalInfo":     "",
		},
	})

	notification, err := verifier.VerifyNotification(
		context.Background(),
		signedNotification,
	)
	if err != nil {
		t.Fatal(err)
	}
	if notification.UUID != "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" ||
		notification.Entitlement.AppTransactionID != appTransactionID ||
		notification.Entitlement.Status != StatusActive {
		t.Fatalf("unexpected notification: %+v", notification)
	}
}

func TestAppleVerifierAcceptsSignedTestNotification(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	verifier := authority.verifier(t, now, "http://127.0.0.1")
	signedNotification := authority.sign(t, map[string]any{
		"notificationType": "TEST",
		"notificationUUID": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		"signedDate":       now.UnixMilli(),
		"data": map[string]any{
			"appAppleId":  testAppAppleID,
			"bundleId":    testBundleID,
			"environment": "Sandbox",
		},
	})

	notification, err := verifier.VerifyNotification(
		context.Background(),
		signedNotification,
	)
	if err != nil {
		t.Fatal(err)
	}
	if !notification.Test || notification.UUID != "cccccccc-cccc-4ccc-8ccc-cccccccccccc" {
		t.Fatalf("unexpected test notification: %+v", notification)
	}
}

func TestAppleVerifierLogsBoundedStatusLookupFailures(t *testing.T) {
	now := time.Date(2026, time.August, 26, 12, 0, 0, 0, time.UTC)
	authority := newAppleTestAuthority(t, now)
	appTransactionID := "app-transaction-private"
	deviceID := "11111111-1111-4111-8111-111111111111"
	onDevice := authority.sign(t, withDeviceVerification(testTransactionPayload(appTransactionID, now), deviceID))
	subscription := func(verifier *AppleVerifier) error {
		_, err := verifier.VerifySubscription(context.Background(), Device{ID: deviceID, Environment: "Sandbox"}, onDevice)
		return err
	}
	reconcile := func(verifier *AppleVerifier) error {
		_, err := verifier.ReconcileEntitlement(context.Background(), appTransactionID, "Sandbox")
		return err
	}
	for _, test := range []struct {
		name    string
		client  *http.Client
		handler http.HandlerFunc
		lookup  func(*AppleVerifier) error
		want    map[string]any
		absent  []string
	}{
		{
			name: "Apple error code",
			handler: func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "application/json; charset=utf-8")
				writer.WriteHeader(http.StatusTooManyRequests)
				_, _ = writer.Write([]byte(`{"errorCode":4290000,"errorMessage":"Rate limit exceeded."}`))
			},
			lookup: subscription,
			want: map[string]any{"operation": "subscription", "failure": "http_status", "http_status": float64(429),
				"content_type": "application/json", "apple_error_code": float64(4290000)},
		},
		{
			name: "non-JSON error page",
			handler: func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "text/html")
				writer.WriteHeader(http.StatusServiceUnavailable)
				_, _ = writer.Write([]byte("<html>unavailable</html>"))
			},
			lookup: reconcile,
			want: map[string]any{"operation": "reconcile", "failure": "http_status", "http_status": float64(503),
				"content_type": "text/html"},
			absent: []string{"apple_error_code"},
		},
		{
			name:   "timeout",
			client: &http.Client{Timeout: 50 * time.Millisecond},
			handler: func(_ http.ResponseWriter, request *http.Request) {
				<-request.Context().Done()
			},
			lookup: reconcile,
			want:   map[string]any{"operation": "reconcile", "failure": "transport", "cause": "timeout"},
			absent: []string{"http_status"},
		},
		{
			name: "schema mismatch",
			handler: func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "application/json")
				_, _ = writer.Write([]byte(`{"environment":"Sandbox","data":"` + appTransactionID + `"}`))
			},
			lookup: reconcile,
			want: map[string]any{"operation": "reconcile", "failure": "decode", "http_status": float64(200),
				"json_field": "data"},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			statusServer := httptest.NewServer(test.handler)
			defer statusServer.Close()
			var logs bytes.Buffer
			verifier := authority.verifierWith(t, now, statusServer.URL,
				slog.New(slog.NewJSONHandler(&logs, nil)), test.client)

			if err := test.lookup(verifier); !errors.Is(err, ErrSubscriptionUnavailable) {
				t.Fatalf("lookup error = %v, want %v", err, ErrSubscriptionUnavailable)
			}
			if strings.Contains(logs.String(), appTransactionID) {
				t.Fatalf("failure log exposes the App Transaction ID: %s", logs.String())
			}
			lines := strings.Split(strings.TrimSpace(logs.String()), "\n")
			if len(lines) != 1 {
				t.Fatalf("failure logs = %q, want one record", lines)
			}
			var record map[string]any
			if err := json.Unmarshal([]byte(lines[0]), &record); err != nil {
				t.Fatal(err)
			}
			if record["level"] != "WARN" || record["msg"] != "App Store status lookup failed" ||
				record["environment"] != "Sandbox" {
				t.Fatalf("unexpected failure record: %v", record)
			}
			if _, ok := record["elapsed_ms"].(float64); !ok {
				t.Fatalf("failure record has no elapsed time: %v", record)
			}
			for key, want := range test.want {
				if record[key] != want {
					t.Fatalf("%s = %v, want %v in %v", key, record[key], want, record)
				}
			}
			for _, key := range test.absent {
				if _, ok := record[key]; ok {
					t.Fatalf("unexpected %s in %v", key, record)
				}
			}
		})
	}
}

func (authority appleTestAuthority) verifier(
	t *testing.T,
	now time.Time,
	sandboxBaseURL string,
) *AppleVerifier {
	t.Helper()
	return authority.verifierWith(t, now, sandboxBaseURL, nil, nil)
}

func (authority appleTestAuthority) verifierWith(
	t *testing.T,
	now time.Time,
	sandboxBaseURL string,
	logger *slog.Logger,
	client *http.Client,
) *AppleVerifier {
	t.Helper()
	privateKey, err := x509.MarshalPKCS8PrivateKey(authority.apiKey)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := NewAppleVerifier(AppleConfig{
		RootCertificates: []*x509.Certificate{authority.rootCertificate},
		SigningPrivateKeyPEM: string(pem.EncodeToMemory(&pem.Block{
			Type:  "PRIVATE KEY",
			Bytes: privateKey,
		})),
		KeyID:               "KEY123",
		IssuerID:            "issuer-one",
		BundleID:            testBundleID,
		AppAppleID:          testAppAppleID,
		SubscriptionGroupID: testSubscriptionGroupID,
		ProductIDs:          []string{testAnnualProductID},
		AllowedEnvironments: []string{"Sandbox"},
		HTTPClient:          client,
		SandboxBaseURL:      sandboxBaseURL,
		Now:                 func() time.Time { return now },
		Logger:              logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	return verifier
}

func (authority appleTestAuthority) sign(t *testing.T, payload any) string {
	t.Helper()
	header := map[string]any{
		"alg": "ES256",
		"x5c": []string{
			base64.StdEncoding.EncodeToString(authority.leafDER),
			base64.StdEncoding.EncodeToString(authority.intermediateDER),
			base64.StdEncoding.EncodeToString(authority.rootDER),
		},
	}
	encodedHeader, err := encodeJSONSegment(header)
	if err != nil {
		t.Fatal(err)
	}
	encodedPayload, err := encodeJSONSegment(payload)
	if err != nil {
		t.Fatal(err)
	}
	signingInput := encodedHeader + "." + encodedPayload
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, authority.leafKey, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func newAppleTestAuthority(t *testing.T, now time.Time) appleTestAuthority {
	t.Helper()
	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	intermediateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	apiKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	rootTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Apple test root"},
		NotBefore:             now.Add(-24 * time.Hour),
		NotAfter:              now.Add(365 * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTemplate, rootTemplate, &rootKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	rootCertificate, err := x509.ParseCertificate(rootDER)
	if err != nil {
		t.Fatal(err)
	}
	intermediateTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
		Subject:               pkix.Name{CommonName: "Apple test intermediate"},
		NotBefore:             now.Add(-24 * time.Hour),
		NotAfter:              now.Add(180 * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		ExtraExtensions:       []pkix.Extension{{Id: appleIntermediateOID, Value: []byte{0x05, 0x00}}},
	}
	intermediateDER, err := x509.CreateCertificate(
		rand.Reader,
		intermediateTemplate,
		rootCertificate,
		&intermediateKey.PublicKey,
		rootKey,
	)
	if err != nil {
		t.Fatal(err)
	}
	intermediateCertificate, err := x509.ParseCertificate(intermediateDER)
	if err != nil {
		t.Fatal(err)
	}
	leafTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(3),
		Subject:               pkix.Name{CommonName: "Apple test signing leaf"},
		NotBefore:             now.Add(-24 * time.Hour),
		NotAfter:              now.Add(30 * 24 * time.Hour),
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtraExtensions:       []pkix.Extension{{Id: appleLeafOID, Value: []byte{0x05, 0x00}}},
	}
	leafDER, err := x509.CreateCertificate(
		rand.Reader,
		leafTemplate,
		intermediateCertificate,
		&leafKey.PublicKey,
		intermediateKey,
	)
	if err != nil {
		t.Fatal(err)
	}
	return appleTestAuthority{
		rootCertificate: rootCertificate,
		rootDER:         rootDER,
		intermediateDER: intermediateDER,
		leafDER:         leafDER,
		leafKey:         leafKey,
		apiKey:          apiKey,
	}
}

func (authority appleTestAuthority) signAppTransaction(t *testing.T, now time.Time, appTransactionID, deviceID string) string {
	t.Helper()
	nonce := "22222222-2222-4222-8222-222222222222"
	digest := sha512.Sum384([]byte(nonce + deviceID))
	return authority.sign(t, map[string]any{
		"receiptType":             "Sandbox",
		"appAppleId":              testAppAppleID,
		"bundleId":                testBundleID,
		"appTransactionId":        appTransactionID,
		"deviceVerification":      base64.StdEncoding.EncodeToString(digest[:]),
		"deviceVerificationNonce": nonce,
		"receiptCreationDate":     now.UnixMilli(),
	})
}

// testTransactionPayload is Apple's server copy of an active Volt Pro purchase.
func testTransactionPayload(appTransactionID string, signedAt time.Time) map[string]any {
	return map[string]any{
		"appTransactionId":            appTransactionID,
		"originalTransactionId":       "original-one",
		"transactionId":               "transaction-one",
		"bundleId":                    testBundleID,
		"productId":                   testAnnualProductID,
		"subscriptionGroupIdentifier": testSubscriptionGroupID,
		"environment":                 "Sandbox",
		"inAppOwnershipType":          "PURCHASED",
		"expiresDate":                 signedAt.Add(24 * time.Hour).UnixMilli(),
		"signedDate":                  signedAt.UnixMilli(),
	}
}

// withDeviceVerification adds the fields StoreKit includes in a JWS signed on the device.
func withDeviceVerification(payload map[string]any, deviceID string) map[string]any {
	nonce := "44444444-4444-4444-8444-444444444444"
	digest := sha512.Sum384([]byte(nonce + deviceID))
	copied := make(map[string]any, len(payload)+2)
	for key, value := range payload {
		copied[key] = value
	}
	copied["deviceVerification"] = base64.StdEncoding.EncodeToString(digest[:])
	copied["deviceVerificationNonce"] = nonce
	return copied
}

func testStatusResponse(status int, signedTransaction, signedRenewal string) map[string]any {
	return map[string]any{
		"environment": "Sandbox",
		"bundleId":    testBundleID,
		"appAppleId":  testAppAppleID,
		"data": []any{map[string]any{
			"subscriptionGroupIdentifier": testSubscriptionGroupID,
			"lastTransactions": []any{map[string]any{
				"status":                status,
				"originalTransactionId": "original-one",
				"signedTransactionInfo": signedTransaction,
				"signedRenewalInfo":     signedRenewal,
			}},
		}},
	}
}
