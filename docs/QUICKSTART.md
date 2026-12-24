# Add licensing to your app in 5 minutes

This page takes you from nothing to "my app refuses to run without a valid key" in about five
minutes. You need Node 20+ for the server, plus the toolchain for whichever language your app is
written in.

| Your app is written in | SDK | What you copy into your project |
|---|---|---|
| JavaScript / TypeScript (Node, Electron) | [sdk/js](../sdk/js) | `index.js` (+ `index.d.ts`) |
| Python | [sdk/python](../sdk/python) | `keystamp.py`, then `pip install cryptography` |
| Go | [sdk/go](../sdk/go) | the `sdk/go` folder |
| C# (.NET 6+, WPF, WinForms, Unity) | [sdk/csharp](../sdk/csharp) | `Keystamp.cs` (one file, no packages) |
| C++ (native apps, Unreal, custom engines) | [sdk/cpp](../sdk/cpp) | `keystamp.hpp` (header-only; libcurl + OpenSSL) |
| Anything else | [PROTOCOL.md](PROTOCOL.md) | about 150 lines of code in your language |

## 1. Start a server and make a key (2 minutes)

```bash
npm install
npm run admin -- product create myapp --name "My App"
npm run admin -- policy create pro --product myapp --kind subscription --days 365 --seats 2 --features export
npm run admin -- policy create trial --product myapp --kind trial --days 14
npm run admin -- mint --product myapp --policy pro      # prints a key like MYAPP-XXXXX-XXXXX-XXXXX-XXXXX
npm start                                               # the license server, on http://localhost:8787
```

## 2. Get code with your details already filled in (30 seconds)

```bash
npm run snippet -- --lang js --product myapp            # or python, go, csharp, cpp, unity
```

This prints a small, complete program with your server address, product id and **public key**
already pasted in. Save it next to the SDK file, run it, and paste the key from step 1 when it asks:

```bash
npm run snippet -- --lang js --product myapp --out sdk/js/myapp.js
node sdk/js/myapp.js     # License key: MYAPP-...  ->  Licensed: pro (subscription) / Export is unlocked.
node sdk/js/myapp.js     # the key was remembered: no need to type it again
```

Before you ship, add `--server https://your-public-address` (see [DEPLOY.md](../DEPLOY.md)).

## 3. Put it in your app (2 minutes)

Every SDK has the same shape. You make one `Keystamp` object when the app starts and call:

| Call | When |
|---|---|
| `check()` | Every start. Re-checks the key saved last time. Works offline for 7 days. |
| `activate(key)` | The user typed a key (first run, or a new key). Checks it and remembers it. |
| `startTrial()` | The user clicked "Try it free". One trial per computer. |
| `license.has("feature")` | Turn features on or off. |
| `on revoked` | The key was banned, expired, or the app has been offline too long. Lock or quit. |
| `close()` | When the app quits. Frees a "running now" slot for floating licenses. |
| `deactivate()` | A "Sign out / move license to another computer" button. |

### JavaScript (Node, Electron)

```js
const { Keystamp, LicenseError } = require('./keystamp'); // sdk/js/index.js, copied in as keystamp.js
const ks = new Keystamp({ server: SERVER, product: 'myapp', publicKey: PUBLIC_KEY, appName: 'My App' });

let lic;
try { lic = await ks.check(); }                                  // saved key, works offline
catch (e) { lic = await ks.activate(await askUserForKey()); }    // first run (show e.userMessage if this throws)
if (lic.has('export')) enableExport();
ks.on('revoked', (e) => { alert(e.userMessage); app.quit(); });
app.on('before-quit', () => ks.close());
```

### Python

```python
from keystamp import Keystamp, LicenseError
ks = Keystamp(SERVER, "myapp", PUBLIC_KEY, app_name="My App", on_revoked=lambda e: quit_app(e.user_message))
try:
    lic = ks.check()
except LicenseError:
    lic = ks.activate(ask_user_for_key())    # raises LicenseError; show e.user_message
if lic.has("export"):
    enable_export()
```

### Go

```go
ks, _ := keystamp.NewKeystamp(keystamp.Options{Server: SERVER, Product: "myapp", PublicKey: PUBLIC_KEY,
	AppName: "My App", OnRevoked: func(e *keystamp.LicenseError) { quit(e.UserMessage()) }})
lic, err := ks.Check()
if err != nil {
	lic, err = ks.Activate(askUserForKey()) // err.(*keystamp.LicenseError).UserMessage()
}
defer ks.Close()
```

### C# (.NET, WPF, WinForms)

```csharp
var ks = new KeystampClient(new Options { Server = SERVER, Product = "myapp", PublicKey = PUBLIC_KEY, AppName = "My App" });
ks.Revoked += e => { MessageBox.Show(e.UserMessage); Application.Exit(); }; // raised on the UI thread
License lic;
try { lic = await ks.CheckAsync(); }
catch (LicenseException) { lic = await ks.ActivateAsync(AskUserForKey()); }
if (lic.Has("export")) EnableExport();
```

### Unity

`npm run snippet -- --lang unity` gives you [LicenseGate.cs](../examples/unity/LicenseGate.cs), a
MonoBehaviour with a locked panel, a key field, and Activate / Free trial buttons. Copy it and
`sdk/csharp/Keystamp.cs` into `Assets/Scripts/`, then wire up the three UI fields. Events arrive on
Unity's main thread.

### C++

```cpp
#include "keystamp.hpp"
keystamp::Options o; o.server = SERVER; o.product = "myapp"; o.publicKey = PUBLIC_KEY; o.appName = "My App";
keystamp::Keystamp ks(o);
keystamp::License lic;
try { lic = ks.check(); }
catch (const keystamp::LicenseError&) { lic = ks.activate(askUserForKey()); } // e.userMessage()
// in your main loop:
if (ks.revoked()) { showMessage(ks.revokedReason().userMessage()); quit(); }
```

## What the SDK does for you

You don't have to write any of this yourself:

| | Default | Change it with |
|---|---|---|
| **Machine id** | Read from the OS (Windows MachineGuid, macOS hardware UUID, Linux machine-id), hashed with your product id. Same value in every SDK. | `machineId` option |
| **Remembering the key** | Saved in the user's app data folder (`%LOCALAPPDATA%\My App`, `~/Library/Application Support/My App`, `~/.config/My App`). | `cacheDir` option |
| **Offline grace** | If the server can't be reached, the last signed approval is accepted for **7 days** after it was issued. A banned or expired key never gets grace. | `offlineGraceDays` (0 turns it off) |
| **Background re-checks** | Every 3 minutes (the server's `hb_interval`). A ban takes effect mid-session. Wi-Fi blips are covered by the offline grace. Once a day it does a full re-check so the offline grace stays fresh. | `heartbeat: false` |
| **Signature checks** | Every reply must be signed by your product's key and answer this exact request, so fake servers, proxies and replayed old answers are refused. | can't be turned off |
| **Customer-friendly errors** | Every error has a `reason` code for your code and a `userMessage` sentence for your customer. | `explain(reason)` |

## Errors

Show `userMessage` to your customer. Use `reason` if you want to react in code.

| reason | What happened | What your app should do |
|---|---|---|
| `no_key` | No key saved yet (first run) | Ask for a key, or offer a trial |
| `invalid_key` | Typo, or a key for another product | Ask again |
| `expired` | Subscription or trial ended | Link to your store |
| `banned` | You disabled the key (refund, abuse) | Lock |
| `hwid_mismatch` | 1-machine key already used on another computer | Point to the customer portal or support |
| `seat_limit` | Key is on its maximum number of computers | Point to the customer portal (`/portal`) to free one |
| `concurrent_limit` | Floating key: too many computers running right now | Try again later |
| `not_activated` | This computer's seat was released | Call `activate(key)` again |
| `release_limit` | Moved between computers too often this month (3 releases in 30 days) | Try later, or contact you |
| `offline_active` | The seat can't be released while its offline license file is valid | Wait until the file expires |
| `offline_not_allowed` | The key has no offline days, or is a floating key | Stay online |
| `ip_limit` | Key used from more internet addresses than it allows | Contact you |
| `blocked` | You put this machine or address on the blocklist | Lock |
| `no_trial` | The product has no trial policy | Hide the trial button |
| `trial_limit` | Too many new trials from this internet address today | Try tomorrow, or buy |
| `offline` | Can't reach the server and no usable offline grace | Ask them to connect |
| `grace_expired` | Offline for longer than `offlineGraceDays` | Ask them to connect |
| `clock` | The computer's date is far behind | Ask them to fix the date |
| `bad_signature` | The reply wasn't signed by your server (wrong public key, or interception) | Check the public key you built in |
| `locked` | You paused the product with `admin product lock` | Try again later |
| `rate_limited` | Too many attempts | Try again in a minute |

`isRefusal` (`is_refusal`, `IsRefusal()`) tells the two kinds apart: `true` means the server said no;
`false` means it couldn't be reached.

## Before you ship

- Build the **public** key into the app (the snippet does this). Never ship anything from `keys/`.
- Point `server` at your real HTTPS address, not `localhost`.
- Test the unhappy paths: a wrong key, a banned key (`npm run admin -- ban <key>`), and starting
  the app with Wi-Fi off.
- Floating licenses: call `close()` when the app quits, so the seat frees immediately instead of
  after a few missed check-ins.
- Offline grace keeps the last signed approval (including the product secret used for sealed blobs)
  in the user's app data folder. If you rely on `admin seal` to protect something valuable, set
  `offlineGraceDays: 0` or use [offline license files](PROTOCOL.md#offline-license-files) instead.
