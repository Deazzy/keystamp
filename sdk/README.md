# Keystamp client SDKs

Start with **[docs/QUICKSTART.md](../docs/QUICKSTART.md)**: a working license check in about five
minutes. `npm run snippet -- --lang <language>` prints a ready-to-run program with your server
address and public key filled in.

| Language | Folder | Install | Tested by `npm test` when |
|---|---|---|---|
| JavaScript / TypeScript (Node 18+, Electron) | [js](js) | copy `index.js` + `index.d.ts`, or `npm install ./sdk/js` | always |
| Python 3.8+ | [python](python) | copy `keystamp.py`; `pip install cryptography` | `python` + `cryptography` are installed |
| Go 1.21+ | [go](go) | copy the folder, or `replace` it in `go.mod` | `go` is installed |
| C# (.NET 6+, .NET Framework 4.7.2+, Unity 2021.2+) | [csharp](csharp) | copy `Keystamp.cs` | `dotnet` is installed |
| C++17 (native apps, Unreal, custom engines) | [cpp](cpp) | copy `keystamp.hpp`; link libcurl + OpenSSL | a C++ compiler with libcurl and OpenSSL headers is installed |
| Unity drop-in | [../examples/unity](../examples/unity) | `LicenseGate.cs` + `Keystamp.cs` | (compiles against the C# SDK) |
| JUCE audio plugin | [../examples/juce](../examples/juce) | two files + `keystamp.hpp`; libsodium is built in | (has [its own test](../examples/juce/test/run.js)) |

All SDKs have the same two layers:

- **`Keystamp`** (the easy way): `check()`, `activate(key)`, `startTrial()`, `deactivate()`, `close()`,
  and a "revoked" callback. It picks the machine id, remembers the key, keeps working offline for 7
  days, and re-checks in the background.
- **`LicenseClient`** (one method per server call): `activate`, `heartbeat`, `deactivate`,
  `startTrial` (and offline license files in JS, Python and Go). Use it if you want to manage
  storage and timing yourself.

Both layers can also take over the seat of an old Lemon Squeezy activation when they activate:
[how to move](../docs/IMPORT.md#5-move-to-a-keystamp-sdk).

They all compute the same machine id on the same computer and give the same `reason` codes and
customer-facing messages, so you can mix them (say, a C++ game and a Python launcher).

Each folder has a `quickstart` (a readable example) and a `selftest` (what `npm test` runs).
