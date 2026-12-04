package appattest

import (
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
)

// Regression: #387. Every authority-bearing field must change the signed hash.
func TestRegression387RequestBinding(t *testing.T) {
	r := testRequest()
	challenge := [32]byte{1}
	original, err := r.Hash("approve", challenge)
	if err != nil {
		t.Fatal(err)
	}
	mutations := []func(*Request){
		func(r *Request) { r.Issuer = "https://credentials.volt-cli.dev" },
		func(r *Request) { r.Subject = "another-claim" },
		func(r *Request) { r.SubscriptionProofHash[1]++ },
		func(r *Request) { r.HostNodeID = strings.Repeat("c", 64) },
		func(r *Request) { r.AppNodeID = strings.Repeat("d", 64) },
		func(r *Request) { r.RefreshHash[1]++ },
		func(r *Request) { r.ProofHash[1]++ },
		func(r *Request) { r.DeviceID = "22222222-2222-4222-8222-222222222222" },
		func(r *Request) { key := [32]byte{2}; r.KeyID = base64.StdEncoding.EncodeToString(key[:]) },
		func(r *Request) { r.AppCheckHash[1]++ },
		func(r *Request) { r.BundleVersion = "5" },
	}
	for index, mutate := range mutations {
		changed := r
		mutate(&changed)
		digest, err := changed.Hash("approve", challenge)
		if err != nil || digest == original {
			t.Fatalf("mutation %d not bound: %v", index, err)
		}
	}
	registration, err := r.Hash("register", challenge)
	if err != nil || registration == original {
		t.Fatal("purpose not bound")
	}
	link, err := r.Hash("link", challenge)
	if err != nil || link == original || link == registration {
		t.Fatal("link purpose not bound")
	}
	absent := r
	absent.SubscriptionProofHash = [32]byte{}
	withoutSubscription, err := absent.Hash("approve", challenge)
	if err != nil || withoutSubscription == original {
		t.Fatal("subscription presence not bound")
	}
	other, err := r.Hash("approve", [32]byte{2})
	if err != nil || other == original {
		t.Fatal("challenge not bound")
	}
}

func TestRegression387RejectNoncanonicalRequest(t *testing.T) {
	for _, issuer := range []string{"http://credentials.volt-cli.dev", "https://user@credentials.volt-cli.dev", "https://credentials.volt-cli.dev/", "https://credentials.volt-cli.dev?x=1"} {
		r := testRequest()
		r.Issuer = issuer
		if _, err := r.Hash("approve", [32]byte{1}); err == nil {
			t.Errorf("accepted issuer %q", issuer)
		}
	}
	r := testRequest()
	r.KeyID = strings.TrimRight(r.KeyID, "=")
	if r.Validate() == nil {
		t.Fatal("accepted noncanonical key ID")
	}
	r = testRequest()
	r.ProofHash = [32]byte{}
	if r.Validate() == nil {
		t.Fatal("accepted missing proof binding")
	}
	r = testRequest()
	if _, err := r.Hash("other", [32]byte{1}); err == nil {
		t.Fatal("accepted unknown purpose")
	}
	r.SubscriptionProofHash = [32]byte{}
	if _, err := r.Hash("link", [32]byte{1}); err == nil {
		t.Fatal("accepted link without a subscription proof")
	}
	if _, err := r.Hash("approve", [32]byte{1}); err != nil {
		t.Fatalf("approval without a subscription proof: %v", err)
	}
}

func testRequest() Request {
	key := [32]byte{1}
	return Request{Issuer: "https://credentials-canary.volt-cli.dev", Subject: "claim-one",
		HostNodeID: strings.Repeat("a", 64), AppNodeID: strings.Repeat("b", 64),
		RefreshHash: [32]byte{1}, ProofHash: [32]byte{2}, SubscriptionProofHash: [32]byte{4}, AppCheckHash: [32]byte{3},
		DeviceID: "11111111-1111-4111-8111-111111111111", KeyID: base64.StdEncoding.EncodeToString(key[:]), BundleVersion: "4"}
}

// This independently generated length-prefixed vector is also pinned in Swift.
func TestRegression387CrossLanguageRequestVector(t *testing.T) {
	absent := testRequest()
	absent.SubscriptionProofHash = [32]byte{}
	link := testRequest()
	link.Subject = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	for _, vector := range []struct {
		name    string
		request Request
		purpose string
		want    string
	}{
		{"approve with subscription", testRequest(), "approve", "e17e7c9e94d54b2e90df386017ca06be740b604527485a0c6e4502498936a02f"},
		{"approve without subscription", absent, "approve", "395e976a50050497a43274b71b6075c716e537c84ceced7ae4925ddb519e3a4c"},
		{"link", link, "link", "04e1660cc77b61441011ca65215e1a34a87a3e7c54d0828b66745facad73af7e"},
	} {
		digest, err := vector.request.Hash(vector.purpose, [32]byte{1})
		if err != nil || fmt.Sprintf("%x", digest) != vector.want {
			t.Errorf("%s cross-language digest: %x %v", vector.name, digest, err)
		}
	}
}
