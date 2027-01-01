# Keystamp C# SDK

One file, no NuGet packages: copy `Keystamp.cs` into your project. Works with .NET 6+, .NET
Framework 4.7.2+ and Unity 2021.2+ (it compiles against .NET Standard 2.1). Ed25519 verification
is built in, because .NET has none of its own.

```csharp
using Keystamp;

var ks = new KeystampClient(new Options {
    Server = "https://licenses.example.com", Product = "myapp", PublicKey = "BASE64...", AppName = "My App" });
ks.Revoked += e => { ShowMessage(e.UserMessage); Quit(); };  // raised on the thread that created ks
License lic;
try { lic = await ks.CheckAsync(); }                          // saved key; works offline for 7 days
catch (LicenseException) { lic = await ks.ActivateAsync(userTypedKey); } // first run: show e.UserMessage
if (lic.Has("export")) EnableExport();
// on quit:
await ks.CloseAsync();
```

Options: `OfflineGraceDays` (default 7, 0 = off), `Heartbeat` (default true), `CacheDir`,
`MachineId`, `Timeout`. Other calls: `StartTrialAsync()`, `DeactivateAsync()`, `SavedKey`,
`License`, and the `Changed` event.

**Moving from Lemon Squeezy:** on the first start after the update, pass the key and the instance id your
old version saved. This computer then takes over its old seat instead of needing a second one. Keep
the old saved data until the call succeeds and the new key is on disk, so the next start can try again.

```csharp
// oldKey, oldInstanceId and DeleteOldLicenseData() are your old version's own storage.
if (ks.SavedKey == null && oldKey != null)
{
    lic = await ks.ActivateReplacingAsync(oldKey, oldInstanceId); // throws LicenseException: keep the old data
    if (ks.SavedKey != null) DeleteOldLicenseData();              // null: the key couldn't be saved
}
```

**Unity:** use [examples/unity/LicenseGate.cs](../../examples/unity/LicenseGate.cs) (`npm run snippet
-- --lang unity`). Events arrive on the main thread. WebGL is not supported: the
SDK needs threads. `ks.Client.Transport` can be replaced with your own HTTP stack, but it is called
from background threads, so it can't use `UnityWebRequest`. IL2CPP builds need `MachineId` set (the
example does it).

`dotnet run --project quickstart` (it asks for the key, or reads `KEYSTAMP_LICENSE_KEY`) runs a complete example; `selftest/` checks the Ed25519
code against the RFC 8032 test vectors and a live server.
