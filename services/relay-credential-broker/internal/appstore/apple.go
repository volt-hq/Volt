package appstore

import (
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"
)

const maximumStatusResponseBytes = 64 * 1024

type AppleConfig struct {
	RootCertificates     []*x509.Certificate
	SigningPrivateKeyPEM string
	KeyID                string
	IssuerID             string
	BundleID             string
	AppAppleID           int64
	SubscriptionGroupID  string
	ProductIDs           []string
	AllowedEnvironments  []string
	HTTPClient           *http.Client
	ProductionBaseURL    string
	SandboxBaseURL       string
	Now                  func() time.Time
	// Logger receives bounded App Store Server API failure diagnostics.
	Logger *slog.Logger
}

type AppleVerifier struct {
	signedData          *signedDataVerifier
	privateKey          *ecdsa.PrivateKey
	keyID               string
	issuerID            string
	bundleID            string
	appAppleID          int64
	subscriptionGroupID string
	productIDs          map[string]bool
	httpClient          *http.Client
	productionBaseURL   string
	sandboxBaseURL      string
	now                 func() time.Time
	logger              *slog.Logger
}

type statusResponse struct {
	Environment string `json:"environment"`
	BundleID    string `json:"bundleId"`
	AppAppleID  int64  `json:"appAppleId"`
	Data        []struct {
		SubscriptionGroupID string `json:"subscriptionGroupIdentifier"`
		LastTransactions    []struct {
			Status                int    `json:"status"`
			OriginalTransactionID string `json:"originalTransactionId"`
			SignedTransactionInfo string `json:"signedTransactionInfo"`
			SignedRenewalInfo     string `json:"signedRenewalInfo"`
		} `json:"lastTransactions"`
	} `json:"data"`
}

func NewAppleVerifier(config AppleConfig) (*AppleVerifier, error) {
	if strings.TrimSpace(config.KeyID) == "" || strings.TrimSpace(config.IssuerID) == "" ||
		strings.TrimSpace(config.SubscriptionGroupID) == "" || len(config.ProductIDs) == 0 {
		return nil, errors.New("App Store API authority is incomplete")
	}
	privateKey, err := parsePrivateKey(config.SigningPrivateKeyPEM)
	if err != nil {
		return nil, err
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	signedData, err := newSignedDataVerifier(
		config.RootCertificates,
		config.BundleID,
		config.AppAppleID,
		config.AllowedEnvironments,
		config.Now,
	)
	if err != nil {
		return nil, err
	}
	products := make(map[string]bool, len(config.ProductIDs))
	for _, productID := range config.ProductIDs {
		productID = strings.TrimSpace(productID)
		if !productIDPattern.MatchString(productID) {
			return nil, fmt.Errorf("invalid App Store product ID %q", productID)
		}
		products[productID] = true
	}
	httpClient := config.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{
			Timeout: 10 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	productionBaseURL := strings.TrimRight(config.ProductionBaseURL, "/")
	if productionBaseURL == "" {
		productionBaseURL = "https://api.storekit.apple.com"
	}
	sandboxBaseURL := strings.TrimRight(config.SandboxBaseURL, "/")
	if sandboxBaseURL == "" {
		sandboxBaseURL = "https://api.storekit-sandbox.apple.com"
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &AppleVerifier{
		signedData:          signedData,
		privateKey:          privateKey,
		keyID:               strings.TrimSpace(config.KeyID),
		issuerID:            strings.TrimSpace(config.IssuerID),
		bundleID:            config.BundleID,
		appAppleID:          config.AppAppleID,
		subscriptionGroupID: strings.TrimSpace(config.SubscriptionGroupID),
		productIDs:          products,
		httpClient:          httpClient,
		productionBaseURL:   productionBaseURL,
		sandboxBaseURL:      sandboxBaseURL,
		now:                 config.Now,
		logger:              logger,
	}, nil
}

func (v *AppleVerifier) VerifyDevice(
	_ context.Context,
	proof Proof,
) (Device, error) {
	appTransaction, proofHash, err := v.signedData.verifyAppTransaction(
		proof.SignedAppTransaction,
		proof.DeviceVerificationID,
	)
	if err != nil {
		return Device{}, err
	}
	deviceID, _ := canonicalUUID(proof.DeviceVerificationID)
	return Device{
		ID:          deviceID,
		Environment: appTransaction.ReceiptType,
		ProofHash:   proofHash,
	}, nil
}

func (v *AppleVerifier) SubscriptionProofHash(
	device Device,
	signedTransaction string,
) ([sha256.Size]byte, error) {
	_, proofHash, err := v.verifiedSubscription(device, signedTransaction)
	return proofHash, err
}

func (v *AppleVerifier) verifiedSubscription(
	device Device,
	signedTransaction string,
) (transactionPayload, [sha256.Size]byte, error) {
	transaction, proofHash, err := v.signedData.verifySubscriptionTransaction(signedTransaction, device)
	if err != nil {
		return transactionPayload{}, [sha256.Size]byte{}, err
	}
	if transaction.SubscriptionGroupID != v.subscriptionGroupID ||
		!v.productIDs[transaction.ProductID] ||
		transaction.InAppOwnershipType != "PURCHASED" {
		return transactionPayload{}, [sha256.Size]byte{}, ErrProofInvalid
	}
	return transaction, proofHash, nil
}

func (v *AppleVerifier) VerifySubscription(
	ctx context.Context,
	device Device,
	signedTransaction string,
) (Entitlement, error) {
	verificationStartedAt := v.now().UTC()
	transaction, proofHash, err := v.verifiedSubscription(device, signedTransaction)
	if err != nil {
		return Entitlement{}, err
	}
	// The device's copy can be stale; Apple's current status decides.
	entitlement, err := v.resolveEntitlement(
		ctx,
		"subscription",
		transaction.AppTransactionID,
		transaction.Environment,
		verificationStartedAt,
	)
	if err != nil {
		return Entitlement{}, err
	}
	entitlement.ProofHash = proofHash
	return entitlement, nil
}

func (v *AppleVerifier) ReconcileEntitlement(
	ctx context.Context,
	appTransactionID string,
	environment string,
) (Entitlement, error) {
	return v.resolveEntitlement(
		ctx,
		"reconcile",
		appTransactionID,
		environment,
		v.now().UTC(),
	)
}

func (v *AppleVerifier) VerifyNotification(
	ctx context.Context,
	signedPayload string,
) (Notification, error) {
	verificationStartedAt := v.now().UTC()
	envelope, transaction, err := v.signedData.verifyNotificationEnvelope(
		signedPayload,
	)
	if err != nil {
		return Notification{}, err
	}
	if envelope.NotificationType == "TEST" {
		return Notification{
			UUID: envelope.NotificationUUID,
			Test: true,
		}, nil
	}
	entitlement, err := v.resolveEntitlement(
		ctx,
		"notification",
		transaction.AppTransactionID,
		envelope.Data.Environment,
		verificationStartedAt,
	)
	if err != nil {
		return Notification{}, err
	}
	return Notification{UUID: envelope.NotificationUUID, Entitlement: entitlement}, nil
}

func (v *AppleVerifier) resolveEntitlement(
	ctx context.Context,
	operation string,
	appTransactionID string,
	environment string,
	verificationStartedAt time.Time,
) (Entitlement, error) {
	response, err := v.fetchSubscriptionStatus(ctx, operation, appTransactionID, environment)
	if err != nil {
		return Entitlement{}, err
	}
	if response.BundleID != v.bundleID ||
		(environment == "Production" && response.AppAppleID != v.appAppleID) ||
		(response.AppAppleID != 0 && response.AppAppleID != v.appAppleID) {
		return Entitlement{}, ErrAppIdentifierInvalid
	}
	if response.Environment != environment || !v.signedData.allowedEnvironments[environment] {
		return Entitlement{}, ErrEnvironmentInvalid
	}

	var selected *Entitlement
	for _, group := range response.Data {
		if group.SubscriptionGroupID != v.subscriptionGroupID {
			continue
		}
		for _, latest := range group.LastTransactions {
			transaction, err := v.signedData.verifyTransaction(
				latest.SignedTransactionInfo,
				environment,
			)
			if err != nil {
				return Entitlement{}, err
			}
			if transaction.AppTransactionID != appTransactionID ||
				transaction.SubscriptionGroupID != v.subscriptionGroupID ||
				!v.productIDs[transaction.ProductID] ||
				transaction.InAppOwnershipType != "PURCHASED" {
				continue
			}
			candidate, err := v.entitlementFromStatus(
				latest.Status,
				transaction,
				latest.SignedRenewalInfo,
				environment,
			)
			if err != nil {
				return Entitlement{}, err
			}
			if selected == nil || entitlementIsNewer(candidate, *selected) {
				copy := candidate
				selected = &copy
			}
		}
	}
	if selected == nil {
		return Entitlement{
			AppTransactionID: appTransactionID,
			Environment:      environment,
			Status:           StatusInactive,
			SourceSignedAt:   verificationStartedAt,
			VerifiedAt:       verificationStartedAt,
		}, nil
	}
	selected.VerifiedAt = verificationStartedAt
	return *selected, nil
}

func (v *AppleVerifier) entitlementFromStatus(
	rawStatus int,
	transaction transactionPayload,
	signedRenewalInfo string,
	environment string,
) (Entitlement, error) {
	signedAt, ok := millisecondsDate(transaction.SignedDate)
	if !ok {
		return Entitlement{}, ErrProofInvalid
	}
	entitlement := Entitlement{
		AppTransactionID:    transaction.AppTransactionID,
		Environment:         environment,
		ProductID:           transaction.ProductID,
		SubscriptionGroupID: transaction.SubscriptionGroupID,
		SourceSignedAt:      signedAt,
	}
	switch rawStatus {
	case 1:
		entitlement.Status = StatusActive
		expiry, valid := millisecondsDate(transaction.ExpiresDate)
		if !valid || transaction.RevocationDate != 0 || transaction.IsUpgraded {
			entitlement.Status = StatusInactive
			return entitlement, nil
		}
		entitlement.EntitledUntil = expiry
	case 2:
		entitlement.Status = StatusExpired
	case 3:
		entitlement.Status = StatusBillingRetry
	case 4:
		entitlement.Status = StatusGrace
		if signedRenewalInfo == "" {
			return Entitlement{}, ErrProofInvalid
		}
		renewal, err := v.signedData.verifyRenewal(signedRenewalInfo, environment)
		if err != nil {
			return Entitlement{}, err
		}
		// The next renewal product may differ after a scheduled product change.
		// Bind the grace period to the subscription, not its future product.
		if renewal.AppTransactionID != transaction.AppTransactionID ||
			renewal.OriginalTransactionID != transaction.OriginalTransactionID {
			return Entitlement{}, ErrProofInvalid
		}
		graceExpiry, valid := millisecondsDate(renewal.GracePeriodExpiresDate)
		if !valid {
			return Entitlement{}, ErrProofInvalid
		}
		entitlement.EntitledUntil = graceExpiry
		if renewalDate, valid := millisecondsDate(renewal.SignedDate); valid && renewalDate.After(entitlement.SourceSignedAt) {
			entitlement.SourceSignedAt = renewalDate
		}
	case 5:
		entitlement.Status = StatusRevoked
	default:
		entitlement.Status = StatusInactive
	}
	return entitlement, nil
}

func entitlementIsNewer(candidate, current Entitlement) bool {
	candidateActive := candidate.Status == StatusActive || candidate.Status == StatusGrace
	currentActive := current.Status == StatusActive || current.Status == StatusGrace
	if candidateActive != currentActive {
		return candidateActive
	}
	if candidate.SourceSignedAt.Equal(current.SourceSignedAt) {
		return candidate.EntitledUntil.After(current.EntitledUntil)
	}
	return candidate.SourceSignedAt.After(current.SourceSignedAt)
}

func (v *AppleVerifier) fetchSubscriptionStatus(
	ctx context.Context,
	operation string,
	appTransactionID string,
	environment string,
) (statusResponse, error) {
	if !identifierPattern.MatchString(appTransactionID) {
		return statusResponse{}, ErrProofInvalid
	}
	baseURL := v.productionBaseURL
	if environment == "Sandbox" {
		baseURL = v.sandboxBaseURL
	} else if environment != "Production" {
		return statusResponse{}, ErrEnvironmentInvalid
	}
	token, err := v.authorizationToken()
	if err != nil {
		return statusResponse{}, err
	}
	endpoint := baseURL + "/inApps/v1/subscriptions/" + url.PathEscape(appTransactionID)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return statusResponse{}, fmt.Errorf("create App Store status request: %w", err)
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Authorization", "Bearer "+token)
	started := time.Now()
	unavailable := func(failure string, attributes ...any) {
		v.logger.Warn("App Store status lookup failed", append([]any{
			"operation", operation,
			"environment", environment,
			"failure", failure,
			"elapsed_ms", time.Since(started).Milliseconds(),
		}, attributes...)...)
	}
	response, err := v.httpClient.Do(request)
	if err != nil {
		unavailable("transport", "cause", transportFailureCause(err))
		return statusResponse{}, fmt.Errorf("%w: request App Store status", ErrSubscriptionUnavailable)
	}
	defer response.Body.Close()
	responseAttributes := []any{
		"http_status", response.StatusCode,
		"content_type", boundedMediaType(response.Header.Get("Content-Type")),
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maximumStatusResponseBytes+1))
	if err != nil {
		unavailable("read", append(responseAttributes, "cause", transportFailureCause(err))...)
		return statusResponse{}, fmt.Errorf("%w: read App Store status", ErrSubscriptionUnavailable)
	}
	if len(body) > maximumStatusResponseBytes {
		unavailable("oversized", responseAttributes...)
		return statusResponse{}, ErrSubscriptionUnavailable
	}
	if response.StatusCode != http.StatusOK {
		var appleError struct {
			ErrorCode int64 `json:"errorCode"`
		}
		if json.Unmarshal(body, &appleError) == nil && appleError.ErrorCode > 0 {
			responseAttributes = append(responseAttributes, "apple_error_code", appleError.ErrorCode)
		}
		unavailable("http_status", responseAttributes...)
		return statusResponse{}, ErrSubscriptionUnavailable
	}
	if !strings.HasPrefix(strings.ToLower(response.Header.Get("Content-Type")), "application/json") {
		unavailable("content_type", responseAttributes...)
		return statusResponse{}, ErrSubscriptionUnavailable
	}
	var decoded statusResponse
	if err := json.Unmarshal(body, &decoded); err != nil {
		var typeError *json.UnmarshalTypeError
		if errors.As(err, &typeError) {
			responseAttributes = append(responseAttributes, "json_field", bounded(typeError.Field, 128))
		}
		unavailable("decode", responseAttributes...)
		return statusResponse{}, ErrSubscriptionUnavailable
	}
	return decoded, nil
}

// transportFailureCause classifies a request or body-read failure without its
// message, which embeds the request URL and so the App Transaction ID.
func transportFailureCause(err error) string {
	var dnsError *net.DNSError
	var netError net.Error
	var certificateError *tls.CertificateVerificationError
	var alertError tls.AlertError
	var recordError tls.RecordHeaderError
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.As(err, &dnsError):
		return "dns"
	case errors.Is(err, context.DeadlineExceeded),
		errors.As(err, &netError) && netError.Timeout():
		return "timeout"
	case errors.As(err, &certificateError),
		errors.As(err, &alertError),
		errors.As(err, &recordError):
		return "tls"
	case errors.Is(err, syscall.ECONNRESET):
		return "connection_reset"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "connection_refused"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "eof"
	default:
		return "other"
	}
}

func boundedMediaType(contentType string) string {
	if contentType == "" {
		return "none"
	}
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return "invalid"
	}
	return bounded(mediaType, 64)
}

func bounded(value string, limit int) string {
	if len(value) > limit {
		return value[:limit]
	}
	return value
}

func (v *AppleVerifier) authorizationToken() (string, error) {
	now := v.now().UTC()
	header := map[string]string{
		"alg": "ES256",
		"kid": v.keyID,
		"typ": "JWT",
	}
	payload := struct {
		Issuer   string `json:"iss"`
		IssuedAt int64  `json:"iat"`
		Expires  int64  `json:"exp"`
		Audience string `json:"aud"`
		BundleID string `json:"bid"`
	}{
		Issuer:   v.issuerID,
		IssuedAt: now.Unix(),
		Expires:  now.Add(5 * time.Minute).Unix(),
		Audience: "appstoreconnect-v1",
		BundleID: v.bundleID,
	}
	encodedHeader, err := encodeJSONSegment(header)
	if err != nil {
		return "", err
	}
	encodedPayload, err := encodeJSONSegment(payload)
	if err != nil {
		return "", err
	}
	signingInput := encodedHeader + "." + encodedPayload
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, v.privateKey, digest[:])
	if err != nil {
		return "", fmt.Errorf("sign App Store authorization token: %w", err)
	}
	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}

func encodeJSONSegment(value any) (string, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(data), nil
}

func parsePrivateKey(value string) (*ecdsa.PrivateKey, error) {
	block, rest := pem.Decode([]byte(value))
	if block == nil || len(strings.TrimSpace(string(rest))) != 0 {
		return nil, errors.New("App Store signing private key is not one PEM block")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse App Store signing private key: %w", err)
	}
	privateKey, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || privateKey.Curve.Params().Name != "P-256" {
		return nil, errors.New("App Store signing private key must use P-256")
	}
	return privateKey, nil
}
