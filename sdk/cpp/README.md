# Keystamp C++ SDK

Header-only, C++17: copy `keystamp.hpp` into your project. By default it uses **libcurl** for HTTPS
and **OpenSSL 1.1.1+** for Ed25519 and SHA-256.

- Prefer libsodium? `#define KEYSTAMP_USE_SODIUM` before the include and link `sodium`.
- Have your own HTTP stack (Unreal's `FHttpModule`, WinHTTP, a game engine)? `#define
  KEYSTAMP_NO_CURL` and set `ks.client.transport` to a function that POSTs JSON and returns
  `{status, body}`.

```cpp
#include "keystamp.hpp"

keystamp::Options o;
o.server = "https://licenses.example.com"; o.product = "myapp"; o.publicKey = "BASE64..."; o.appName = "My App";
keystamp::Keystamp ks(o);
keystamp::License lic;
try { lic = ks.check(); }                                   // saved key; works offline for 7 days
catch (const keystamp::LicenseError&) { lic = ks.activate(userTypedKey); } // first run: e.userMessage()
if (lic.has("export")) enableExport();

// every frame / tick:
if (ks.revoked()) { showMessage(ks.revokedReason().userMessage()); quit(); }
// on quit:
ks.close();
```

**Audio plugins:** don't quit when a license is refused, because that closes the customer's host. Start from
the [JUCE example](../../examples/juce), which shows a license screen and stays silent.

Network calls block: call `check()`/`activate()` from a worker thread if your UI can't wait up to
10 seconds. Background re-checks run on their own thread; `onRevoked`/`onChange` callbacks run on
that thread too, so polling `revoked()` from your main loop is usually simpler.

## Moving from Lemon Squeezy

On the first start after the update, activate with the key and the instance id your old version saved. This
computer then takes over its old seat, even when every seat is in use. Keep the old saved data until that
succeeds and the new key is on disk, so the next start can try again.

```cpp
if (ks.savedKey().empty() && old.found) {                   // `old`: what your old version saved
    try {
        lic = ks.activateReplacing(old.licenseKey, old.instanceId);
        if (!ks.savedKey().empty()) deleteOldData();        // empty: the key couldn't be saved
    }
    catch (const keystamp::LicenseError& e) { showMessage(e.userMessage()); }  // keep the old data
}
```

## Building

```bash
cmake -B build && cmake --build build            # builds quickstart + selftest
./build/keystamp_quickstart                     # asks for the key (or set KEYSTAMP_LICENSE_KEY)
```

On Windows, add `-DCMAKE_TOOLCHAIN_FILE=<vcpkg>/scripts/buildsystems/vcpkg.cmake` to the first command; the
programs end up in `build\Debug\`. `cacheDir` and `appName` are UTF-8 on every system.

Getting the dependencies: Windows `vcpkg install curl openssl`; macOS `brew install curl openssl`;
Debian/Ubuntu `sudo apt install libcurl4-openssl-dev libssl-dev`. In CMake, link the `keystamp`
target from this folder's `CMakeLists.txt`, or add the include path and link `CURL::libcurl` and
`OpenSSL::Crypto` yourself.
