// Package keystamp is the Go client SDK for a Keystamp license server. Standard library only.
//
//	c, _ := keystamp.New("https://licenses.example.com", "myapp", "BASE64-PUBLIC-KEY")
//	lic, err := c.Activate(userKey, machineID)   // *keystamp.LicenseError if refused
//	if lic.HasFeature("export") { ... }
//	_, err = c.Heartbeat(userKey, machineID)     // every lic.HeartbeatSec seconds
//	_ = c.Deactivate(userKey, machineID)         // on exit (frees a floating seat)
//
//	file, _ := c.RequestOfflineLicense(userKey, machineID) // save; later with no network:
//	info, err := c.VerifyLicenseFile(file, machineID, time.Now())
//
// Most apps should use the high-level Keystamp type in easy.go instead (saved key, machine id,
// offline grace and background re-checks handled for you).
//
// Every signed reply is checked for a valid Ed25519 signature from YOUR product's key, the right
// product and message type, and the random nonce/challenge this call just sent.
package keystamp

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// LicenseError is returned when the server refuses, or a reply fails verification.
// Reason is e.g. invalid_key, banned, expired, hwid_mismatch, seat_limit, concurrent_limit,
// locked, bad_signature, replay, offline.
type LicenseError struct{ Reason, Msg string }

func (e *LicenseError) Error() string {
	if e.Msg != "" {
		return e.Msg
	}
	return Explain(e.Reason)
}

// UserMessage is a sentence you can show your customer as-is.
func (e *LicenseError) UserMessage() string { return Explain(e.Reason) }

// IsRefusal is true when the server definitely said no (not just "couldn't reach it").
func (e *LicenseError) IsRefusal() bool {
	return e.Reason != "offline" && e.Reason != "bad_response" && e.Reason != "rate_limited"
}

func lerr(reason, msg string) error { return &LicenseError{Reason: reason, Msg: msg} }

var messages = map[string]string{
	"no_key":              "No license key has been entered yet.",
	"invalid_key":         "That license key wasn't recognised. Check it for typos.",
	"banned":              "This license key has been disabled. Please contact support.",
	"expired":             "This license has expired. Renew it to keep using the app.",
	"hwid_mismatch":       "This license key is already activated on another computer.",
	"seat_limit":          "This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support.",
	"concurrent_limit":    "Too many computers are using this license key right now. Close the app on another computer and try again.",
	"not_activated":       "This computer's activation has ended. Restart the app to activate again.",
	"offline_active":      "This computer has an offline license file that is still valid, so its seat can't be released until the file expires.",
	"release_limit":       "This license has been moved between computers too often recently. Please try again later or contact support.",
	"locked":              "Licensing for this app is paused for the moment. Please try again later.",
	"no_trial":            "Free trials aren't available for this app.",
	"trial_limit":         "Too many free trials were started from your network today. Try again tomorrow or buy a license.",
	"offline_not_allowed": "This license doesn't allow offline use.",
	"offline":             "Can't reach the license server. Check your internet connection and try again.",
	"grace_expired":       "The app has been offline for too long. Connect to the internet to keep using it.",
	"rate_limited":        "Too many attempts. Wait a minute and try again.",
	"clock":               "Your computer's date and time look wrong. Correct them and try again.",
	"bad_signature":       "The license server's reply could not be verified. Something may be intercepting the connection.",
	"bad_file":            "That isn't a valid license file for this app.",
}

// Explain turns a reason code into a sentence for your customer.
func Explain(reason string) string {
	if m, ok := messages[reason]; ok {
		return m
	}
	return "The license check failed (" + reason + "). Please try again or contact support."
}

type Client struct {
	Product string
	base    string
	pub     ed25519.PublicKey
	HTTP    *http.Client
}

func New(server, product, publicKeyB64 string) (*Client, error) {
	raw, err := base64.StdEncoding.DecodeString(publicKeyB64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("public key must be the 32-byte Ed25519 key, base64")
	}
	return &Client{Product: product, base: strings.TrimRight(server, "/") + "/v1/products/" + product,
		pub: ed25519.PublicKey(raw), HTTP: &http.Client{Timeout: 10 * time.Second}}, nil
}

type License struct {
	Plan         string   `json:"plan"`
	Kind         string   `json:"kind"`
	Features     []string `json:"features"`
	Expires      int64    `json:"expires"` // unix seconds, 0 = never
	Secret       []byte   `json:"-"`
	Epoch        int      `json:"epoch"`
	Seats        int      `json:"seats"`
	SeatsUsed    int      `json:"seats_used"`
	Concurrent   int      `json:"concurrent"`
	HeartbeatSec int      `json:"hb_interval"`

	// Set by the high-level Keystamp type.
	Key          string    `json:"-"`
	Offline      bool      `json:"-"` // true when this came from the offline cache
	OfflineUntil time.Time `json:"-"`

	envelope *envelope
}

func (l *License) HasFeature(f string) bool {
	for _, x := range l.Features {
		if x == f {
			return true
		}
	}
	return false
}

type reply struct {
	V         int      `json:"v"`
	T         string   `json:"t"`
	Product   string   `json:"product"`
	Status    string   `json:"status"`
	Reason    string   `json:"reason"`
	SessionID string   `json:"sessionid"`
	Challenge string   `json:"challenge"`
	Nonce     string   `json:"nonce"`
	Hwid      string   `json:"hwid"`
	Secret    string   `json:"secret"`
	Plan      string   `json:"plan"`
	Kind      string   `json:"kind"`
	Features  []string `json:"features"`
	Expires   int64    `json:"expires"`
	Epoch     int      `json:"epoch"`
	Seats     int      `json:"seats"`
	SeatsUsed int      `json:"seats_used"`
	Concur    int      `json:"concurrent"`
	HB        int      `json:"hb_interval"`
	Ts        int64    `json:"ts"`
	Key       string   `json:"key"`
	Kid       string   `json:"kid"`
	Existing  bool     `json:"existing"`

	env *envelope
	raw []byte // the reply exactly as received, for license files
}

type envelope struct {
	Data  string `json:"data"`
	Sig   string `json:"sig"`
	Error string `json:"error,omitempty"`
}

func nonce(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return base64.StdEncoding.EncodeToString(b)
}

func (c *Client) post(path string, body any) (int, []byte, error) {
	buf, _ := json.Marshal(body)
	resp, err := c.HTTP.Post(c.base+path, "application/json", bytes.NewReader(buf))
	if err != nil {
		return 0, nil, lerr("offline", "license server unreachable: "+err.Error())
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, b, err
}

func (c *Client) verify(data, sigB64 string) error {
	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil || !ed25519.Verify(c.pub, []byte(data), sig) {
		return lerr("bad_signature", "reply was not signed by the license server")
	}
	return nil
}

// call is the one way every reply is read: check the signature, then that it answers this
// product and one of the expected request types.
func (c *Client) call(path string, body any, expectTypes ...string) (*reply, error) {
	status, b, err := c.post(path, body)
	if err != nil {
		return nil, err
	}
	var env envelope
	if json.Unmarshal(b, &env) != nil || env.Data == "" || env.Sig == "" {
		if status == 429 {
			return nil, lerr("rate_limited", "slow down")
		}
		return nil, lerr("bad_response", fmt.Sprintf("license server returned HTTP %d %s", status, env.Error))
	}
	if err := c.verify(env.Data, env.Sig); err != nil {
		return nil, err
	}
	var r reply
	if err := json.Unmarshal([]byte(env.Data), &r); err != nil {
		return nil, lerr("bad_response", "bad signed data")
	}
	known := false
	for _, t := range expectTypes {
		known = known || r.T == t
	}
	if !known || r.Product != c.Product {
		return nil, lerr("bad_response", "reply is for a different request")
	}
	r.env = &envelope{Data: env.Data, Sig: env.Sig}
	r.raw = b
	return &r, nil
}

// callWithNonce is for every call except a license login: the reply must echo our nonce, and a
// refusal becomes a LicenseError with the server's reason.
func (c *Client) callWithNonce(path string, body map[string]string, expectType string) (*reply, error) {
	n := nonce(16)
	body["nonce"] = n
	r, err := c.call(path, body, expectType)
	if err != nil {
		return nil, err
	}
	if r.Nonce != n {
		return nil, lerr("replay", path[1:]+" reply does not carry our nonce")
	}
	if r.Status != "ok" {
		return nil, lerr(r.Reason, "")
	}
	return r, nil
}

// Activate performs a full login (init + license) and activates this machine if needed.
func (c *Client) Activate(key, machineID string) (*License, error) {
	n := nonce(32)
	init, err := c.call("/init", map[string]string{"nonce": n}, "init")
	if err != nil {
		return nil, err
	}
	if init.Nonce != n {
		return nil, lerr("replay", "init reply does not carry our nonce")
	}
	lic, err := c.call("/license", map[string]string{"key": key, "hwid": machineID,
		"sessionid": init.SessionID, "challenge": init.Challenge}, "license")
	if err != nil {
		return nil, err
	}
	if lic.Challenge != init.Challenge || (lic.Status == "ok" && lic.Nonce != n) {
		return nil, lerr("replay", "license reply does not match this login")
	}
	if lic.Status != "ok" {
		return nil, lerr(lic.Reason, "")
	}
	if lic.Hwid != machineID {
		return nil, lerr("replay", "license reply is for another machine")
	}
	return licenseFrom(lic), nil
}

func licenseFrom(lic *reply) *License {
	secret, _ := base64.StdEncoding.DecodeString(lic.Secret)
	hb := lic.HB
	if hb <= 0 {
		hb = 180
	}
	return &License{Plan: lic.Plan, Kind: lic.Kind, Features: lic.Features, Expires: lic.Expires, Secret: secret,
		Epoch: lic.Epoch, Seats: lic.Seats, SeatsUsed: lic.SeatsUsed, Concurrent: lic.Concur, HeartbeatSec: hb, envelope: lic.env}
}

// keyID is a short fingerprint of a license key, as the server puts it in signed heartbeat replies.
func keyID(key string) string {
	h := sha256.Sum256([]byte(key))
	return hex.EncodeToString(h[:16])
}

// Heartbeat re-checks the license while the app runs.
func (c *Client) Heartbeat(key, machineID string) (*License, error) {
	hb, err := c.callWithNonce("/heartbeat", map[string]string{"key": key, "hwid": machineID}, "heartbeat")
	if err != nil {
		return nil, err
	}
	// The signed reply names the machine and key it approved; it must be ours. (Servers from before
	// this check don't send the fields, so their absence is allowed.)
	if hb.Hwid != "" && hb.Hwid != machineID {
		return nil, lerr("replay", "heartbeat reply is for another machine")
	}
	if hb.Kid != "" && hb.Kid != keyID(key) {
		return nil, lerr("replay", "heartbeat reply is for another license")
	}
	secret, _ := base64.StdEncoding.DecodeString(hb.Secret)
	return &License{Plan: hb.Plan, Kind: hb.Kind, Features: hb.Features, Expires: hb.Expires, Secret: secret}, nil
}

// Deactivate gives this machine's seat back.
func (c *Client) Deactivate(key, machineID string) error {
	_, err := c.callWithNonce("/deactivate", map[string]string{"key": key, "hwid": machineID}, "deactivate")
	return err
}

// StartTrial starts (or resumes) this machine's free trial and returns its key.
func (c *Client) StartTrial(machineID string) (string, error) {
	r, err := c.callWithNonce("/trial", map[string]string{"hwid": machineID}, "trial")
	if err != nil {
		return "", err
	}
	if r.Hwid != machineID || r.Key == "" {
		return "", lerr("replay", "trial reply is for another machine")
	}
	return r.Key, nil
}

// RequestOfflineLicense activates this machine and returns a signed license file to store.
// Success is the license file itself (type "offline", no nonce: it's meant to be stored);
// a refusal is a signed "offline_refused" reply that echoes our nonce.
func (c *Client) RequestOfflineLicense(key, machineID string) (string, error) {
	n := nonce(16)
	r, err := c.call("/offline", map[string]string{"key": key, "hwid": machineID, "nonce": n}, "offline", "offline_refused")
	if err != nil {
		return "", err
	}
	if r.T == "offline_refused" {
		if r.Nonce != n {
			return "", lerr("replay", "offline reply does not carry our nonce")
		}
		return "", lerr(r.Reason, "")
	}
	if _, err := c.VerifyLicenseFile(string(r.raw), machineID, time.Now()); err != nil {
		return "", err
	}
	return string(r.raw), nil
}

type OfflineLicense struct {
	Key        string   `json:"key"`
	Hwid       string   `json:"hwid"`
	Product    string   `json:"product"`
	T          string   `json:"t"`
	Plan       string   `json:"plan"`
	Kind       string   `json:"kind"`
	Features   []string `json:"features"`
	Expires    int64    `json:"expires"`
	Issued     int64    `json:"issued"`
	ValidUntil int64    `json:"valid_until"`
}

// VerifyLicenseFile checks an offline license file with no network.
func (c *Client) VerifyLicenseFile(fileText, machineID string, now time.Time) (*OfflineLicense, error) {
	var env envelope
	if json.Unmarshal([]byte(fileText), &env) != nil || env.Data == "" {
		return nil, lerr("bad_file", "not a license file")
	}
	if err := c.verify(env.Data, env.Sig); err != nil {
		return nil, err
	}
	var d OfflineLicense
	if err := json.Unmarshal([]byte(env.Data), &d); err != nil {
		return nil, lerr("bad_file", "bad license data")
	}
	if d.T != "offline" || d.Product != c.Product {
		return nil, lerr("bad_file", "license file is for another product")
	}
	if d.Hwid != machineID {
		return nil, lerr("hwid_mismatch", "license file is for another machine")
	}
	t := now.Unix()
	if d.Issued > t+86400 {
		return nil, lerr("clock", "system clock is behind the license issue date")
	}
	if d.ValidUntil < t {
		return nil, lerr("expired", "license file has expired; reconnect to renew it")
	}
	return &d, nil
}
