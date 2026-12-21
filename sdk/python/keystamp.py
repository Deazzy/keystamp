"""Keystamp Python client SDK.

    pip install cryptography

    from keystamp import LicenseClient, LicenseError
    client = LicenseClient("https://licenses.example.com", "myapp", "BASE64-PUBLIC-KEY")
    lic = client.activate(user_key, machine_id)          # raises LicenseError if refused
    if "export" in lic["features"]: enable_export()
    client.heartbeat(user_key, machine_id)               # call every lic["heartbeat_sec"] seconds
    client.deactivate(user_key, machine_id)              # on exit (frees a floating seat)

    trial_key = client.start_trial(machine_id)["key"]
    text = client.request_offline_license(user_key, machine_id)   # save to disk; later, offline:
    info = client.verify_license_file(text, machine_id)

Every signed reply is checked for: a valid Ed25519 signature from YOUR product's key, the right
product and message type, and the random nonce/challenge this call just sent (no replays).
"""
import base64
import hashlib
import hmac
import json
import os
import struct
import time
import urllib.error
import urllib.request

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

DEFAULT_SEAL_MAGIC = b"KEYSTAMP-SEAL-v1"


MESSAGES = {
    "no_key": "No license key has been entered yet.",
    "invalid_key": "That license key wasn't recognised. Check it for typos.",
    "banned": "This license key has been disabled. Please contact support.",
    "expired": "This license has expired. Renew it to keep using the app.",
    "hwid_mismatch": "This license key is already activated on another computer.",
    "seat_limit": "This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support.",
    "concurrent_limit": "Too many computers are using this license key right now. Close the app on another computer and try again.",
    "not_activated": "This computer's activation has ended. Restart the app to activate again.",
    "offline_active": "This computer has an offline license file that is still valid, so its seat can't be released until the file expires.",
    "release_limit": "This license has been moved between computers too often recently. Please try again later or contact support.",
    "locked": "Licensing for this app is paused for the moment. Please try again later.",
    "no_trial": "Free trials aren't available for this app.",
    "trial_limit": "Too many free trials were started from your network today. Try again tomorrow or buy a license.",
    "offline_not_allowed": "This license doesn't allow offline use.",
    "offline": "Can't reach the license server. Check your internet connection and try again.",
    "grace_expired": "The app has been offline for too long. Connect to the internet to keep using it.",
    "rate_limited": "Too many attempts. Wait a minute and try again.",
    "clock": "Your computer's date and time look wrong. Correct them and try again.",
    "bad_signature": "The license server's reply could not be verified. Something may be intercepting the connection.",
    "bad_file": "That isn't a valid license file for this app.",
}
NETWORK_REASONS = {"offline", "bad_response", "rate_limited"}


def explain(reason):
    """A sentence about `reason` that you can show your customer as-is."""
    return MESSAGES.get(reason, f"The license check failed ({reason}). Please try again or contact support.")


class LicenseError(Exception):
    def __init__(self, reason, message=None):
        super().__init__(message or explain(reason))
        self.reason = reason                  # machine-readable code: invalid_key, banned, expired, offline, ...
        self.user_message = explain(reason)   # show this to the customer

    @property
    def is_refusal(self):
        """True when the server definitely said no (not just "couldn't reach it")."""
        return self.reason not in NETWORK_REASONS


class LicenseClient:
    def __init__(self, server, product, public_key_b64, timeout=10):
        raw = base64.b64decode(public_key_b64)
        if len(raw) != 32:
            raise ValueError("public key must be the 32-byte Ed25519 key, base64")
        self._pub = Ed25519PublicKey.from_public_bytes(raw)
        self.product = product
        self.base = server.rstrip("/") + f"/v1/products/{product}"
        self.timeout = timeout

    # ---- transport -----------------------------------------------------------
    # Real replies are a few KB. Anything far bigger is refused before it is parsed or verified.
    MAX_RESPONSE = 1 << 20

    def _post(self, path, body):
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                     headers={"content-type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                raw = r.read(self.MAX_RESPONSE + 1)
                if len(raw) > self.MAX_RESPONSE:
                    raise LicenseError("bad_response", "reply is too large")
                return r.status, raw.decode("utf-8")
        except urllib.error.HTTPError as e:
            return e.code, e.read(self.MAX_RESPONSE).decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise LicenseError("offline", f"license server unreachable: {e}")

    def _verify(self, data, sig_b64):
        try:
            self._pub.verify(base64.b64decode(sig_b64), data.encode("utf-8"))
        except (InvalidSignature, ValueError):
            raise LicenseError("bad_signature", "reply was not signed by the license server")

    def _call(self, path, body, expect_types):
        """The one way every reply is read: check the signature, then that it answers this
        product and one of the expected request types. Returns the signed payload."""
        if isinstance(expect_types, str):
            expect_types = (expect_types,)
        status, text = self._post(path, body)
        try:
            env = json.loads(text)
        except ValueError:
            raise LicenseError("bad_response", f"HTTP {status}")
        if not isinstance(env, dict) or "data" not in env or "sig" not in env:
            raise LicenseError("rate_limited" if status == 429 else "bad_response", str(env.get("error", status)) if isinstance(env, dict) else str(status))
        self._verify(env["data"], env["sig"])
        msg = json.loads(env["data"])
        if msg.get("t") not in expect_types or msg.get("product") != self.product:
            raise LicenseError("bad_response", "reply is for a different request")
        msg["__env__"] = {"data": env["data"], "sig": env["sig"]}  # signed original, for the offline cache
        msg["__text__"] = text  # the reply exactly as received, for license files
        return msg

    def _call_with_nonce(self, path, body, expect_types):
        """Calls that carry a nonce (everything except a license login) end the same way: the
        reply must echo our nonce, and a refusal raises LicenseError with the server's reason."""
        nonce = self._nonce(16)
        msg = self._call(path, dict(body, nonce=nonce), expect_types)
        if msg.get("nonce") != nonce:
            raise LicenseError("replay", f"{path[1:]} reply does not carry our nonce")
        if msg.get("status") != "ok":
            raise LicenseError(msg.get("reason") or "refused")
        return msg

    @staticmethod
    def _nonce(n=32):
        return base64.b64encode(os.urandom(n)).decode()

    # ---- API -------------------------------------------------------------------
    def activate(self, key, machine_id):
        nonce = self._nonce()
        init = self._call("/init", {"nonce": nonce}, "init")
        if init.get("nonce") != nonce:
            raise LicenseError("replay", "init reply does not carry our nonce")
        lic = self._call("/license", {"key": key, "hwid": machine_id,
                                      "sessionid": init["sessionid"], "challenge": init["challenge"]}, "license")
        if lic.get("challenge") != init["challenge"] or (lic.get("status") == "ok" and lic.get("nonce") != nonce):
            raise LicenseError("replay", "license reply does not match this login")
        if lic.get("status") != "ok":
            raise LicenseError(lic.get("reason") or "refused")
        if lic.get("hwid") != machine_id:
            raise LicenseError("replay", "license reply is for another machine")
        out = _license_dict(lic)
        out["_envelope"] = lic["__env__"]
        return out

    def heartbeat(self, key, machine_id, proof=None):
        body = {"key": key, "hwid": machine_id}
        if proof:
            body["proof"] = proof
        hb = self._call_with_nonce("/heartbeat", body, "heartbeat")
        _check_bound(hb, key, machine_id)
        return {"plan": hb["plan"], "kind": hb.get("kind"), "features": hb.get("features") or [],
                "expires": hb["expires"] or None, "secret": base64.b64decode(hb["secret"])}

    def deactivate(self, key, machine_id):
        self._call_with_nonce("/deactivate", {"key": key, "hwid": machine_id}, "deactivate")
        return True

    def start_trial(self, machine_id):
        r = self._call_with_nonce("/trial", {"hwid": machine_id}, "trial")
        if r.get("hwid") != machine_id:
            raise LicenseError("replay", "trial reply is for another machine")
        return {"key": r["key"], "expires": r.get("expires") or 0, "existing": bool(r.get("existing"))}

    def request_offline_license(self, key, machine_id):
        # Success is the license file itself (type 'offline', no nonce: it's meant to be stored);
        # a refusal is a signed 'offline_refused' reply that echoes our nonce.
        nonce = self._nonce(16)
        msg = self._call("/offline", {"key": key, "hwid": machine_id, "nonce": nonce}, ("offline", "offline_refused"))
        if msg["t"] == "offline_refused":
            if msg.get("nonce") != nonce:
                raise LicenseError("replay", "offline reply does not carry our nonce")
            raise LicenseError(msg.get("reason") or "refused")
        text = msg["__text__"]
        self.verify_license_file(text, machine_id)
        return text

    def verify_license_file(self, file_text, machine_id, now=None):
        """Check an offline license file with no network. Raises LicenseError if invalid."""
        try:
            env = json.loads(file_text)
            data, sig = env["data"], env["sig"]
        except (ValueError, KeyError, TypeError):
            raise LicenseError("bad_file", "not a license file")
        self._verify(data, sig)
        d = json.loads(data)
        if d.get("t") != "offline" or d.get("product") != self.product:
            raise LicenseError("bad_file", "license file is for another product")
        if d.get("hwid") != machine_id:
            raise LicenseError("hwid_mismatch", "license file is for another machine")
        t = int(now if now is not None else time.time())
        if d["issued"] > t + 86400:
            raise LicenseError("clock", "system clock is behind the license issue date")
        if d["valid_until"] < t:
            raise LicenseError("expired", "license file has expired; reconnect to renew it")
        return {"key": d["key"], "plan": d["plan"], "kind": d.get("kind"), "features": d.get("features") or [],
                "expires": d["expires"] or None, "valid_until": d["valid_until"]}


def _key_id(key):
    """Short fingerprint of a license key, as the server puts it in signed heartbeat replies."""
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]


def _check_bound(msg, key, machine_id):
    """A signed heartbeat names the machine and key it approved; it must be ours. (Servers from
    before this check don't send the fields, so their absence is allowed.)"""
    if "hwid" in msg and msg.get("hwid") != machine_id:
        raise LicenseError("replay", "heartbeat reply is for another machine")
    if "kid" in msg and msg.get("kid") != _key_id(key):
        raise LicenseError("replay", "heartbeat reply is for another license")


def unseal(nonce, data, tag, secret, magic=DEFAULT_SEAL_MAGIC):
    """Unlock a blob made with `admin seal`, using the secret from activate(). None if wrong."""
    # `admin seal` always makes a 16-byte nonce. Anything else is refused before any work: the tag
    # has no length marker between nonce and plaintext, so a longer nonce could hide a swap.
    if not isinstance(nonce, (bytes, bytearray)) or len(nonce) != 16:
        return None
    out = bytearray(len(data))
    for i in range(0, (len(data) + 31) // 32):
        block = hashlib.sha256(secret + nonce + struct.pack("<I", i)).digest()
        for j in range(32):
            if i * 32 + j < len(data):
                out[i * 32 + j] = data[i * 32 + j] ^ block[j]
    expect = hashlib.sha256(magic + secret + nonce + bytes(out)).digest()
    return bytes(out) if hmac.compare_digest(expect, tag) else None


def _license_dict(lic):
    return {
        "plan": lic["plan"], "kind": lic.get("kind"), "features": lic.get("features") or [],
        "expires": lic["expires"] or None, "secret": base64.b64decode(lic["secret"]),
        "epoch": lic.get("epoch"), "seats": lic.get("seats"), "seats_used": lic.get("seats_used"),
        "concurrent": lic.get("concurrent"), "heartbeat_sec": lic.get("hb_interval") or 180,
    }


# ------------------------------------------------------------------------------------------------
# Machine id and cache folder helpers
# ------------------------------------------------------------------------------------------------
import platform  # noqa: E402
import re  # noqa: E402
import subprocess  # noqa: E402
import threading  # noqa: E402


def _raw_machine_id():
    """The OS's own install id: Windows MachineGuid, macOS IOPlatformUUID, Linux /etc/machine-id."""
    try:
        system = platform.system()
        if system == "Windows":
            out = subprocess.run(["reg", "query", r"HKLM\SOFTWARE\Microsoft\Cryptography", "/v", "MachineGuid", "/reg:64"],
                                 capture_output=True, text=True, timeout=5,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
            m = re.search(r"MachineGuid\s+REG_SZ\s+(\S+)", out, re.I)
            if m:
                return m.group(1)
        elif system == "Darwin":
            out = subprocess.run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], capture_output=True, text=True, timeout=5).stdout
            m = re.search(r'"IOPlatformUUID"\s*=\s*"([^"]+)"', out)
            if m:
                return m.group(1)
        else:
            for f in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
                try:
                    with open(f) as fh:
                        v = fh.read().strip()
                    if v:
                        return v
                except OSError:
                    pass
    except Exception:
        pass
    return None


def default_cache_dir(app_name):
    """%LOCALAPPDATA%\\<app>, ~/Library/Application Support/<app>, or $XDG_CONFIG_HOME/<app>."""
    home = os.path.expanduser("~")
    system = platform.system()
    if system == "Windows":
        base = os.environ.get("LOCALAPPDATA") or os.path.join(home, "AppData", "Local")
    elif system == "Darwin":
        base = os.path.join(home, "Library", "Application Support")
    else:
        base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config")
    return os.path.join(base, app_name)


def machine_id(product, fallback_dir=None):
    """Stable id for this computer, per product: hex(SHA-256("keystamp:" + product + ":" + raw))[:32].
    Same value as the other Keystamp SDKs compute on the same machine."""
    raw = _raw_machine_id()
    if not raw:
        d = fallback_dir or default_cache_dir(product)
        f = os.path.join(d, "machine-id")
        try:
            with open(f) as fh:
                raw = fh.read().strip()
        except OSError:
            raw = ""
        if not raw:
            raw = os.urandom(16).hex()
            try:
                os.makedirs(d, exist_ok=True)
                with open(f, "w") as fh:
                    fh.write(raw)
            except OSError:
                pass
    return hashlib.sha256(f"keystamp:{product}:{raw}".encode()).hexdigest()[:32]


# ------------------------------------------------------------------------------------------------
# Keystamp: the easy way. Remembers the key, works offline for a grace period, re-checks in the
# background and calls on_revoked when the license goes away.
#
#   ks = Keystamp(SERVER, PRODUCT, PUBLIC_KEY, app_name="My App", on_revoked=lambda e: quit(e.user_message))
#   try:
#       lic = ks.check()                   # the key saved last time (works offline too)
#   except LicenseError:
#       lic = ks.activate(input("Key: "))  # first run
#   if lic.has("export"): enable_export()
#   ...
#   ks.close()                              # on exit: frees a floating seat
# ------------------------------------------------------------------------------------------------
DAY = 86400


class License:
    """Result of Keystamp.activate()/check(). `offline` is True when it came from the cache."""

    def __init__(self, key, d, offline=False, offline_until=None):
        self.key = key
        self.plan = d["plan"]
        self.kind = d.get("kind")
        self.features = list(d.get("features") or [])
        self.expires = d.get("expires")            # unix seconds, None = never
        self.secret = d.get("secret")
        self.epoch = d.get("epoch")
        self.seats = d.get("seats")
        self.seats_used = d.get("seats_used")
        self.concurrent = d.get("concurrent") or 0
        self.heartbeat_sec = d.get("heartbeat_sec") or 180
        self.offline = offline
        self.offline_until = offline_until          # unix seconds while offline

    def has(self, feature):
        # A feature only counts while the license itself is still in date.
        if self.expires and self.expires < time.time():
            return False
        return feature in self.features

    def __repr__(self):
        return f"License(plan={self.plan!r}, kind={self.kind!r}, features={self.features!r}, offline={self.offline})"


class Keystamp:
    def __init__(self, server, product, public_key, app_name=None, offline_grace_days=7, cache_dir=None,
                 machine_id=None, heartbeat=True, on_revoked=None, on_change=None, timeout=10):
        self.client = LicenseClient(server, product, public_key, timeout=timeout)
        self.product = product
        self.grace_sec = int(max(0, offline_grace_days) * DAY)
        self.cache_dir = cache_dir or default_cache_dir(app_name or product)
        self.cache_file = os.path.join(self.cache_dir, "keystamp-%s.json" % re.sub(r"[^\w.-]", "_", product))
        self.machine_id = machine_id or globals()["machine_id"](product, self.cache_dir)
        self.auto_heartbeat = heartbeat
        self.on_revoked = on_revoked or (lambda e: None)   # called from a background thread
        self.on_change = on_change or (lambda lic: None)
        self.license = None
        self._timer = None
        # Every stop/sign-out/new schedule bumps _gen. A background check that started under an
        # older value finds out before it saves, publishes or reschedules anything.
        self._lock = threading.RLock()
        self._gen = 0

    @property
    def saved_key(self):
        return self._load().get("key")

    def activate(self, key):
        """Check a key online and remember it. Raises LicenseError."""
        key = (key or "").strip()
        if not key:
            raise LicenseError("no_key")
        try:
            d = self.client.activate(key, self.machine_id)
        except LicenseError as e:
            if e.is_refusal and self.saved_key == key:
                self._save({"key": key})
            raise
        self._save({"key": key, "envelope": d["_envelope"]})
        return self._use(License(key, d))

    def check(self, key=None):
        """Re-check the saved key. Offline, the signed cache is accepted for offline_grace_days."""
        key = key or self.saved_key
        if not key:
            raise LicenseError("no_key")
        try:
            return self.activate(key)
        except LicenseError as e:
            if e.is_refusal:
                raise
            return self._use(self._from_cache(key))

    def start_trial(self):
        return self.activate(self.client.start_trial(self.machine_id)["key"])

    def deactivate(self):
        """Sign out: give this machine's seat back and forget the key."""
        key = self.saved_key
        self.stop()
        try:
            if key:
                self.client.deactivate(key, self.machine_id)
        finally:
            self._save({})
            self.license = None

    def close(self):
        """Call on exit. Floating licenses give their "running now" slot back."""
        self.stop()
        lic = self.license
        if lic and lic.concurrent and not lic.offline:
            try:
                self.client.deactivate(lic.key, self.machine_id)
            except LicenseError:
                pass

    def stop(self):
        with self._lock:
            self._gen += 1
            if self._timer:
                self._timer.cancel()
            self._timer = None

    # ---- internals -------------------------------------------------------------------------
    def _use(self, lic):
        self.license = lic
        if self.auto_heartbeat:
            self._schedule()
        return lic

    def _schedule(self):
        with self._lock:
            self.stop()
            lic = self.license
            sec = min(lic.heartbeat_sec, 60) if lic.offline else lic.heartbeat_sec
            self._timer = threading.Timer(sec, self._tick, args=(self._gen,))
            self._timer.daemon = True
            self._timer.start()

    def _cached_ts(self):
        """Age of the cached signed reply. The cache is the user's to edit, so anything odd counts
        as "no usable cache", which makes the next check a full online one."""
        try:
            ts = json.loads(self._load()["envelope"]["data"]).get("ts", 0)
            return ts if isinstance(ts, (int, float)) else 0
        except Exception:
            return 0

    def _tick(self, gen):
        try:
            self._check(gen)
        except Exception:
            # Something unexpected in our own code: keep checking rather than leaving the
            # current license in place with no further checks.
            with self._lock:
                if gen == self._gen and self.license is not None:
                    self._schedule()

    def _check(self, gen):
        cur = self.license
        if not cur or gen != self._gen:
            return
        full = cur.offline or time.time() - self._cached_ts() > DAY
        try:
            try:
                if full:
                    d = self.client.activate(cur.key, self.machine_id)
                else:
                    hb = self.client.heartbeat(cur.key, self.machine_id)
            except LicenseError:
                raise
            except Exception as ex:  # a reply we couldn't read counts as "couldn't reach the server"
                raise LicenseError("bad_response", str(ex))
            with self._lock:
                if gen != self._gen:
                    return  # signed out or restarted while we were waiting on the server
                if full:
                    self._save({"key": cur.key, "envelope": d["_envelope"]})
                    nxt = License(cur.key, d)
                else:
                    nxt = License(cur.key, dict(vars(cur), **hb))
                changed = cur.offline or nxt.plan != cur.plan or nxt.features != cur.features
                self.license = nxt
                self._schedule()
            if changed:
                self.on_change(nxt)
        except LicenseError as e:
            revoked = None
            with self._lock:
                if gen != self._gen:
                    return
                if e.is_refusal:
                    self._save({"key": cur.key})
                    self.license = None
                    self._gen += 1
                    revoked = e
                else:
                    try:
                        cached = self._from_cache(cur.key)
                        if not cur.offline:
                            self.license = cached
                        self._schedule()
                    except LicenseError as ge:
                        self.license = None
                        self._gen += 1
                        revoked = ge
            if revoked is not None:
                self.on_revoked(revoked)

    def _from_cache(self, key):
        c = self._load()
        env = c.get("envelope")
        if not env or c.get("key") != key or self.grace_sec == 0:
            raise LicenseError("offline")
        try:
            self.client._verify(env["data"], env["sig"])
        except (LicenseError, KeyError, TypeError):
            raise LicenseError("offline")
        d = json.loads(env["data"])
        if d.get("t") != "license" or d.get("product") != self.product or d.get("status") != "ok" or d.get("hwid") != self.machine_id:
            raise LicenseError("offline")
        now = int(time.time())
        if d["ts"] > now + DAY:
            raise LicenseError("clock")
        if d.get("expires") and d["expires"] < now:
            raise LicenseError("expired")
        until = d["ts"] + self.grace_sec
        if d.get("expires") and d["expires"] < until:
            until = d["expires"]
        if until < now:
            raise LicenseError("grace_expired")
        return License(key, _license_dict(d), offline=True, offline_until=until)

    def _load(self):
        try:
            with open(self.cache_file) as fh:
                j = json.load(fh)
            return j if isinstance(j, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self, obj):
        if self.grace_sec == 0:
            obj.pop("envelope", None)
        try:
            os.makedirs(self.cache_dir, mode=0o700, exist_ok=True)
            fd = os.open(self.cache_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as fh:
                if hasattr(os, "fchmod"):
                    os.fchmod(fh.fileno(), 0o600)  # an existing file keeps its old mode otherwise
                json.dump(obj, fh)
        except OSError:
            pass
