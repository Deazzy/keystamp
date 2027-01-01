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
	"syscall"
	"time"
)

const day = 86400

// maxMissed is how many lost beats in a row a running session survives when it has no offline cache.
const maxMissed = 3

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
	gen      uint64
	pending  []*login // logins waiting on the server, oldest first
	inUse    string   // the key whose seat this app is using
	lastFull int64    // when the last full login succeeded
	cached   bool     // that login's reply is on disk and still describes the license
	reLogin  string   // the heartbeat values that last caused a full login
	missed   int
}

// login is one Activate, Check, StartTrial or full re-check waiting on the server. Guarded by mu.
type login struct {
	key                string
	dropped, signedOut bool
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
// If Stop, Close or Deactivate is called while it waits, it returns not_activated and saves nothing.
func (k *Keystamp) Activate(key string) (*License, error) {
	return k.ActivateReplacing(key, "")
}

// ActivateReplacing is Activate for a customer whose old version was activated through the Lemon
// Squeezy style addresses: replaces is the instance id it saved, and this machine takes over its seat.
// The id is used for this call only. Keep the old saved data until this succeeds.
func (k *Keystamp) ActivateReplacing(key, replaces string) (*License, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, lerr("no_key", "")
	}
	return k.login(k.begin(key), replaces, false)
}

// Check re-checks the saved key. If the server can't be reached, the last signed reply on disk is
// accepted for OfflineGraceDays after it was issued.
func (k *Keystamp) Check() (*License, error) {
	key := k.SavedKey()
	if key == "" {
		return nil, lerr("no_key", "")
	}
	return k.login(k.begin(key), "", true)
}

// StartTrial starts (or resumes) this machine's free trial and activates it.
func (k *Keystamp) StartTrial() (*License, error) {
	l := k.begin("")
	tk, err := k.Client.StartTrial(k.MachineID)
	k.mu.Lock()
	l.key = tk
	if err == nil && l.dropped {
		err = lerr("not_activated", "")
	}
	if err != nil {
		k.endLocked(l)
	}
	k.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return k.login(l, "", false)
}

// Deactivate signs out: gives this machine's seat back and forgets the key. If the seat could not be
// handed back (no connection, release_limit, offline_active) it returns the error and the key stays
// saved, so calling it again later can still free the seat. The license ends either way.
func (k *Keystamp) Deactivate() error {
	key := k.SavedKey()
	k.mu.Lock()
	for _, l := range k.pending {
		l.signedOut = true
	}
	k.stopLocked()
	k.inUse = ""
	k.mu.Unlock()
	var err error
	if key != "" {
		err = k.Client.Deactivate(key, k.MachineID)
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.inUse == "" { // else a new Activate finished while we waited: leave it alone
		if err == nil || !seatStillHeld(err) {
			k.saveOver(key, cacheFile{}) // not a key another copy switched to
		}
		k.license = nil
	}
	return err
}

// seatStillHeld: after this sign-out error the server still counts this machine, so the key must be kept.
func seatStillHeld(err error) bool {
	var le *LicenseError
	if !errors.As(err, &le) || !le.IsRefusal() {
		return true
	}
	switch le.Reason {
	case "release_limit", "offline_active", "bad_signature", "replay":
		return true
	}
	return false
}

// Close stops background checks; floating licenses give their "running now" slot back.
func (k *Keystamp) Close() {
	k.mu.Lock()
	k.stopLocked()
	k.inUse = ""
	lic := k.license
	k.mu.Unlock()
	if lic != nil && lic.Concurrent > 0 && !lic.Offline {
		_ = k.Client.Deactivate(lic.Key, k.MachineID)
	}
}

// Stop stops the background re-checks. An Activate, Check or StartTrial still waiting on the server
// returns not_activated instead of saving its result.
func (k *Keystamp) Stop() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.stopLocked()
}

func (k *Keystamp) stopLocked() {
	for _, l := range k.pending {
		l.dropped = true
	}
	k.cancelTimerLocked()
}

func (k *Keystamp) cancelTimerLocked() {
	k.gen++
	if k.timer != nil {
		k.timer.Stop()
		k.timer = nil
	}
}

func (k *Keystamp) begin(key string) *login {
	k.mu.Lock()
	defer k.mu.Unlock()
	l := &login{key: key}
	k.pending = append(k.pending, l)
	return l
}

func (k *Keystamp) endLocked(l *login) {
	for i, p := range k.pending {
		if p == l {
			k.pending = append(k.pending[:i:i], k.pending[i+1:]...)
			return
		}
	}
}

func (k *Keystamp) login(l *login, replaces string, offlineOK bool) (*License, error) {
	lic, err := k.Client.ActivateReplacing(l.key, k.MachineID, replaces)
	if err == nil {
		lic.Key = l.key
		if !k.finish(l, lic, func() { k.saveLoginLocked(lic, !offlineOK); k.useLocked(lic) }) {
			return nil, lerr("not_activated", "")
		}
		return lic, nil
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	k.endLocked(l)
	var le *LicenseError
	if !errors.As(err, &le) {
		return nil, err
	}
	if le.IsRefusal() {
		k.saveOver(l.key, cacheFile{Key: l.key}) // no offline grace for a refused key
		return nil, err
	}
	if l.dropped {
		return nil, lerr("not_activated", "")
	}
	if !offlineOK {
		return nil, err
	}
	cached, cerr := k.fromCache(l.key)
	if cerr != nil {
		return nil, cerr
	}
	return k.useLocked(cached), nil
}

// finish ends a successful login: it runs use with mu held, or returns false if the login was dropped
// while it waited. A dropped login's seat is given back when nothing here uses it: always after a
// sign-out, otherwise only a floating slot (releasing a node-locked seat counts against the
// customer's limited moves).
func (k *Keystamp) finish(l *login, lic *License, use func()) bool {
	k.mu.Lock()
	for _, p := range k.pending {
		if p == l || l.dropped {
			break
		}
		if p.key != l.key {
			p.dropped = true // an older login for another key lost the race
		}
	}
	k.endLocked(l)
	if !l.dropped {
		use()
		k.mu.Unlock()
		return true
	}
	used := k.inUse == l.key
	for _, p := range k.pending {
		used = used || (!p.dropped && p.key == l.key)
	}
	giveBack := !used && (l.signedOut || lic.Concurrent > 0)
	k.mu.Unlock()
	if giveBack {
		_ = k.Client.Deactivate(l.key, k.MachineID)
	}
	return false
}

// saveLoginLocked needs k.mu held. entered: a key the user just typed, or a new trial. A re-check must
// not undo what another copy of the app did meanwhile: switch to a new key, or sign out.
func (k *Keystamp) saveLoginLocked(lic *License, entered bool) {
	k.lastFull = time.Now().Unix()
	c := cacheFile{Key: lic.Key, Envelope: lic.envelope}
	if entered {
		k.cached = k.save(c)
	} else {
		k.cached = k.saveOver(lic.Key, c)
	}
	k.cached = k.cached && k.graceSec > 0
}

// useLocked needs k.mu held.
func (k *Keystamp) useLocked(lic *License) *License {
	k.license, k.inUse, k.missed, k.reLogin = lic, lic.Key, 0, ""
	if !k.opts.NoHeartbeat {
		k.scheduleLocked()
	}
	return lic
}

// scheduleLocked needs k.mu held.
func (k *Keystamp) scheduleLocked() {
	k.cancelTimerLocked()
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

// signedValues is what a renewal, upgrade or downgrade changes.
func signedValues(l *License) string {
	b, _ := json.Marshal([]any{l.Expires, l.Plan, l.Kind, strings.Join(l.Features, "\n")})
	return string(b)
}

func (k *Keystamp) tick(gen uint64) {
	k.mu.Lock()
	cur, reLogin := k.license, k.reLogin
	if cur == nil || gen != k.gen {
		k.mu.Unlock()
		return
	}
	age := time.Now().Unix() - k.lastFull
	k.mu.Unlock()

	// Offline start, or the last full login is a day old: do one, so the cache stays fresh.
	full := cur.Offline || age > day || age < -day
	var next *License
	var err error
	if !full {
		var hb *License
		if hb, err = k.Client.Heartbeat(cur.Key, k.MachineID); err == nil {
			cp := *cur
			cp.Plan, cp.Kind, cp.Features, cp.Meta, cp.Expires, cp.Secret, cp.Epoch = hb.Plan, hb.Kind, hb.Features, hb.Meta, hb.Expires, hb.Secret, hb.Epoch
			next = &cp
			// Renewed, upgraded or downgraded: the cached reply is out of date, so replace it now.
			if v := signedValues(next); v != signedValues(cur) && v != reLogin {
				full, reLogin = true, v
			}
		}
	}
	changed := false
	adopt := func() { // needs k.mu held
		changed = cur.Offline || next.Plan != cur.Plan || strings.Join(next.Features, ",") != strings.Join(cur.Features, ",")
		k.license, k.missed, k.reLogin = next, 0, reLogin
		k.scheduleLocked()
	}
	if full {
		l := k.begin(cur.Key)
		lic, ferr := k.Client.Activate(cur.Key, k.MachineID)
		if ferr == nil {
			lic.Key = cur.Key
			ok := false
			k.finish(l, lic, func() {
				if ok = gen == k.gen; ok { // else signed out or restarted while we waited on the server
					next = lic
					k.saveLoginLocked(lic, false)
					adopt()
				}
			})
			if ok && changed && k.opts.OnChange != nil {
				k.opts.OnChange(next)
			}
			return
		}
		k.mu.Lock()
		k.endLocked(l)
		k.mu.Unlock()
		if next == nil || isRefusal(ferr) {
			err = ferr
		}
	}

	k.mu.Lock()
	if gen != k.gen {
		k.mu.Unlock()
		return
	}
	if err == nil {
		if full { // the heartbeat got through but the login didn't: the cache is out of date, retry next beat
			k.lastFull, k.cached = 0, false
		}
		adopt()
		k.mu.Unlock()
		if changed && k.opts.OnChange != nil {
			k.opts.OnChange(next)
		}
		return
	}
	if isRefusal(err) {
		k.saveOver(cur.Key, cacheFile{Key: cur.Key}) // no offline grace for a refused key
	} else {
		// With no up-to-date approval on disk (grace off, unwritable folder, terms just changed), a
		// brief outage is still tolerated.
		k.missed++
		if cur.Offline || k.cached || k.missed > maxMissed {
			var cached *License
			cached, err = k.fromCache(cur.Key)
			if err == nil && !cur.Offline {
				k.license = cached
			}
		} else {
			err = nil
		}
		if err == nil {
			k.scheduleLocked()
			k.mu.Unlock()
			return
		}
	}
	k.license, k.inUse = nil, ""
	k.gen++
	k.mu.Unlock()
	if k.opts.OnRevoked != nil {
		k.opts.OnRevoked(err.(*LicenseError))
	}
}

func isRefusal(err error) bool {
	var le *LicenseError
	return errors.As(err, &le) && le.IsRefusal()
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
	for tries := 0; ; tries++ {
		var c cacheFile
		b, err := os.ReadFile(k.CacheFile)
		if err == nil {
			err = json.Unmarshal(b, &c)
		}
		// Windows locks the file for a moment while another copy of the app replaces it.
		if err == nil || errors.Is(err, os.ErrNotExist) || runtime.GOOS != "windows" || tries == 4 {
			return c
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (k *Keystamp) save(c cacheFile) bool {
	defer k.lockFile()()
	return k.write(c)
}

// saveOver saves c only while key is still the saved one. Look and write are one step: a copy of the app
// that saves another key meanwhile waits for the lock file, or we do.
func (k *Keystamp) saveOver(key string, c cacheFile) bool {
	defer k.lockFile()()
	return k.SavedKey() == key && k.write(c)
}

// lockFile waits for the lock at most a second, then goes on without it. Returns how to release it.
// shortcut: two copies clearing the same crashed lock at the same instant can both get in; use a system file lock if that ever matters
func (k *Keystamp) lockFile() func() {
	lock := k.CacheFile + ".lock"
	_ = os.MkdirAll(k.cacheDir, 0o700)
	for waits, odd := 0, 0; waits < 50 && odd < 5; waits++ {
		if f, err := os.OpenFile(lock, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600); err == nil {
			_ = f.Close()
			return func() { _ = os.Remove(lock) }
		}
		if st, err := os.Stat(lock); err != nil {
			odd++ // just released, or this folder takes no new files
		} else {
			odd = 0
			if time.Since(st.ModTime()).Abs() > 5*time.Second {
				_ = os.Remove(lock) // left by a crash
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	return func() {}
}

// write writes a new file and renames it over the old one, so a full disk or a crash halfway can't lose
// the saved key, and another copy of the app never reads half a file. Reports whether c is on disk.
func (k *Keystamp) write(c cacheFile) bool {
	if k.graceSec == 0 {
		c.Envelope = nil
	}
	b, _ := json.Marshal(c)
	_ = os.MkdirAll(k.cacheDir, 0o700)
	f, err := os.CreateTemp(k.cacheDir, filepath.Base(k.CacheFile)+".tmp*") // owner-only (0600)
	if err == nil {
		if err = writeAll(f, b); err == nil {
			err = os.Rename(f.Name(), k.CacheFile)
			// Windows refuses while another program has the file open, usually only for a moment.
			for i := 0; i < 4 && err != nil && runtime.GOOS == "windows"; i++ {
				time.Sleep(20 * time.Millisecond)
				err = os.Rename(f.Name(), k.CacheFile)
			}
		}
		if err == nil {
			return true
		}
		_ = os.Remove(f.Name())
	}
	// The file is held open (Windows), or only the file is writable, not its folder: overwrite it in
	// place. Removing an approval or a key must also work when the disk is full.
	const sharingViolation = syscall.Errno(32) // Windows: another program has the file open
	if c.Envelope != nil && !errors.Is(err, os.ErrPermission) && !errors.Is(err, sharingViolation) {
		return false
	}
	if f, err = os.OpenFile(k.CacheFile, os.O_WRONLY, 0); err != nil {
		return false
	}
	if f.Chmod(0o600) != nil && runtime.GOOS != "windows" {
		_ = f.Close()
		return false
	}
	return writeAll(f, b) == nil
}

// writeAll makes b the whole content of f and closes it.
func writeAll(f *os.File, b []byte) error {
	_, err := f.Write(b)
	if err == nil {
		err = f.Truncate(int64(len(b)))
	}
	_ = f.Sync()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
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
			raw = hex.EncodeToString(randomBytes(16))
			_ = os.MkdirAll(fallbackDir, 0o700)
			_ = os.WriteFile(f, []byte(raw), 0o600)
		}
	}
	sum := sha256.Sum256([]byte("keystamp:" + product + ":" + raw))
	return hex.EncodeToString(sum[:])[:32]
}
