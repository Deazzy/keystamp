# Keystamp Go SDK

Standard library only. Copy this folder into your module, or point at it with a `replace`
directive (`replace github.com/keystamp/keystamp-go => ../path/to/sdk/go`).

```go
ks, err := keystamp.NewKeystamp(keystamp.Options{
	Server: "https://licenses.example.com", Product: "myapp", PublicKey: "BASE64...", AppName: "My App",
	OnRevoked: func(e *keystamp.LicenseError) { quit(e.UserMessage()) }, // background goroutine
})
lic, err := ks.Check()                  // the key saved last time; works offline for 7 days
if err != nil {
	lic, err = ks.Activate(userTypedKey) // first run; err.(*keystamp.LicenseError).UserMessage()
}
if lic.HasFeature("export") { /* ... */ }
defer ks.Close()
```

Options: `OfflineGraceDays` (default 7), `NoOfflineGrace`, `NoHeartbeat`, `CacheDir`, `MachineID`,
`OnChange`, `Timeout`. Other calls: `ks.StartTrial()`, `ks.Deactivate()`, `ks.SavedKey()`,
`ks.License()`.

Moving from Lemon Squeezy: on the first start after the update, pass the key and the instance id your
old version saved. This computer takes over that activation's seat instead of needing a second one.

```go
lic, err := ks.Check()
if ks.SavedKey() == "" && old.Key != "" { // old: what your Lemon Squeezy version saved
	lic, err = ks.ActivateReplacing(old.Key, old.InstanceID)
	if err == nil && ks.SavedKey() != "" {
		deleteOldLicenseData() // only now: after an error, the next start tries again
	}
}
```

`go run ./quickstart` (it asks for the key, or reads `KEYSTAMP_LICENSE_KEY`) runs a complete example (`npm run snippet -- --lang go` fills in your
details). The low-level `Client` (offline license files) is in `keystamp.go`; `selftest/` exercises
every call.
