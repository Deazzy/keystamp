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

func main() {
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
