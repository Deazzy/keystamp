# JUCE plugin example

A small audio plugin (VST3, AU and standalone) that is licensed with Keystamp. Without a valid license
it shows only a license screen, and stays silent. It never closes the host, never freezes it, and always
saves the customer's settings. To offer a free trial, set `freeTrial` in `Source/LicenseSettings.cpp`.

<img src="screen.gif" width="560" alt="A wrong key is refused. The right key opens the plugin.">

## Try it

You need CMake 3.22+, a C++17 compiler and [a Keystamp server](../../README.md). The first build
downloads JUCE and libsodium, and takes a few minutes. On Linux, first install
[the packages JUCE needs](https://github.com/juce-framework/JUCE/blob/master/docs/Linux%20Dependencies.md).

```bash
npm run admin -- product create myplugin           # on the server; `product pubkey myplugin` prints the public key
npm run admin -- mint --product myplugin --seats 3

cmake -S examples/juce -B build -DCMAKE_BUILD_TYPE=Release \
  -DKEYSTAMP_SERVER=https://licenses.example.com -DKEYSTAMP_PRODUCT=myplugin -DKEYSTAMP_PUBLIC_KEY=BASE64...
cmake --build build --config Release
```

The plugin is in `build/KeystampExample_artefacts/Release`. The standalone version needs no host.
Already have JUCE 8 or 9? Add `-DKEYSTAMP_JUCE_PATH=/path/to/JUCE`.

## Put it in your own plugin

1. Copy `Source/PluginLicense.h`, `Source/PluginLicense.cpp` and [`sdk/cpp/keystamp.hpp`](../../sdk/cpp/keystamp.hpp).
2. Copy the libsodium part of `CMakeLists.txt`, and link `sodium`. It is built into your plugin, so
   customers install nothing extra. JUCE makes the network calls. On Linux it needs the system's libcurl
   for HTTPS, so set `NEEDS_CURL TRUE` in `juce_add_plugin` and don't set `JUCE_USE_CURL=0`.
3. Write your own `getLicenseSettings()`, as in `Source/LicenseSettings.cpp`.
4. In your processor, add `juce::SharedResourcePointer<PluginLicense> license;` and ask `license->isLocked()`
   in `processBlock`. It is one atomic read, safe on the audio thread. `Source/LicenseGate.h`
   fades the sound out.
5. Show `LicenseScreen` from `Source/PluginEditor.cpp` over your window while it is locked, or draw your own.

## Moving from Lemon Squeezy or another service

Fill in `oldSavedKey` in `LicenseSettings.cpp`, so that it returns the key your older versions saved.
Customers who install the update are then activated without typing anything. Import their keys into
Keystamp first.

From Lemon Squeezy, also fill in `oldInstanceId` with the instance id they saved. Their activated computers are
imported too and hold a seat. With the id, the computer takes over its own seat. Without it, a full key is refused.

## What it does in a studio

| Situation | What happens |
|---|---|
| No license, or a trial that is over | The license screen, and silence |
| The project opens and is exported at once | Full sound while the first check is running, for up to a minute |
| Fifty copies in one session | One check for all of them (one per process, in a host that runs plugins separately) |
| No internet | A computer that was checked before keeps working for 30 days (`offlineDays`) |
| The license ends while the host is open | A message. The sound stays complete until the plugin is loaded again |
| The server doesn't answer when the plugin is removed | The call is cancelled, so the host doesn't wait. On Linux that can take a second |
| A mistyped second key | A message. The working license stays |

A determined person can still remove the check from a plugin on their own computer. Keystamp stops
fake servers, replayed answers and shared keys.

## Tests

`test/run.js` runs the real plugin code through these situations against a real server:

```bash
cmake -S examples/juce -B build -DCMAKE_BUILD_TYPE=Release -DKEYSTAMP_EXAMPLE_TESTS=ON
cmake --build build --config Release --target KeystampExampleTest
node examples/juce/test/run.js build
```

GitHub also runs them on Windows, macOS and Linux, and checks the VST3 with
[pluginval](https://github.com/Tracktion/pluginval) at its strictest level. Before you sell a plugin, try it
in the hosts your customers use as well.

JUCE has [its own license](https://juce.com/get-juce): AGPLv3, or a JUCE licence for closed-source plugins.
