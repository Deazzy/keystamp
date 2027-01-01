// Self-check used by test/sdks-test.js (see quickstart/main.go for a readable example):
//
//	go run ./selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>
package main

import (
	"fmt"
	"os"
	"strings"
	"time"

	keystamp "github.com/keystamp/keystamp-go"
)

// oldID stands for the instance id that an app made for Lemon Squeezy saved.
const oldID = "f90ec370-fd83-46a5-8bbd-44a241e78665"

func main() {
	if len(os.Args) == 6 && os.Args[1] == "session" {
		session(os.Args[2], os.Args[3], os.Args[4], os.Args[5])
		return
	}
	if len(os.Args) != 9 {
		fmt.Println("usage: selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>")
		os.Exit(2)
	}
	server, product, pub, key, machine := os.Args[1], os.Args[2], os.Args[3], os.Args[4], os.Args[5]
	c, err := keystamp.New(server, product, pub)
	must(err)
	lic, err := c.Activate(key, machine)
	must(err)
	fmt.Printf("activate ok plan=%s kind=%s export=%v\n", lic.Plan, lic.Kind, lic.HasFeature("export"))
	hb, err := c.Heartbeat(key, machine)
	must(err)
	if lic.Meta["tier"] != "gold" || hb.Meta["tier"] != "gold" {
		fmt.Println("FAIL: signed metadata missing from activate or heartbeat")
		os.Exit(1)
	}
	fmt.Println("heartbeat ok")
	air := machine + "-offline"
	file, err := c.RequestOfflineLicense(key, air)
	must(err)
	_, err = c.VerifyLicenseFile(file, air, time.Now())
	must(err)
	if _, err := c.VerifyLicenseFile(file, "someone-else", time.Now()); err == nil {
		fmt.Println("FAIL: offline file accepted on another machine")
		os.Exit(1)
	}
	if err := c.Deactivate(key, air); err == nil {
		fmt.Println("FAIL: seat released while its offline file is valid")
		os.Exit(1)
	} else if le, ok := err.(*keystamp.LicenseError); !ok || le.Reason != "offline_active" {
		fmt.Println("FAIL: wrong error", err)
		os.Exit(1)
	}
	fmt.Println("offline ok")
	if _, err := c.Activate("NOPE-NOPE", machine); err == nil {
		fmt.Println("FAIL: bad key accepted")
		os.Exit(1)
	} else if le, ok := err.(*keystamp.LicenseError); !ok || le.Reason != "invalid_key" {
		fmt.Println("FAIL: wrong error", err)
		os.Exit(1)
	}
	fmt.Println("invalid key refused")
	tk, err := c.StartTrial(machine + "-trial")
	must(err)
	_, err = c.Activate(tk, machine+"-trial")
	must(err)
	fmt.Println("trial ok")
	must(c.Deactivate(key, machine))
	fmt.Println("deactivate ok")
	bad, _ := keystamp.New(server, product, "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=")
	if _, err := bad.Activate(key, machine); err == nil {
		fmt.Println("FAIL: reply accepted with the wrong public key")
		os.Exit(1)
	}
	fmt.Println("wrong public key rejected")

	// High-level API
	key2, cache := os.Args[6], os.Args[7]
	mid := keystamp.MachineID(product, cache)
	if len(mid) != 32 || mid != keystamp.MachineID(product, cache) {
		fail("machine id not stable")
	}
	opts := keystamp.Options{Server: server, Product: product, PublicKey: pub, CacheDir: cache, NoHeartbeat: true}
	ks, err := keystamp.NewKeystamp(opts)
	must(err)
	l, err := ks.Activate(key2)
	must(err)
	if !l.HasFeature("export") || l.Offline || ks.SavedKey() != key2 {
		fail("activate did not save")
	}
	// This machine is already on the key, so the server has nothing to swap.
	if _, err = ks.ActivateReplacing(key2, oldID); err != nil || ks.SavedKey() != key2 {
		fail(fmt.Sprint("activate replacing: ", err))
	}
	ks2, _ := keystamp.NewKeystamp(opts)
	if l, err = ks2.Check(); err != nil || l.Offline {
		fail("check online")
	}
	dead := opts
	dead.Server = "http://127.0.0.1:1"
	ks3, _ := keystamp.NewKeystamp(dead)
	if l, err = ks3.Check(); err != nil || !l.Offline || !l.HasFeature("export") || !l.OfflineUntil.After(time.Now()) {
		fail(fmt.Sprint("offline grace: ", err))
	}
	dead.NoOfflineGrace = true
	ks4, _ := keystamp.NewKeystamp(dead)
	if _, err = ks4.Check(); err == nil || err.(*keystamp.LicenseError).Reason != "offline" {
		fail("grace off should refuse offline")
	}
	if _, err = ks.Activate("NOPE-NOPE"); err == nil || !strings.Contains(err.Error(), "typos") || ks.SavedKey() != key2 {
		fail(fmt.Sprint("bad key message: ", err))
	}
	fmt.Println("high-level ok")

	// Replies that can't be read count as "couldn't reach the server", so the offline grace applies.
	for _, mode := range []string{"cut", "types", "deep", "utf8"} {
		bad := opts
		bad.Server = os.Args[8] + "/" + mode
		ks5, _ := keystamp.NewKeystamp(bad)
		if l, err = ks5.Check(); err != nil || !l.Offline {
			fail(fmt.Sprint("unreadable reply (", mode, "): ", err))
		}
	}
	fmt.Println("unreadable replies ok")
	past := keystamp.License{Features: []string{"export"}, Expires: time.Now().Unix() - 5}
	if past.HasFeature("export") {
		fail("a feature still counts after the license expired")
	}
	fmt.Println("ALL OK")
}

// session runs one scenario against the scripted server of test/audit-sdk-native-test.js.
func session(name, server, pub, cache string) {
	revoked := make(chan string, 9)
	open := func(edit func(*keystamp.Options)) *keystamp.Keystamp {
		o := keystamp.Options{Server: server, Product: "p", PublicKey: pub, CacheDir: cache, MachineID: "M", OnRevoked: func(e *keystamp.LicenseError) { revoked <- e.Reason }}
		if edit != nil {
			edit(&o)
		}
		ks, err := keystamp.NewKeystamp(o)
		must(err)
		return ks
	}
	reason := func(err error) string {
		if le, ok := err.(*keystamp.LicenseError); ok {
			return le.Reason
		}
		return fmt.Sprint(err)
	}
	expect := func(what, got, want string) {
		if got != want {
			fail(what + ": got '" + got + "', want '" + want + "'")
		}
	}
	quiet := func(o *keystamp.Options) { o.NoHeartbeat = true }
	switch name {
	case "renew", "differs":
		ks := open(nil)
		_, err := ks.Activate("K")
		must(err)
		time.Sleep(6500 * time.Millisecond)
		if len(revoked) > 0 || ks.License() == nil {
			fail("license ended")
		}
		ks.Stop()
	case "upgrade":
		ks := open(nil)
		_, err := ks.Activate("K")
		must(err)
		see := func(after time.Duration, plan string, offline bool) {
			time.Sleep(after)
			if l := ks.License(); l == nil || l.Plan != plan || l.Offline != offline {
				fail(fmt.Sprintf("want plan %s offline=%v, got %+v", plan, offline, l))
			}
		}
		see(4500*time.Millisecond, "max", false) // 3 lost beats
		see(time.Second, "pro", true)            // the 4th: the older saved approval
		see(2*time.Second, "max", false)         // back online
		ks.Stop()
	case "grace0":
		ks := open(func(o *keystamp.Options) { o.NoOfflineGrace = true })
		_, err := ks.Activate("K")
		must(err)
		select {
		case r := <-revoked:
			expect("revoked", r, "offline")
		case <-time.After(20 * time.Second):
			fail("never revoked")
		}
	case "signout":
		ks := open(quiet)
		_, err := ks.Activate("K")
		must(err)
		for _, want := range []string{"offline", "release_limit", "banned"} {
			expect("deactivate", reason(ks.Deactivate()), want)
			saved := "K"
			if want == "banned" {
				saved = ""
			}
			expect("saved key after "+want, ks.SavedKey(), saved)
			if ks.License() != nil {
				fail("license still there after " + want)
			}
		}
	case "late":
		ks := open(nil)
		done := make(chan error, 1)
		go func() { _, err := ks.Activate("K"); done <- err }()
		time.Sleep(500 * time.Millisecond)
		ks.Stop()
		expect("late login", reason(<-done), "not_activated")
		expect("saved key", ks.SavedKey(), "")
		if ks.License() != nil {
			fail("license came back")
		}
	case "badsession":
		ks := open(quiet)
		_, err := ks.Activate("K") // the first try is answered bad_session
		must(err)
		for i := 0; i < 2; i++ { // always bad_session now: the cache must survive it
			l, err := ks.Check()
			must(err)
			if !l.Offline {
				fail("not from the cache")
			}
		}
		_, err = ks.Check()
		expect("then", reason(err), "banned")
		_, err = ks.Check() // no connection
		expect("after the ban", reason(err), "offline")
	case "replacing": // the server checks which logins carry the old id: only the first two
		ks := open(nil)
		_, err := ks.ActivateReplacing(" K\n", oldID) // the first try is answered bad_session
		must(err)
		saved, err := os.ReadFile(ks.CacheFile)
		must(err)
		if strings.Contains(string(saved), oldID) {
			fail("the old id was saved")
		}
		time.Sleep(2500 * time.Millisecond) // the first beat brings a new plan: a background login
		if l := ks.License(); l == nil || l.Plan != "max" {
			fail("no background login")
		}
		ks.Stop()
		_, err = ks.Check()
		must(err)
		_, err = ks.Activate("K")
		must(err)
		_, err = ks.ActivateReplacing("K", "")
		must(err)
	case "shared": // another copy of the app switches to a new key, then signs out, while this one runs on K
		ks, other := open(nil), open(quiet)
		for _, want := range []string{"K2", ""} {
			_, err := ks.Activate("K")
			must(err)
			if want == "" {
				must(other.Deactivate())
			} else {
				_, err = other.Activate(want)
				must(err)
			}
			for i := 0; i < 250 && (ks.License() == nil || ks.License().Plan != "max"); i++ {
				time.Sleep(20 * time.Millisecond)
			}
			if l := ks.License(); l == nil || l.Plan != "max" {
				fail("no new login")
			}
			expect("saved key after a background login", ks.SavedKey(), want)
			select {
			case r := <-revoked:
				expect("revoked", r, "banned")
			case <-time.After(5 * time.Second):
				fail("never revoked")
			}
			expect("saved key after a refusal", ks.SavedKey(), want)
		}
	case "kid":
		c, err := keystamp.New(server, "p", pub)
		must(err)
		_, err = c.Heartbeat(" K\n", "M")
		must(err)
		_, err = c.Heartbeat("K", "M") // answered for another key
		expect("another key", reason(err), "replay")
	case "lock": // another copy of the app holds the lock and switches to a new key while this one saves K
		ks := open(quiet)
		_, err := ks.Activate("K")
		must(err)
		lock := ks.CacheFile + ".lock"
		must(os.WriteFile(ks.CacheFile, []byte(`{"key":"K"}`), 0o600))
		must(os.WriteFile(lock, nil, 0o600))
		done := make(chan error, 1)
		go func() { _, err := ks.Check(); done <- err }()
		time.Sleep(300 * time.Millisecond)
		b, _ := os.ReadFile(ks.CacheFile)
		expect("file while locked", string(b), `{"key":"K"}`)
		expect("checks done while locked", fmt.Sprint(len(done)), "0")
		must(os.WriteFile(ks.CacheFile, []byte(`{"key":"K2"}`), 0o600))
		must(os.Remove(lock))
		must(<-done)
		expect("saved key after the other copy switched", ks.SavedKey(), "K2")
		must(os.WriteFile(lock, nil, 0o600)) // left by a crash
		time.Sleep(7 * time.Second)
		_, err = ks.Check()
		must(err)
		if _, err = os.Stat(lock); err == nil {
			fail("an old lock file stays")
		}
	case "atomic":
		ks, other := open(quiet), open(quiet)
		_, err := ks.Activate("K")
		must(err)
		done := make(chan bool)
		go func() {
			for i := 0; i < 100; i++ {
				_, _ = ks.Activate("K")
			}
			close(done)
		}()
		for run := true; run; {
			select {
			case <-done:
				run = false
			default:
				expect("saved key while saving", other.SavedKey(), "K")
			}
		}
	default:
		fail("unknown scenario")
	}
	fmt.Println("ALL OK")
}

func fail(msg string) {
	fmt.Println("FAIL:", msg)
	os.Exit(1)
}

func must(err error) {
	if err != nil {
		fmt.Println("FAIL:", err)
		os.Exit(1)
	}
}
