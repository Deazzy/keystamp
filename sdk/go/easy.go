package keystamp

// The easy way: one object that remembers the key, works offline for a grace period, re-checks in
// the background and tells you when the license goes away.
//
//	ks, _ := keystamp.NewKeystamp(keystamp.Options{
//		Server: "https://licenses.example.com", Product: "myapp", PublicKey: "BASE64...",
//		AppName:   "My App",
//		OnRevoked: func(e *keystamp.LicenseError) { showMessage(e.UserMessage()); os.Exit(1) },
//	})
//	lic, err := ks.Check()            // the key saved last time (works offline too)
//	if err != nil {
//		lic, err = ks.Activate(askUserForKey()) // first run
//	}
//	if lic.HasFeature("export") { ... }
//	defer ks.Close()                  // frees a floating seat on exit

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

const day = 86400

// Options for NewKeystamp. Server, Product and PublicKey are required.
type Options struct {
	Server, Product, PublicKey string
	AppName                    string              // names the cache folder; defaults to Product
	OfflineGraceDays           float64             // default 7; set NoOfflineGrace to turn caching off
	NoOfflineGrace             bool                // never accept a cached reply, never store one
	CacheDir                   string              // default: per-user app data folder for AppName
	MachineID                  string              // default: MachineID(Product, CacheDir)
	NoHeartbeat                bool                // don't re-check in the background
	OnRevoked                  func(*LicenseError) // called from a background goroutine
	OnChange                   func(*License)      // plan/features changed, or back online
	Timeout                    time.Duration       // per request, default 10s
}

type Keystamp struct {
	Client    *Client
	MachineID string
	CacheFile string

	opts     Options
	graceSec int64
	cacheDir string
	mu       sync.Mutex
	license  *License
	timer    *time.Timer
	// gen changes on every Stop/sign-out/new schedule. A background check that started under an
	// older value drops its result instead of saving it, reinstating the license or rescheduling.
	gen uint64
}

type cacheFile struct {
	Key      string    `json:"key,omitempty"`
	Envelope *envelope `json:"envelope,omitempty"`
}

func NewKeystamp(o Options) (*Keystamp, error) {
	c, err := New(o.Server, o.Product, o.PublicKey)
	if err != nil {
		return nil, err
	}
	if o.Timeout > 0 {
		c.HTTP.Timeout = o.Timeout
	}
	grace := o.OfflineGraceDays
	if grace == 0 {
		grace = 7
	}
	if o.NoOfflineGrace {
		grace = 0
	}
	app := o.AppName
	if app == "" {
		app = o.Product
	}
	dir := o.CacheDir
	if dir == "" {
		dir = DefaultCacheDir(app)
	}
	k := &Keystamp{Client: c, opts: o, graceSec: int64(grace * day), cacheDir: dir,
		CacheFile: filepath.Join(dir, "keystamp-"+regexp.MustCompile(`[^\w.-]`).ReplaceAllString(o.Product, "_")+".json")}
	k.MachineID = o.MachineID
	if k.MachineID == "" {
		k.MachineID = MachineID(o.Product, dir)
	}
	return k, nil
}

// SavedKey is the key remembered from the last successful Activate, or "".
func (k *Keystamp) SavedKey() string { return k.load().Key }

// License is the current license, or nil.
func (k *Keystamp) License() *License {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.license
}

// Activate checks a key online and remembers it (first run, or the user typed a new key).
func (k *Keystamp) Activate(key string) (*License, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, lerr("no_key", "")
	}
	lic, err := k.Client.Activate(key, k.MachineID)
	if err != nil {
		var le *LicenseError
		if errors.As(err, &le) && le.IsRefusal() && k.SavedKey() == key {
			k.save(cacheFile{Key: key})
		}
		return nil, err
	}
	lic.Key = key
	// Saved and put to use in one step, so a background check of the old key can't land in between.
	k.mu.Lock()
	defer k.mu.Unlock()
	k.save(cacheFile{Key: key, Envelope: lic.envelope})
	return k.useLocked(lic), nil
}

// Check re-checks the saved key. If the server can't be reached, the last signed reply on disk is
// accepted for OfflineGraceDays after it was issued.
func (k *Keystamp) Check() (*License, error) {
	key := k.SavedKey()
	if key == "" {
		return nil, lerr("no_key", "")
	}
	lic, err := k.Activate(key)
	if err == nil {
		return lic, nil
	}
	var le *LicenseError
	if !errors.As(err, &le) || le.IsRefusal() {
		return nil, err
	}
	cached, cerr := k.fromCache(key)
	if cerr != nil {
		return nil, cerr
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.useLocked(cached), nil
}

// StartTrial starts (or resumes) this machine's free trial and activates it.
func (k *Keystamp) StartTrial() (*License, error) {
	tk, err := k.Client.StartTrial(k.MachineID)
	if err != nil {
		return nil, err
	}
	return k.Activate(tk)
}

// Deactivate signs out: gives this machine's seat back and forgets the key.
func (k *Keystamp) Deactivate() error {
	key := k.SavedKey()
	k.Stop()
	defer func() { k.save(cacheFile{}); k.mu.Lock(); k.license = nil; k.mu.Unlock() }()
	if key == "" {
		return nil
	}
	return k.Client.Deactivate(key, k.MachineID)
}

// Close stops background checks; floating licenses give their "running now" slot back.
func (k *Keystamp) Close() {
	k.Stop()
	lic := k.License()
	if lic != nil && lic.Concurrent > 0 && !lic.Offline {
		_ = k.Client.Deactivate(lic.Key, k.MachineID)
	}
}

// Stop stops the background re-checks.
func (k *Keystamp) Stop() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.gen++
	if k.timer != nil {
		k.timer.Stop()
		k.timer = nil
	}
}

// useLocked needs k.mu held.
func (k *Keystamp) useLocked(lic *License) *License {
	k.license = lic
	if !k.opts.NoHeartbeat {
		k.scheduleLocked()
	}
	return lic
}

// scheduleLocked needs k.mu held.
func (k *Keystamp) scheduleLocked() {
	k.gen++
	if k.timer != nil {
		k.timer.Stop()
		k.timer = nil
	}
	if k.license == nil {
		return
	}
	sec := k.license.HeartbeatSec
	if k.license.Offline && sec > 60 {
		sec = 60
	}
	gen := k.gen
	k.timer = time.AfterFunc(time.Duration(sec)*time.Second, func() { k.tick(gen) })
}

// revoke clears the license, unless the check that found the problem is out of date (gen).
func (k *Keystamp) revoke(e *LicenseError, key string, gen uint64) {
	k.mu.Lock()
	if gen != k.gen {
		k.mu.Unlock()
		return
	}
	if e.IsRefusal() && e.Reason != "grace_expired" {
		k.save(cacheFile{Key: key})
	}
	k.license = nil
	k.gen++
	k.mu.Unlock()
	if k.opts.OnRevoked != nil {
		k.opts.OnRevoked(e)
	}
}

func (k *Keystamp) tick(gen uint64) {
	k.mu.Lock()
	cur := k.license
	stale := gen != k.gen
	k.mu.Unlock()
	if cur == nil || stale {
		return
	}
	var cachedTs int64
	if c := k.load(); c.Envelope != nil {
		var r reply
		if json.Unmarshal([]byte(c.Envelope.Data), &r) == nil {
			cachedTs = r.Ts
		}
	}
	var next *License
	var err error
	fresh := false
	if cur.Offline || time.Now().Unix()-cachedTs > day {
		// Offline start, or the cached reply is a day old: full check, so the cache stays fresh.
		next, err = k.Client.Activate(cur.Key, k.MachineID)
		fresh = err == nil
	} else {
		var hb *License
		hb, err = k.Client.Heartbeat(cur.Key, k.MachineID)
		if err == nil {
			cp := *cur
			cp.Plan, cp.Kind, cp.Features, cp.Meta, cp.Expires, cp.Secret = hb.Plan, hb.Kind, hb.Features, hb.Meta, hb.Expires, hb.Secret
			next = &cp
		}
	}
	if err == nil {
		next.Key = cur.Key
		next.Offline = false
		next.OfflineUntil = time.Time{}
		changed := cur.Offline || next.Plan != cur.Plan || strings.Join(next.Features, ",") != strings.Join(cur.Features, ",")
		k.mu.Lock()
		if gen != k.gen {
			k.mu.Unlock() // signed out or restarted while we waited on the server
			return
		}
		if fresh {
			k.save(cacheFile{Key: cur.Key, Envelope: next.envelope})
		}
		k.license = next
		k.scheduleLocked()
		k.mu.Unlock()
		if changed && k.opts.OnChange != nil {
			k.opts.OnChange(next)
		}
		return
	}
	var le *LicenseError
	if !errors.As(err, &le) {
		le = &LicenseError{Reason: "offline", Msg: err.Error()}
	}
	if le.IsRefusal() {
		k.revoke(le, cur.Key, gen)
		return
	}
	cached, cerr := k.fromCache(cur.Key)
	if cerr != nil {
		k.revoke(cerr.(*LicenseError), cur.Key, gen)
		return
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if gen != k.gen {
		return
	}
	if !cur.Offline {
		k.license = cached
	}
	k.scheduleLocked()
}

func (k *Keystamp) fromCache(key string) (*License, error) {
	c := k.load()
	if c.Envelope == nil || c.Key != key || k.graceSec == 0 {
		return nil, lerr("offline", "")
	}
	if k.Client.verify(c.Envelope.Data, c.Envelope.Sig) != nil {
		return nil, lerr("offline", "")
	}
	var d reply
	if json.Unmarshal([]byte(c.Envelope.Data), &d) != nil || d.T != "license" || d.Product != k.Client.Product ||
		d.Status != "ok" || d.Hwid != k.MachineID {
		return nil, lerr("offline", "")
	}
	now := time.Now().Unix()
	if d.Ts > now+day {
		return nil, lerr("clock", "")
	}
	if d.Expires != 0 && d.Expires < now {
		return nil, lerr("expired", "")
	}
	until := d.Ts + k.graceSec
	if d.Expires != 0 && d.Expires < until {
		until = d.Expires
	}
	if until < now {
		return nil, lerr("grace_expired", "")
	}
	lic := licenseFrom(&d)
	lic.Key, lic.Offline, lic.OfflineUntil = key, true, time.Unix(until, 0)
	return lic, nil
}

func (k *Keystamp) load() cacheFile {
	var c cacheFile
	b, err := os.ReadFile(k.CacheFile)
	if err == nil {
		_ = json.Unmarshal(b, &c)
	}
	return c
}

func (k *Keystamp) save(c cacheFile) {
	if k.graceSec == 0 {
		c.Envelope = nil
	}
	b, _ := json.Marshal(c)
	_ = os.MkdirAll(k.cacheDir, 0o700)
	f, err := os.OpenFile(k.CacheFile, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	if f.Chmod(0o600) == nil || runtime.GOOS == "windows" { // an existing file keeps its old mode otherwise
		_, _ = f.Write(b)
	}
}

// ---- machine id ---------------------------------------------------------------------------------

func rawMachineID() string {
	run := func(name string, args ...string) string {
		out, err := exec.Command(name, args...).Output()
		if err != nil {
			return ""
		}
		return string(out)
	}
	switch runtime.GOOS {
	case "windows":
		m := regexp.MustCompile(`(?i)MachineGuid\s+REG_SZ\s+(\S+)`).FindStringSubmatch(
			// Full path: a bare "reg" could pick up a reg.exe lying in the current folder.
			run(filepath.Join(os.Getenv("SystemRoot"), "System32", "reg.exe"), "query", `HKLM\SOFTWARE\Microsoft\Cryptography`, "/v", "MachineGuid", "/reg:64"))
		if m != nil {
			return m[1]
		}
	case "darwin":
		m := regexp.MustCompile(`"IOPlatformUUID"\s*=\s*"([^"]+)"`).FindStringSubmatch(run("/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"))
		if m != nil {
			return m[1]
		}
	default:
		for _, f := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
			if b, err := os.ReadFile(f); err == nil && strings.TrimSpace(string(b)) != "" {
				return strings.TrimSpace(string(b))
			}
		}
	}
	return ""
}

// DefaultCacheDir is %LOCALAPPDATA%\<app>, ~/Library/Application Support/<app> or $XDG_CONFIG_HOME/<app>.
func DefaultCacheDir(app string) string {
	home, _ := os.UserHomeDir()
	var base string
	switch runtime.GOOS {
	case "windows":
		base = os.Getenv("LOCALAPPDATA")
		if base == "" {
			base = filepath.Join(home, "AppData", "Local")
		}
	case "darwin":
		base = filepath.Join(home, "Library", "Application Support")
	default:
		base = os.Getenv("XDG_CONFIG_HOME")
		if base == "" {
			base = filepath.Join(home, ".config")
		}
	}
	return filepath.Join(base, app)
}

// MachineID is a stable id for this computer, per product:
// hex(SHA-256("keystamp:" + product + ":" + raw))[:32], the same in every Keystamp SDK.
// If the OS id can't be read, a random id is created once and kept in fallbackDir.
func MachineID(product, fallbackDir string) string {
	raw := rawMachineID()
	if raw == "" {
		if fallbackDir == "" {
			fallbackDir = DefaultCacheDir(product)
		}
		f := filepath.Join(fallbackDir, "machine-id")
		if b, err := os.ReadFile(f); err == nil {
			raw = strings.TrimSpace(string(b))
		}
		if raw == "" {
			b := make([]byte, 16)
			_, _ = rand.Read(b)
			raw = hex.EncodeToString(b)
			_ = os.MkdirAll(fallbackDir, 0o700)
			_ = os.WriteFile(f, []byte(raw), 0o600)
		}
	}
	sum := sha256.Sum256([]byte("keystamp:" + product + ":" + raw))
	return hex.EncodeToString(sum[:])[:32]
}
