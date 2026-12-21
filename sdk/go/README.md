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

`go run ./quickstart` (it asks for the key, or reads `KEYSTAMP_LICENSE_KEY`) runs a complete example (`npm run snippet -- --lang go` fills in your
details). The low-level `Client` (offline license files) is in `keystamp.go`; `selftest/` exercises
every call.
