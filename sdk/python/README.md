# Keystamp Python SDK

Single file, one dependency: `pip install cryptography`. Copy `keystamp.py` into your project.

```python
import os
from keystamp import Keystamp, LicenseError

def on_revoked(e):         # runs on a background thread, where sys.exit() only ends that thread
    print(e.user_message)
    os._exit(2)            # or tell your main loop to quit

ks = Keystamp("https://licenses.example.com", "myapp", "BASE64...", app_name="My App", on_revoked=on_revoked)
try:
    lic = ks.check()                   # the key saved last time; works offline for 7 days
except LicenseError:
    lic = ks.activate(user_typed_key)  # first run. Raises LicenseError: show e.user_message
if lic.has("export"):
    enable_export()
# on quit:
ks.close()
```

Options: `offline_grace_days` (default 7, 0 = off), `heartbeat` (default True), `cache_dir`,
`machine_id`, `on_change`, `timeout`. Other calls: `ks.start_trial()`, `ks.deactivate()`,
`ks.saved_key`, `ks.license` (None once revoked).

If `ks.deactivate()` can't reach the server it raises and keeps the key: call it again later to free
the seat. With `offline_grace_days=0` a start always needs the server; a running session survives 3
lost checks in a row.

## Moving from Lemon Squeezy

On the first start after the update, activate with the key and the instance id your old version
saved. The computer then keeps its seat, even when the key has no free one. `load_old_data` and
`delete_old_data` stand for your own code:

```python
try:
    lic = ks.check()
except LicenseError as e:
    old = load_old_data()
    if e.reason != "no_key" or not old:
        raise                          # or ask for a key, as above
    lic = ks.activate(old["license_key"], replaces=old["instance_id"])
    if ks.saved_key:                   # saved here now. Until then keep the old data and try again next start
        delete_old_data()
```

The id goes out with that one call only: the SDK doesn't save it or send it again.

[quickstart.py](quickstart.py) is a complete program; `npm run snippet -- --lang python` prints it
with your details filled in. The low-level `LicenseClient` (offline license files, `unseal`) is
documented at the top of `keystamp.py`; [selftest.py](selftest.py) exercises every call.
