"""Self-check used by test/sdks-test.js (see quickstart.py for a readable example):
    python selftest.py <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>
"""
import base64
import http.server
import json
import ntpath
import os
import sys
import tempfile
import threading
import time
from unittest import mock

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import keystamp  # noqa: E402
from keystamp import Keystamp, LicenseClient, LicenseError, machine_id  # noqa: E402


def refused(fn):
    """The reason `fn` was refused for, or None if it went through."""
    try:
        fn()
    except LicenseError as e:
        return e.reason


def session_checks():
    """Sign-out, late replies, lost beats and cache writes, with a stand-in for the server."""
    pub = base64.b64encode(bytes(32)).decode()

    def app(**kw):
        ks = Keystamp("http://127.0.0.1:1", "app", pub, machine_id="M", heartbeat=False,
                      cache_dir=tempfile.mkdtemp(prefix="ks-py-"), **kw)
        ks.released, ks.fail, ks.concurrent = [], None, 0

        def activate(key, _mid):
            if ks.fail:
                raise LicenseError(ks.fail)
            return {"plan": "p", "expires": None, "concurrent": ks.concurrent, "_envelope": {"data": "{}", "sig": ""}}

        def deactivate(key, _mid):
            if ks.fail:
                raise LicenseError(ks.fail)
            ks.released.append(key)
        ks.client.activate, ks.client.deactivate = activate, deactivate
        ks.client.heartbeat = lambda k, m: {} if not ks.fail else activate(k, m)
        return ks

    # A failed sign-out keeps the key while the seat is still held, and forgets it when it isn't.
    for reason, kept in (("offline", True), ("release_limit", True), ("offline_active", True), ("bad_signature", True), ("banned", False)):
        ks = app()
        ks.activate("K")
        ks.fail = reason
        assert refused(ks.deactivate) == reason and ks.license is None
        assert (ks.saved_key == "K") is kept, reason
    ks.fail = None

    # A login that answers after sign-out, close or a newer key changes nothing and leaves no seat taken.
    def late(ks, action):
        normal, inside, go, got = ks.client.activate, threading.Event(), threading.Event(), []

        def slow(key, mid):
            if key == "SLOW":
                inside.set()
                go.wait(5)
            return normal(key, mid)
        ks.client.activate = slow
        t = threading.Thread(target=lambda: got.append(refused(lambda: ks.activate("SLOW"))))
        t.start()
        inside.wait(5)
        action()
        go.set()
        t.join(5)
        assert got == ["not_activated"], got
    ks = app()
    late(ks, ks.deactivate)
    assert ks.saved_key is None and ks.license is None and ks.released == ["SLOW"]
    ks = app()
    late(ks, ks.stop)
    assert ks.license is None and ks.released == []  # node-locked: not worth one of the limited moves
    ks = app()
    ks.concurrent = 2
    late(ks, lambda: ks.activate("NEW"))
    assert ks.saved_key == "NEW" and ks.license.key == "NEW" and ks.released == ["SLOW"]

    # Grace 0: a running session survives 3 lost beats in a row; a start or a refusal gets no slack.
    for reason, beats in (("offline", 4), ("banned", 1)):
        ended = []
        ks = app(offline_grace_days=0, on_revoked=ended.append)
        ks.activate("K")
        for lost in (3, beats):  # the first round recovers in time
            ks.fail = reason if lost == beats else "offline"
            for _ in range(lost):
                assert not ended
                ks._check(ks._gen)
            if lost != beats:
                ks.fail = None
                ks._check(ks._gen)
        ks.stop()
        assert [e.reason for e in ended] == [reason] and ks.license is None
    ks.fail = "offline"
    assert refused(ks.check) == "offline"

    # Renewed while running: the approval on disk is replaced at once; if that fails, a lost beat is no "expired".
    ks = app()
    ks.activate("K")
    logins, login = [], ks.client.activate
    ks.client.heartbeat = lambda k, m: {"plan": "p", "expires": time.time() + 99999 if not logins else ks.license.expires}

    def relogin(key, mid):
        logins.append(key)
        return dict(login(key, mid), expires=ks.license.expires)
    ks.client.activate = relogin
    ks._check(ks._gen)
    ks._check(ks._gen)
    assert logins == ["K"] and ks._cached and ks.license.expires
    ks.client.heartbeat = lambda k, m: {"plan": "p2"}
    ks.fail = "offline"
    ks._check(ks._gen)
    ks._check(ks._gen)
    ks.stop()
    ks._check(ks._gen)
    assert ks.license.plan == "p2" and not ks._cached and not ks.license.offline

    # Another copy of the app switches to a new key or signs out: this one, still on K, leaves that alone.
    for new in ("K2", None):
        def away():
            if new:
                other.activate(new)
            else:
                other.deactivate()
        ks, other = app(), app()
        other.cache_file = ks.cache_file
        ks.activate("K")
        away()
        ks._last_full = 0
        ks._check(ks._gen)
        assert ks.saved_key == new and ks.license.key == "K", "background login"
        ks.activate("K")
        login = ks.client.activate
        ks.client.activate = lambda k, m: (away(), login(k, m))[1]
        ks.check()
        assert ks.saved_key == new, "waiting check"
        ks.client.activate = login
        ks.activate("K")
        away()
        ks.fail = "banned"
        ks._check(ks._gen)
        assert ks.saved_key == new and ks.license is None, "refusal"
        ks.stop()

    # A full disk keeps the saved key, but can't keep the approval of a refused one.
    ks = app()
    ks.activate("K")
    real = keystamp._write_owner_only

    def full_disk(path, flags, data):
        if flags:
            raise OSError(28, "disk full")
        real(path, flags, data)
    with mock.patch.object(keystamp, "_write_owner_only", full_disk):
        ks.activate("K")
        assert "envelope" in ks._load()
        ks.fail = "banned"
        assert refused(ks.check) == "banned" and ks._load() == {"key": "K"}
    # Windows: the file is open elsewhere, so it can't be replaced. It is overwritten instead.
    ks = app()
    ks.activate("LONGER-KEY")
    with mock.patch.object(keystamp.os, "replace", mock.Mock(side_effect=PermissionError(13, "in use"))):
        ks.activate("K")
    assert ks.saved_key == "K" and len(os.listdir(ks.cache_dir)) == 1

    # Another copy of the app holds the lock and switches to a new key while this one saves K.
    def put(path, text):
        with open(path, "w") as fh:
            fh.write(text)
    ks = app()
    ks.activate("K")
    lock = ks.cache_file + ".lock"
    put(ks.cache_file, '{"key": "K"}')
    put(lock, "")
    checked = []
    saving = threading.Thread(target=lambda: checked.append(ks.check()))
    saving.start()
    time.sleep(0.3)
    with open(ks.cache_file) as fh:
        assert fh.read() == '{"key": "K"}', "saved while another copy held the lock"
    assert saving.is_alive() and not checked, "did not wait for the lock"
    put(ks.cache_file, '{"key": "K2"}')
    os.unlink(lock)
    saving.join()
    assert checked, "the check failed"
    assert ks.saved_key == "K2", "saved over the other copy's new key"
    put(lock, "")
    os.utime(lock, (1, 1))  # left by a crash
    ks.check()
    assert ks.saved_key == "K2" and not os.path.exists(lock), "an old lock file stays"

    # Another copy of the app reads the saved key while this one saves it.
    ks, other = app(), app()
    other.cache_file = ks.cache_file
    ks._save({"key": "K"})
    saving = threading.Thread(target=lambda: [ks._save({"key": "K"}) for _ in range(100)])
    saving.start()
    while saving.is_alive():
        assert other.saved_key == "K"

    # bad_session: one fresh try, then a network problem; and the key is trimmed like on the server.
    c, tries = LicenseClient("http://127.0.0.1:1", "app", pub), []

    def lost(*_a):
        tries.append(1)
        raise LicenseError("bad_session")
    c._login = lost
    assert refused(lambda: c.activate("K", "M")) == "bad_session" and len(tries) == 2
    assert not LicenseError("bad_session").is_refusal
    assert keystamp._key_id(" K\n") == keystamp._key_id("K")

    # `timeout` covers the whole request, also when the reply trickles in.
    class Drip(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            self.send_response(200)
            self.end_headers()
            try:
                while True:
                    self.wfile.write(b" ")
                    time.sleep(0.05)
            except OSError:
                pass

        def log_message(self, *_a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Drip)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    c = LicenseClient("http://127.0.0.1:%d" % srv.server_port, "app", pub, timeout=0.5)
    began = time.monotonic()
    assert refused(lambda: c.heartbeat("K", "M")) == "offline" and time.monotonic() - began < 3
    srv.shutdown()
    print("sessions ok")


def replaces_checks():
    """`replaces` goes out with its own activate() call only. A stand-in server signs the replies."""
    signer = Ed25519PrivateKey.generate()
    pub = base64.b64encode(signer.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode()
    sent, lose = [], []  # the /license bodies as received; one entry in `lose` = one bad_session

    class Signing(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers["content-length"]))
            body = json.loads(raw)
            if self.path.endswith("/init"):
                msg = {"t": "init", "nonce": body["nonce"], "sessionid": "S", "challenge": body["nonce"]}
            else:
                sent.append(raw)
                msg = {"t": "license", "status": "ok", "nonce": body["challenge"], "challenge": body["challenge"],
                       "hwid": body["hwid"], "plan": "p", "expires": 0, "secret": "", "ts": int(time.time())}
                if lose:
                    lose.pop()
                    msg.update(status="refused", reason="bad_session")
            data = json.dumps(dict(msg, product="app"))
            out = json.dumps({"data": data, "sig": base64.b64encode(signer.sign(data.encode())).decode()}).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, *_a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Signing)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url, old = "http://127.0.0.1:%d" % srv.server_port, "f90ec370-fd83-46a5-8bbd-44a241e78665"

    def expect(*ids):
        """Compares the exact bytes: without an id nothing in the request may differ from before."""
        want = []
        for raw, i in zip(sent, ids):
            tail = ', "replaces": "%s"}' % i if i else "}"
            want.append(('{"key": "K", "hwid": "M", "sessionid": "S", "challenge": "%s"' % json.loads(raw)["challenge"] + tail).encode())
        assert len(sent) == len(ids) and sent == want, sent
        sent.clear()
    c = LicenseClient(url, "app", pub)
    for empty in ((), (None,), ("",), (7,)):
        c.activate("K", "M", *empty)
    expect(None, None, None, None)
    lose.append(1)
    c.activate("K", "M", replaces=old)
    expect(old, old)

    ks = Keystamp(url, "app", pub, machine_id="M", heartbeat=False, cache_dir=tempfile.mkdtemp(prefix="ks-py-"))
    lose.append(1)
    ks.activate("K", replaces=old)
    expect(old, old)
    with open(ks.cache_file) as fh:
        assert old not in fh.read()
    ks._last_full = 0
    ks._check(ks._gen)  # the daily background login
    ks.check()
    ks.activate("K")
    expect(None, None, None)
    srv.shutdown()
    print("replaces ok")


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

    # Replies that can't be read count as "couldn't reach the server", so the offline grace applies.
    for mode in ("cut", "types", "deep", "utf8"):
        try:
            lic = Keystamp(sys.argv[8] + "/" + mode, product, pub, cache_dir=cache, heartbeat=False).check()
        except Exception as e:
            sys.exit("FAIL: unreadable reply (%s) raised %r" % (mode, e))
        assert lic.offline, mode
    for text in ('{"data":1,"sig":"AA=="}', '{"data":"x","sig":1}', "[" * 200000):
        try:
            c.verify_license_file(text, machine)
            sys.exit("FAIL: broken license file accepted")
        except LicenseError as e:
            assert e.reason == "bad_file", e.reason
    print("unreadable replies ok")

    # Windows: never run a reg.exe planted in the current folder.
    ran = []

    def fake_run(cmd, **_kw):
        ran.append(cmd[0])
        return mock.Mock(stdout="    MachineGuid    REG_SZ    abc")
    with mock.patch.object(keystamp.platform, "system", return_value="Windows"), \
            mock.patch.object(keystamp.subprocess, "run", fake_run):
        machine_id(product, cache)
    assert len(ran) == 1 and ntpath.isabs(ran[0]), ran
    print("reg.exe path ok")
    session_checks()
    replaces_checks()
    print("ALL OK")


if __name__ == "__main__":
    main()
