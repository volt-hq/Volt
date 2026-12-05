package appattest

import "errors"

// Only verifier-owned labels cross the logging boundary. Never retain the
// rejected object, certificate, key ID, request hash or decoder error text.
// A category mismatch also keeps the reported launch validation category, a
// small integer that is not checked against the certificate nonce yet.
type rejection struct {
	reason   string
	category *uint32
}

func (e *rejection) Error() string { return ErrInvalid.Error() }
func (e *rejection) Unwrap() error { return ErrInvalid }

func RejectionReason(err error) string {
	var rejected *rejection
	if errors.As(err, &rejected) {
		return rejected.reason
	}
	return "unclassified"
}

// RejectionCategory returns the launch validation category an attestation or
// assertion reported when it was rejected for a category mismatch.
func RejectionCategory(err error) (uint32, bool) {
	var rejected *rejection
	if errors.As(err, &rejected) && rejected.category != nil {
		return *rejected.category, true
	}
	return 0, false
}
