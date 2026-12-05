package appattest

import (
	"testing"

	"github.com/fxamacker/cbor/v2"
)

func TestNewAppleVerifierCategoryPolicy(t *testing.T) {
	for _, tc := range []struct {
		environment string
		categories  []uint32
		accepted    bool
	}{
		{"production", []uint32{4}, true},
		{"production", []uint32{2}, true},
		{"production", []uint32{2, 3}, true},
		{"production", []uint32{3}, true},
		{"production", nil, false},
		{"production", []uint32{1}, false},
		{"production", []uint32{2, 2}, false},
		// App Store authority never combines with pre-release builds.
		{"production", []uint32{2, 4}, false},
		{"production", []uint32{3, 4}, false},
		{"development", []uint32{3}, true},
		{"development", []uint32{2, 3}, false},
		{"development", []uint32{4}, false},
	} {
		_, err := NewAppleVerifier("ABCDEFGHIJ.com.hansjm10.volt", tc.environment, tc.categories, nil)
		if (err == nil) != tc.accepted {
			t.Errorf("%s %v: accepted=%v", tc.environment, tc.categories, err == nil)
		}
	}
}

func TestCanaryCategoriesAcceptDeveloperSignedBuilds(t *testing.T) {
	metadata := func(category byte) []byte {
		data, err := cbor.Marshal(map[string]interface{}{"apple_validation_category_01": []byte{category, 0, 0, 0}, "apple_bundle_version_01": "4"})
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	for category, accepted := range map[byte]bool{2: true, 3: true, 4: false, 1: false} {
		f := makeAttestationFixtureWithExtensions(t, metadata(category))
		canary := *f.verifier
		canary.categories = []uint32{2, 3}
		_, err := canary.VerifyAttestation(f.keyID, f.object, f.hash, "4")
		if accepted && err != nil {
			t.Fatalf("category %d attestation rejected: %s", category, RejectionReason(err))
		}
		if !accepted {
			observed, ok := RejectionCategory(err)
			if RejectionReason(err) != "validation_category_mismatch" || !ok || observed != uint32(category) {
				t.Fatalf("category %d attestation: reason=%s observed=%d", category, RejectionReason(err), observed)
			}
		}

		valid := makeAttestationFixtureWithExtensions(t, nil)
		public, err := valid.verifier.VerifyAttestation(valid.keyID, valid.object, valid.hash, "4")
		if err != nil {
			t.Fatal(err)
		}
		canary = *valid.verifier
		canary.categories = []uint32{2, 3}
		_, err = canary.VerifyAssertion(public, valid.assertionWithExtensions(t, 1, valid.hash, metadata(category)), valid.hash, "4")
		if accepted != (err == nil) {
			t.Fatalf("category %d assertion: accepted=%v reason=%s", category, err == nil, RejectionReason(err))
		}
	}
}
