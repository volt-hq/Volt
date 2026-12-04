package appattest

import (
	"errors"
	"fmt"
	"testing"

	"github.com/fxamacker/cbor/v2"
)

func TestRegression387AttestationRejectionDiagnostics(t *testing.T) {
	fixture := makeAttestationFixture(t)
	for _, tc := range []struct {
		name   string
		mutate func(*Verifier, *attestationObject)
	}{
		{"app_identifier", func(v *Verifier, _ *attestationObject) { v.rpID[0]++ }},
		{"attestation_environment", func(v *Verifier, _ *attestationObject) { v.aaguid[0]++ }},
		{"validation_category_mismatch", func(v *Verifier, _ *attestationObject) { v.categories = []uint32{4} }},
		{"authenticator_flags", func(_ *Verifier, a *attestationObject) { a.AuthData[32] = 0xc1 }},
		{"initial_counter", func(_ *Verifier, a *attestationObject) { a.AuthData[36] = 1 }},
		// Stripping signed extensions cannot turn an attestation into the
		// valid format without extensions: its certificate nonce must fail.
		{"certificate_nonce", func(v *Verifier, a *attestationObject) {
			var key coseKey
			rest, err := v.decode.UnmarshalFirst(a.AuthData[87:], &key)
			if err != nil {
				t.Fatal(err)
			}
			a.AuthData = a.AuthData[:len(a.AuthData)-len(rest)]
			a.AuthData[32] = 0x40
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := *fixture.verifier
			var object attestationObject
			if err := cbor.Unmarshal(fixture.object, &object); err != nil {
				t.Fatal(err)
			}
			tc.mutate(&v, &object)
			encoded, err := cbor.Marshal(object)
			if err != nil {
				t.Fatal(err)
			}
			_, err = v.VerifyAttestation(fixture.keyID, encoded, fixture.hash, "4")
			if !errors.Is(err, ErrInvalid) || RejectionReason(err) != tc.name {
				t.Fatalf("reason=%s error=%v", RejectionReason(err), err)
			}
			if err.Error() != ErrInvalid.Error() {
				t.Fatal("public error changed")
			}
		})
	}
	_, err := fixture.verifier.VerifyAttestation(fixture.keyID, fixture.object, fixture.hash, "5")
	if RejectionReason(err) != "bundle_version_mismatch" {
		t.Fatal(RejectionReason(err))
	}
	changedHash := fixture.hash
	changedHash[0]++
	_, err = fixture.verifier.VerifyAttestation(fixture.keyID, fixture.object, changedHash, "4")
	if RejectionReason(fmt.Errorf("untrusted secret detail: %w", err)) != "certificate_nonce" {
		t.Fatal(RejectionReason(err))
	}
	if RejectionReason(errors.New("receipt=secret token=secret")) != "unclassified" {
		t.Fatal("arbitrary error exposed")
	}
}

// iOS 27 devices set ED (0xc0) when they append extensions; Apple's published
// sample carries extensions with 0x40. Both are accepted, as is the pre-iOS 27
// form. ED without extensions and any other flag are rejected. Every object is
// signed, so a rejection cannot come from the nonce or signature. (Real devices
// failed registration with apple_authenticator_flags while 0x40 was required.)
func TestAuthenticatorFlags(t *testing.T) {
	extensions := fixtureExtensions(t)
	for name, tc := range map[string]struct {
		extensions []byte
		flags      byte
		accepted   bool
	}{
		"iOS 27 device":            {extensions, 0xc0, true},
		"Apple sample":             {extensions, 0x40, true},
		"before iOS 27":            {nil, 0x40, true},
		"ED without extensions":    {nil, 0xc0, false},
		"no flags":                 {nil, 0x00, false},
		"user present":             {nil, 0x41, false},
		"user present, extensions": {extensions, 0xc1, false},
		"ED only":                  {extensions, 0x80, false},
	} {
		t.Run(name, func(t *testing.T) {
			f := makeAttestationFixtureWithFlags(t, tc.extensions, tc.flags)
			_, err := f.verifier.VerifyAttestation(f.keyID, f.object, f.hash, "4")
			if tc.accepted && err != nil {
				t.Fatalf("attestation rejected: %s", RejectionReason(err))
			}
			if !tc.accepted && RejectionReason(err) != "authenticator_flags" {
				t.Fatalf("attestation reason=%s", RejectionReason(err))
			}

			valid := makeAttestationFixtureWithExtensions(t, nil)
			public, err := valid.verifier.VerifyAttestation(valid.keyID, valid.object, valid.hash, "4")
			if err != nil {
				t.Fatal(err)
			}
			assertion := valid.assertionWithFlags(t, 1, valid.hash, tc.extensions, tc.flags)
			_, err = valid.verifier.VerifyAssertion(public, assertion, valid.hash, "4")
			if tc.accepted && err != nil {
				t.Fatalf("assertion rejected: %s", RejectionReason(err))
			}
			if !tc.accepted && RejectionReason(err) != "assertion_flags" {
				t.Fatalf("assertion reason=%s", RejectionReason(err))
			}
		})
	}
}

func TestCategoryMismatchReportsObservedCategory(t *testing.T) {
	f := makeAttestationFixture(t) // signed metadata reports TestFlight (2)
	public, err := f.verifier.VerifyAttestation(f.keyID, f.object, f.hash, "4")
	if err != nil {
		t.Fatal(err)
	}
	production := *f.verifier
	production.categories = []uint32{4}
	_, attestationErr := production.VerifyAttestation(f.keyID, f.object, f.hash, "4")
	_, assertionErr := production.VerifyAssertion(public, f.assertion(t, 1, f.hash), f.hash, "4")
	for name, err := range map[string]error{"attestation": attestationErr, "assertion": assertionErr} {
		// The broker wraps verifier errors before they reach the log.
		wrapped := fmt.Errorf("%w: %w", errors.New("broker"), err)
		category, ok := RejectionCategory(wrapped)
		if RejectionReason(wrapped) != "validation_category_mismatch" || !ok || category != 2 {
			t.Fatalf("%s: reason=%s category=%d ok=%v", name, RejectionReason(wrapped), category, ok)
		}
	}
	_, err = f.verifier.VerifyAttestation(f.keyID, f.object, f.hash, "5")
	if _, ok := RejectionCategory(err); RejectionReason(err) != "bundle_version_mismatch" || ok {
		t.Fatal("category reported for another rejection")
	}
	if _, ok := RejectionCategory(errors.New("category=2")); ok {
		t.Fatal("category reported for an arbitrary error")
	}
}

func TestAssertionRejectionDiagnostics(t *testing.T) {
	f := makeAttestationFixtureWithExtensions(t, nil)
	public, err := f.verifier.VerifyAttestation(f.keyID, f.object, f.hash, "4")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		reason string
		mutate func(*assertionObject)
	}{
		{"assertion_format", func(a *assertionObject) { a.AuthData = a.AuthData[:36] }},
		{"assertion_app_identifier", func(a *assertionObject) { a.AuthData[0]++ }},
		{"assertion_flags", func(a *assertionObject) { a.AuthData[32] = 0 }},
		{"assertion_flags", func(a *assertionObject) { a.AuthData[32] = 0xc0 }},
		{"assertion_zero_counter", func(a *assertionObject) { a.AuthData[36] = 0 }},
		{"assertion_signature", func(a *assertionObject) { a.Signature[0] ^= 1 }},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			var a assertionObject
			if err := cbor.Unmarshal(f.assertionWithExtensions(t, 1, f.hash, nil), &a); err != nil {
				t.Fatal(err)
			}
			tc.mutate(&a)
			encoded, err := cbor.Marshal(a)
			if err != nil {
				t.Fatal(err)
			}
			_, err = f.verifier.VerifyAssertion(public, encoded, f.hash, "4")
			if !errors.Is(err, ErrInvalid) || RejectionReason(err) != tc.reason || err.Error() != ErrInvalid.Error() {
				t.Fatalf("reason=%s error=%v", RejectionReason(err), err)
			}
		})
	}
}
