"""Self-check used by test/sdks-test.js (see quickstart.py for a readable example):
    python selftest.py <server> <product> <pubkey> <key> <machine> <key2> <cache-dir>
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keystamp import Keystamp, LicenseClient, LicenseError, machine_id  # noqa: E402


def main():
    server, product, pub, key, machine = sys.argv[1:6]
    c = LicenseClient(server, product, pub)
    lic = c.activate(key, machine)
    print("activate ok plan=%s kind=%s export=%s" % (lic["plan"], lic["kind"], "export" in lic["features"]))
    c.heartbeat(key, machine)
    print("heartbeat ok")
    air = machine + "-offline"
    text = c.request_offline_license(key, air)
    c.verify_license_file(text, air)
    try:
        c.verify_license_file(text, "someone-else")
        sys.exit("FAIL: offline file accepted on another machine")
    except LicenseError as e:
        assert e.reason == "hwid_mismatch"
    try:
        c.deactivate(key, air)
        sys.exit("FAIL: seat released while its offline file is valid")
    except LicenseError as e:
        assert e.reason == "offline_active", e.reason
    print("offline ok")
    try:
        c.activate("NOPE-NOPE", machine)
        sys.exit("FAIL: bad key accepted")
    except LicenseError as e:
        assert e.reason == "invalid_key", e.reason
    print("invalid key refused")
    tk = c.start_trial(machine + "-trial")["key"]
    c.activate(tk, machine + "-trial")
    print("trial ok")
    c.deactivate(key, machine)
    print("deactivate ok")
    bad = LicenseClient(server, product, "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=")
    try:
        bad.activate(key, machine)
        sys.exit("FAIL: reply accepted with the wrong public key")
    except LicenseError as e:
        assert e.reason == "bad_signature", e.reason
    print("wrong public key rejected")

    # High-level API
    key2, cache = sys.argv[6], sys.argv[7]
    mid = machine_id(product, cache)
    assert len(mid) == 32 and mid == machine_id(product, cache), mid
    ks = Keystamp(server, product, pub, cache_dir=cache, heartbeat=False)
    lic = ks.activate(key2)
    assert lic.has("export") and not lic.offline and ks.saved_key == key2
    lic = Keystamp(server, product, pub, cache_dir=cache, heartbeat=False).check()
    assert not lic.offline
    off = Keystamp("http://127.0.0.1:1", product, pub, cache_dir=cache, heartbeat=False).check()
    assert off.offline and off.has("export") and off.offline_until > time.time()
    try:
        Keystamp("http://127.0.0.1:1", product, pub, cache_dir=cache, heartbeat=False, offline_grace_days=0).check()
        sys.exit("FAIL: offline accepted with grace 0")
    except LicenseError as e:
        assert e.reason == "offline" and "internet" in e.user_message
    try:
        ks.activate("NOPE-NOPE")
        sys.exit("FAIL: bad key accepted")
    except LicenseError as e:
        assert e.reason == "invalid_key" and "typos" in str(e) and ks.saved_key == key2
    print("high-level ok")
    print("ALL OK")


if __name__ == "__main__":
    main()
