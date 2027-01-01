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
import http.client
import json
import os
import struct
import threading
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
    "ip_limit": "This key is being used from too many places.",
    "blocked": "This computer or network has been blocked.",
    "bad_session": "The sign-in to the license server didn't complete. Please try again.",
    "bad_request": "The license server couldn't read the app's request. Please update the app or contact support.",
    "tampered": "This copy of the app seems to have been changed. Reinstall it from the official source.",
}
GENERIC = "The license check failed ({reason}). Please try again or contact support."
# Translated messages (machine-translated; needs a native speaker review). English is the fallback.
TRANSLATIONS = {
    "fi": {
        "no_key": "Lisenssiavainta ei ole vielä syötetty.",
        "invalid_key": "Lisenssiavainta ei tunnistettu. Tarkista kirjoitusvirheet.",
        "banned": "Tämä lisenssiavain on poistettu käytöstä. Ota yhteys tukeen.",
        "expired": "Lisenssi on vanhentunut. Uusi se jatkaaksesi sovelluksen käyttöä.",
        "hwid_mismatch": "Tämä lisenssiavain on jo aktivoitu toisella tietokoneella.",
        "seat_limit": "Tämä lisenssiavain on jo aktivoitu suurimmalla sallitulla määrällä tietokoneita. Vapauta paikka asiakasportaalissa tai ota yhteys tukeen.",
        "concurrent_limit": "Liian monta tietokonetta käyttää tätä lisenssiavainta juuri nyt. Sulje sovellus toisella tietokoneella ja yritä uudelleen.",
        "not_activated": "Tämän tietokoneen aktivointi on päättynyt. Käynnistä sovellus uudelleen aktivoidaksesi sen.",
        "offline_active": "Tällä tietokoneella on voimassa oleva offline-lisenssitiedosto, joten sen paikkaa ei voi vapauttaa ennen tiedoston vanhenemista.",
        "release_limit": "Tätä lisenssiä on siirretty tietokoneelta toiselle liian usein viime aikoina. Yritä myöhemmin uudelleen tai ota yhteys tukeen.",
        "locked": "Tämän sovelluksen lisensointi on hetkeksi keskeytetty. Yritä myöhemmin uudelleen.",
        "no_trial": "Ilmaiskokeilut eivät ole käytettävissä tälle sovellukselle.",
        "trial_limit": "Verkostasi aloitettiin tänään liian monta ilmaiskokeilua. Yritä huomenna uudelleen tai osta lisenssi.",
        "offline_not_allowed": "Tämä lisenssi ei salli offline-käyttöä.",
        "offline": "Lisenssipalvelimeen ei saada yhteyttä. Tarkista internetyhteytesi ja yritä uudelleen.",
        "grace_expired": "Sovellus on ollut offline-tilassa liian kauan. Muodosta internetyhteys jatkaaksesi käyttöä.",
        "rate_limited": "Liian monta yritystä. Odota minuutti ja yritä uudelleen.",
        "clock": "Tietokoneesi päivämäärä ja kellonaika näyttävät väärältä. Korjaa ne ja yritä uudelleen.",
        "bad_signature": "Lisenssipalvelimen vastausta ei voitu todentaa. Jokin saattaa siepata yhteyttä.",
        "bad_file": "Tämä ei ole kelvollinen lisenssitiedosto tälle sovellukselle.",
        "ip_limit": "Tätä avainta käytetään liian monesta paikasta.",
        "blocked": "Tämä tietokone tai verkko on estetty.",
        "bad_session": "Kirjautuminen lisenssipalvelimeen jäi kesken. Yritä uudelleen.",
        "bad_request": "Lisenssipalvelin ei ymmärtänyt sovelluksen pyyntöä. Päivitä sovellus tai ota yhteys tukeen.",
        "tampered": "Tätä sovelluksen kopiota on ilmeisesti muutettu. Asenna se uudelleen virallisesta lähteestä.",
        "generic": "Lisenssitarkistus epäonnistui ({reason}). Yritä uudelleen tai ota yhteys tukeen.",
    },
    "es": {
        "no_key": "Todavía no se ha introducido ninguna clave de licencia.",
        "invalid_key": "No se reconoció esa clave de licencia. Comprueba que no tenga errores.",
        "banned": "Esta clave de licencia ha sido desactivada. Ponte en contacto con soporte.",
        "expired": "Esta licencia ha caducado. Renuévala para seguir usando la aplicación.",
        "hwid_mismatch": "Esta clave de licencia ya está activada en otro equipo.",
        "seat_limit": "Esta clave de licencia ya está activada en el máximo de equipos. Libera uno en el portal del cliente o contacta con soporte.",
        "concurrent_limit": "Demasiados equipos están usando esta clave de licencia ahora mismo. Cierra la aplicación en otro equipo e inténtalo de nuevo.",
        "not_activated": "La activación de este equipo ha terminado. Reinicia la aplicación para activarla de nuevo.",
        "offline_active": "Este equipo tiene un archivo de licencia sin conexión aún válido, así que su puesto no se puede liberar hasta que caduque.",
        "release_limit": "Esta licencia se ha movido entre equipos demasiadas veces recientemente. Inténtalo más tarde o contacta con soporte.",
        "locked": "El licenciamiento de esta aplicación está en pausa por el momento. Inténtalo más tarde.",
        "no_trial": "Las pruebas gratuitas no están disponibles para esta aplicación.",
        "trial_limit": "Hoy se iniciaron demasiadas pruebas gratuitas desde tu red. Inténtalo mañana o compra una licencia.",
        "offline_not_allowed": "Esta licencia no permite el uso sin conexión.",
        "offline": "No se puede conectar con el servidor de licencias. Comprueba tu conexión a internet e inténtalo de nuevo.",
        "grace_expired": "La aplicación ha estado sin conexión demasiado tiempo. Conéctate a internet para seguir usándola.",
        "rate_limited": "Demasiados intentos. Espera un minuto e inténtalo de nuevo.",
        "clock": "La fecha y la hora de tu equipo parecen incorrectas. Corrígelas e inténtalo de nuevo.",
        "bad_signature": "No se pudo verificar la respuesta del servidor de licencias. Algo podría estar interceptando la conexión.",
        "bad_file": "Ese no es un archivo de licencia válido para esta aplicación.",
        "ip_limit": "Esta clave se está usando desde demasiados lugares.",
        "blocked": "Este equipo o esta red ha sido bloqueado.",
        "bad_session": "No se completó el inicio de sesión en el servidor de licencias. Inténtalo de nuevo.",
        "bad_request": "El servidor de licencias no pudo leer la solicitud de la aplicación. Actualiza la aplicación o contacta con soporte.",
        "tampered": "Parece que esta copia de la aplicación ha sido modificada. Vuelve a instalarla desde la fuente oficial.",
        "generic": "La comprobación de licencia falló ({reason}). Inténtalo de nuevo o contacta con soporte.",
    },
    "pl": {
        "no_key": "Nie wpisano jeszcze klucza licencji.",
        "invalid_key": "Nie rozpoznano tego klucza licencji. Sprawdź, czy nie ma literówek.",
        "banned": "Ten klucz licencji został wyłączony. Skontaktuj się z pomocą techniczną.",
        "expired": "Ta licencja wygasła. Odnów ją, aby dalej korzystać z aplikacji.",
        "hwid_mismatch": "Ten klucz licencji jest już aktywowany na innym komputerze.",
        "seat_limit": "Ten klucz licencji jest już aktywowany na maksymalnej liczbie komputerów. Zwolnij jedno stanowisko w portalu klienta lub skontaktuj się z pomocą techniczną.",
        "concurrent_limit": "Zbyt wiele komputerów używa teraz tego klucza licencji. Zamknij aplikację na innym komputerze i spróbuj ponownie.",
        "not_activated": "Aktywacja na tym komputerze dobiegła końca. Uruchom aplikację ponownie, aby aktywować ją jeszcze raz.",
        "offline_active": "Ten komputer ma nadal ważny plik licencji offline, więc jego stanowiska nie można zwolnić, dopóki plik nie wygaśnie.",
        "release_limit": "Ta licencja była ostatnio zbyt często przenoszona między komputerami. Spróbuj później lub skontaktuj się z pomocą techniczną.",
        "locked": "Licencjonowanie tej aplikacji jest chwilowo wstrzymane. Spróbuj ponownie później.",
        "no_trial": "Wersje próbne nie są dostępne dla tej aplikacji.",
        "trial_limit": "Z Twojej sieci uruchomiono dziś zbyt wiele wersji próbnych. Spróbuj jutro lub kup licencję.",
        "offline_not_allowed": "Ta licencja nie pozwala na użycie offline.",
        "offline": "Nie można połączyć się z serwerem licencji. Sprawdź połączenie z internetem i spróbuj ponownie.",
        "grace_expired": "Aplikacja była offline zbyt długo. Połącz się z internetem, aby dalej z niej korzystać.",
        "rate_limited": "Zbyt wiele prób. Odczekaj minutę i spróbuj ponownie.",
        "clock": "Data i godzina na komputerze wyglądają na nieprawidłowe. Popraw je i spróbuj ponownie.",
        "bad_signature": "Nie udało się zweryfikować odpowiedzi serwera licencji. Coś może przechwytywać połączenie.",
        "bad_file": "To nie jest prawidłowy plik licencji dla tej aplikacji.",
        "ip_limit": "Ten klucz jest używany z zbyt wielu miejsc.",
        "blocked": "Ten komputer lub ta sieć została zablokowana.",
        "bad_session": "Logowanie do serwera licencji nie zostało ukończone. Spróbuj ponownie.",
        "bad_request": "Serwer licencji nie mógł odczytać żądania aplikacji. Zaktualizuj aplikację lub skontaktuj się z pomocą techniczną.",
        "tampered": "Wygląda na to, że ta kopia aplikacji została zmieniona. Zainstaluj ją ponownie z oficjalnego źródła.",
        "generic": "Weryfikacja licencji nie powiodła się ({reason}). Spróbuj ponownie lub skontaktuj się z pomocą techniczną.",
    },
    "zh": {
        "no_key": "尚未输入许可证密钥。",
        "invalid_key": "无法识别该许可证密钥，请检查是否有输入错误。",
        "banned": "此许可证密钥已被停用，请联系客服。",
        "expired": "此许可证已过期，请续费后继续使用。",
        "hwid_mismatch": "此许可证密钥已在另一台电脑上激活。",
        "seat_limit": "此许可证密钥已在允许的最大数量的电脑上激活。请在客户门户中释放一台，或联系客服。",
        "concurrent_limit": "目前使用此许可证密钥的电脑过多。请关闭另一台电脑上的应用后重试。",
        "not_activated": "这台电脑的激活已结束。请重启应用以重新激活。",
        "offline_active": "这台电脑有一个仍然有效的离线许可证文件，在文件过期前无法释放它的名额。",
        "release_limit": "此许可证最近在电脑之间转移过于频繁。请稍后再试或联系客服。",
        "locked": "此应用的授权服务暂时停用，请稍后再试。",
        "no_trial": "此应用不提供免费试用。",
        "trial_limit": "今天你的网络已开始过多次免费试用。请明天再试或购买许可证。",
        "offline_not_allowed": "此许可证不允许离线使用。",
        "offline": "无法连接到许可证服务器。请检查网络连接后重试。",
        "grace_expired": "应用离线时间过长。请联网后继续使用。",
        "rate_limited": "尝试次数过多。请等待一分钟后重试。",
        "clock": "你电脑的日期和时间似乎不正确。请更正后重试。",
        "bad_signature": "无法验证许可证服务器的响应，可能有程序在拦截连接。",
        "bad_file": "这不是适用于此应用的有效许可证文件。",
        "ip_limit": "此密钥在过多的地方被使用。",
        "blocked": "这台电脑或此网络已被屏蔽。",
        "bad_session": "未能完成与许可证服务器的登录，请重试。",
        "bad_request": "许可证服务器无法读取应用的请求。请更新应用或联系客服。",
        "tampered": "此应用副本似乎已被修改，请从官方来源重新安装。",
        "generic": "许可证校验失败（{reason}）。请重试或联系客服。",
    },
}
_language = "en"


def set_language(lang):
    """Language for explain() and LicenseError.user_message: en (default), fi, es, pl or zh. Missing text falls back to English."""
    global _language
    _language = (lang or "en")[:2].lower()
# bad_session is about one login attempt (a request delivered late or twice), not about the key.
NETWORK_REASONS = {"offline", "bad_response", "rate_limited", "bad_session"}
# Sign-out errors after which the server still counts this machine, so the key must be kept.
SEAT_STILL_HELD = {"release_limit", "offline_active", "bad_signature", "replay"}


def explain(reason, lang=None):
    """A sentence about `reason` that you can show your customer as-is."""
    tr = TRANSLATIONS.get((lang or _language)[:2].lower(), {})
    return tr.get(reason) or MESSAGES.get(reason) or tr.get("generic", GENERIC).replace("{reason}", str(reason))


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
        # urllib's timeout covers each read, not the whole request, so a server that sends a byte now
        # and then could hold us forever. A worker thread lets us stop waiting after `timeout`.
        out = []

        def work():
            try:
                out.append(self._send(path, body))
            except BaseException as e:
                out.append(e)
        t = threading.Thread(target=work, daemon=True)
        try:
            t.start()
        except RuntimeError:  # the interpreter is shutting down (close() in an atexit handler)
            work()
        else:
            t.join(self.timeout)
        res = out[0] if out else LicenseError("offline", "license server unreachable: timed out")
        if isinstance(res, BaseException):
            raise res
        return res

    def _send(self, path, body):
        end = None if self.timeout is None else time.monotonic() + self.timeout
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                     headers={"content-type": "application/json"}, method="POST")
        # A connection that breaks halfway through the reply is "couldn't reach the server" too.
        try:
            try:
                r = urllib.request.urlopen(req, timeout=self.timeout)
            except urllib.error.HTTPError as e:
                r = e  # an error status still carries a reply
            with r:
                raw = b""
                while len(raw) <= self.MAX_RESPONSE:
                    chunk = r.read1(65536)
                    if not chunk:
                        break
                    raw += chunk
                    if end is not None and time.monotonic() > end:
                        raise LicenseError("offline", "license server unreachable: timed out")
                status = r.getcode()
        except (OSError, http.client.HTTPException) as e:
            raise LicenseError("offline", f"license server unreachable: {e}")
        if len(raw) > self.MAX_RESPONSE:
            raise LicenseError("bad_response", "reply is too large")
        return status, raw.decode("utf-8", "replace")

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
        except (ValueError, RecursionError):
            raise LicenseError("bad_response", f"HTTP {status}")
        if not isinstance(env, dict) or not isinstance(env.get("data"), str) or not isinstance(env.get("sig"), str):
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
    def activate(self, key, machine_id, replaces=None):
        """`replaces`: the instance id this computer had at Lemon Squeezy. Its seat moves to `machine_id`."""
        try:
            return self._login(key, machine_id, replaces)
        except LicenseError as e:
            if e.reason != "bad_session":
                raise
        return self._login(key, machine_id, replaces)  # that login was lost, not the key: one fresh try

    def _login(self, key, machine_id, replaces=None):
        nonce = self._nonce()
        init = self._call("/init", {"nonce": nonce}, "init")
        if init.get("nonce") != nonce:
            raise LicenseError("replay", "init reply does not carry our nonce")
        body = {"key": key, "hwid": machine_id, "sessionid": init["sessionid"], "challenge": init["challenge"]}
        if isinstance(replaces, str) and replaces:
            body["replaces"] = replaces
        lic = self._call("/license", body, "license")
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
        """One re-check while the app runs. Leave `proof` out: a valid one must cover this call's
        nonce, which is made in here, so nothing you pass can match. It is kept so existing calls
        still work."""
        body = {"key": key, "hwid": machine_id}
        if proof:
            body["proof"] = proof
        hb = self._call_with_nonce("/heartbeat", body, "heartbeat")
        _check_bound(hb, key, machine_id)
        return {"plan": hb["plan"], "kind": hb.get("kind"), "features": hb.get("features") or [],
                "meta": hb.get("meta") or {}, "expires": hb["expires"] or None, "secret": base64.b64decode(hb["secret"])}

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
        except (ValueError, KeyError, TypeError, RecursionError):
            raise LicenseError("bad_file", "not a license file")
        if not isinstance(data, str) or not isinstance(sig, str):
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
                "meta": d.get("meta") or {}, "expires": d["expires"] or None, "valid_until": d["valid_until"]}


def _key_id(key):
    """Short fingerprint of a license key, as the server puts it in signed heartbeat replies. The
    server trims the key first."""
    return hashlib.sha256(key.strip().encode("utf-8")).hexdigest()[:32]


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
        "meta": lic.get("meta") or {}, "expires": lic["expires"] or None, "secret": base64.b64decode(lic["secret"]),
        "epoch": lic.get("epoch"), "seats": lic.get("seats"), "seats_used": lic.get("seats_used"),
        "concurrent": lic.get("concurrent"), "heartbeat_sec": lic.get("hb_interval") or 180,
    }


# ------------------------------------------------------------------------------------------------
# Machine id and cache folder helpers
# ------------------------------------------------------------------------------------------------
import platform  # noqa: E402
import re  # noqa: E402
import subprocess  # noqa: E402


def _raw_machine_id():
    """The OS's own install id: Windows MachineGuid, macOS IOPlatformUUID, Linux /etc/machine-id."""
    try:
        system = platform.system()
        if system == "Windows":
            # Full path: a bare "reg" would run a reg.exe lying in the current folder.
            reg = os.environ.get("SystemRoot", r"C:\Windows") + r"\System32\reg.exe"
            out = subprocess.run([reg, "query", r"HKLM\SOFTWARE\Microsoft\Cryptography", "/v", "MachineGuid", "/reg:64"],
                                 capture_output=True, text=True, timeout=5,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
            m = re.search(r"MachineGuid\s+REG_SZ\s+(\S+)", out, re.I)
            if m:
                return m.group(1)
        elif system == "Darwin":
            out = subprocess.run(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], capture_output=True, text=True, timeout=5).stdout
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
#   def on_revoked(e):                     # runs on a background thread, where sys.exit() and quit()
#       print(e.user_message)              # only end that thread: use os._exit() or tell your main loop
#       os._exit(2)
#   ks = Keystamp(SERVER, PRODUCT, PUBLIC_KEY, app_name="My App", on_revoked=on_revoked)
#   try:
#       lic = ks.check()                   # the key saved last time (works offline too)
#   except LicenseError:
#       lic = ks.activate(input("Key: "))  # first run
#   if lic.has("export"): enable_export()
#   ...                                    # later on, read ks.license (None once revoked), not `lic`
#   ks.close()                              # on exit: frees a floating seat
# ------------------------------------------------------------------------------------------------
DAY = 86400
MAX_MISSED = 3  # lost beats in a row a running session survives when it has no offline cache


class License:
    """Result of Keystamp.activate()/check(). `offline` is True when it came from the cache."""

    def __init__(self, key, d, offline=False, offline_until=None):
        self.key = key
        self.plan = d["plan"]
        self.kind = d.get("kind")
        self.features = list(d.get("features") or [])
        self.meta = dict(d.get("meta") or {})      # the seller's custom fields, signed with the reply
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
        self._pending = []     # logins waiting on the server, oldest first
        self._in_use = None    # the key whose seat this app is using
        self._last_full = 0    # when the last full login succeeded
        self._cached = False   # whether that login's reply is on disk
        self._missed = 0

    @property
    def saved_key(self):
        return self._load().get("key")

    def activate(self, key, replaces=None):
        """Check a key online and remember it. Raises LicenseError. `replaces`: the instance id this
        computer had at Lemon Squeezy, so it keeps its seat. Sent with this call only, never saved."""
        key = (key or "").strip()
        if not key:
            raise LicenseError("no_key")
        return self._login(self._begin(key), replaces=replaces)

    def check(self, key=None):
        """Re-check the saved key. Offline, the signed cache is accepted for offline_grace_days."""
        entered = bool(key)
        key = (key or self.saved_key or "").strip()
        if not key:
            raise LicenseError("no_key")
        return self._login(self._begin(key, entered), offline_ok=True)

    def start_trial(self):
        call = self._begin(None)
        try:
            call.key = self.client.start_trial(self.machine_id)["key"]
        except BaseException:
            self._end(call)
            raise
        if call.dropped:
            self._end(call)
            raise LicenseError("not_activated")
        return self._login(call)

    def deactivate(self):
        """Sign out: give this machine's seat back and forget the key. If the seat could not be given
        back (no connection, release_limit, offline_active) this raises and the key stays saved, so
        calling it again later can still free the seat. The license ends either way."""
        key = self.saved_key
        with self._lock:
            for c in self._pending:
                c.signed_out = True
            self.stop()
            self._in_use = None
        forget = False
        try:
            if key:
                self.client.deactivate(key, self.machine_id)
            forget = True
        except LicenseError as e:
            forget = e.is_refusal and e.reason not in SEAT_STILL_HELD
            raise
        finally:
            with self._lock:
                if self._in_use is None:  # else a new activate() finished while we waited: leave it alone
                    if forget:
                        self._save({}, key)  # not a key another copy switched to
                    self.license = None

    def close(self):
        """Call on exit. Floating licenses give their "running now" slot back."""
        with self._lock:
            self.stop()
            self._in_use = None
            lic = self.license
        if lic and lic.concurrent and not lic.offline:
            try:
                self.client.deactivate(lic.key, self.machine_id)
            except LicenseError:
                pass

    def stop(self):
        """End the background checks. An activate(), check() or start_trial() still waiting on the
        server raises not_activated instead of saving its result or reinstating the license."""
        with self._lock:
            for c in self._pending:
                c.dropped = True
            self._cancel_timer()

    # ---- internals -------------------------------------------------------------------------
    def _cancel_timer(self):
        with self._lock:
            self._gen += 1
            if self._timer:
                self._timer.cancel()
            self._timer = None

    def _begin(self, key, entered=True):
        call = _Call(key, entered)
        with self._lock:
            self._pending.append(call)
        return call

    def _end(self, call):
        with self._lock:
            self._pending.remove(call)

    def _login(self, call, offline_ok=False, replaces=None):
        key = call.key
        try:
            # Only when set: an app may have put its own two-argument activate() on the client.
            extra = {"replaces": replaces} if replaces else {}
            d = self.client.activate(key, self.machine_id, **extra)
        except LicenseError as e:
            with self._lock:
                self._end(call)
                if e.is_refusal:
                    self._save({"key": key}, key)  # no offline grace for a refused key
                    raise
                if call.dropped:
                    raise LicenseError("not_activated")
                if not offline_ok:
                    raise
                return self._use(self._from_cache(key))
        except BaseException:
            self._end(call)
            raise
        with self._lock:  # one step, so a background check of the old key can't land in between
            if not self._settle(call):
                self._save_login(call, d)
                return self._use(License(key, d))
        self._give_back(call, d)
        raise LicenseError("not_activated")

    def _settle(self, call):
        """Ends a login the server approved. True if its result must be dropped. Needs _lock."""
        if not call.dropped:
            for c in self._pending[:self._pending.index(call)]:
                if c.key != call.key:
                    c.dropped = True  # an older login for another key lost the race
        self._pending.remove(call)
        return call.dropped

    def _give_back(self, call, d):
        """A dropped login may have taken a seat. Give it back when nothing here uses it: always after
        a sign-out, otherwise only a floating slot (releasing a node-locked seat uses up one of the
        customer's limited moves)."""
        with self._lock:
            if self._in_use == call.key or any(c.key == call.key and not c.dropped for c in self._pending):
                return
        if call.signed_out or d.get("concurrent"):
            try:
                self.client.deactivate(call.key, self.machine_id)
            except LicenseError:
                pass

    def _relogin(self, key, gen):
        """A full login in the background. None if it no longer matters when the answer comes."""
        call = self._begin(key, False)
        try:
            d = self.client.activate(key, self.machine_id)
        except BaseException:
            self._end(call)
            raise
        with self._lock:
            late = self._settle(call)
            if not late:
                if gen != self._gen:
                    return None
                self._save_login(call, d)
                return License(key, d)
        self._give_back(call, d)
        return None

    def _save_login(self, call, d):
        self._last_full = time.time()
        only_if = () if call.entered else (call.key,)
        self._cached = self._save({"key": call.key, "envelope": d["_envelope"]}, *only_if) and self.grace_sec > 0

    def _use(self, lic):
        self.license = lic
        self._in_use = lic.key
        self._missed = 0
        if self.auto_heartbeat:
            self._schedule()
        return lic

    def _schedule(self):
        with self._lock:
            self._cancel_timer()
            lic = self.license
            sec = min(lic.heartbeat_sec, 60) if lic.offline else lic.heartbeat_sec
            self._timer = threading.Timer(sec, self._tick, args=(self._gen,))
            self._timer.daemon = True
            self._timer.start()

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
        # Offline start, or the last full login is a day old: do one so the cache stays fresh.
        full = cur.offline or abs(time.time() - self._last_full) > DAY
        try:
            try:
                if full:
                    nxt = self._relogin(cur.key, gen)
                    if nxt is None:
                        return
                else:
                    hb = self.client.heartbeat(cur.key, self.machine_id)
                    nxt = License(cur.key, dict(vars(cur), **hb))
                    if _terms(nxt) != _terms(cur):
                        # Renewed or changed: the reply on disk still has the old terms (say, the old
                        # expiry date), so replace it now. Until that works it doesn't count as a
                        # cache, and each beat retries.
                        with self._lock:
                            if gen != self._gen:
                                return
                            self.license = nxt
                            self._last_full = 0
                            self._cached = False
                        try:
                            nxt = self._relogin(cur.key, gen)
                            if nxt is None:
                                return
                        except Exception as ex:
                            if isinstance(ex, LicenseError) and ex.is_refusal:
                                raise
            except LicenseError:
                raise
            except Exception as ex:  # a reply we couldn't read counts as "couldn't reach the server"
                raise LicenseError("bad_response", str(ex))
            with self._lock:
                if gen != self._gen:
                    return  # signed out or restarted while we were waiting on the server
                changed = cur.offline or nxt.plan != cur.plan or nxt.features != cur.features
                self.license = nxt
                self._missed = 0
                self._schedule()
            if changed:
                self.on_change(nxt)
        except LicenseError as e:
            revoked = None
            with self._lock:
                if gen != self._gen:
                    return
                if e.is_refusal:
                    self._save({"key": cur.key}, cur.key)
                    self.license = self._in_use = None
                    self._gen += 1
                    revoked = e
                else:
                    # If the current license isn't on disk (grace 0, unwritable folder, terms that just
                    # changed), first ride out a brief outage on what the server said last.
                    self._missed += 1
                    try:
                        if cur.offline or self._cached or self._missed > MAX_MISSED:
                            cached = self._from_cache(cur.key)
                            if not cur.offline:
                                self.license = cached
                        self._schedule()
                    except LicenseError as ge:
                        self.license = self._in_use = None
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
        except (LicenseError, KeyError, TypeError, AttributeError):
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
        for left in range(4, -1, -1):
            try:
                with open(self.cache_file) as fh:
                    j = json.load(fh)
                return j if isinstance(j, dict) else {}
            except (OSError, ValueError) as e:
                # Windows locks the file for a moment while another copy of the app replaces it.
                if os.name != "nt" or isinstance(e, FileNotFoundError) or not left:
                    return {}
                time.sleep(0.02)

    def _save(self, obj, *only_if):
        """Saves `obj`, or with `only_if` only while that key is still the saved one. Look and write are
        one step: a copy of the app that saves another key meanwhile waits for the lock file, or we do."""
        # shortcut: two copies clearing the same crashed lock at the same instant can both get in; use a system file lock if that ever matters
        lock = self.cache_file + ".lock"
        mine, odd = False, 0
        for _ in range(50):  # at most a second, then without it
            try:
                os.makedirs(self.cache_dir, mode=0o700, exist_ok=True)
                os.close(os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
                mine = True
                break
            except OSError:
                try:
                    if abs(time.time() - os.stat(lock).st_mtime) > 5:
                        os.unlink(lock)  # left by a crash
                    odd = 0
                except OSError:  # just released, or this folder takes no new files
                    odd += 1
                    if odd == 5:
                        break
                time.sleep(0.02)
        try:
            return (not only_if or self.saved_key == only_if[0]) and self._write(obj)
        finally:
            if mine:
                try:
                    os.unlink(lock)
                except OSError:
                    pass

    def _write(self, obj):
        """Writes a new file and renames it over the old one, so a full disk or a crash halfway can't
        lose the saved key. Returns whether `obj` is on disk."""
        if self.grace_sec == 0:
            obj.pop("envelope", None)
        text = json.dumps(obj).encode()
        tmp = "%s.tmp%s" % (self.cache_file, os.urandom(6).hex())
        try:
            os.makedirs(self.cache_dir, mode=0o700, exist_ok=True)
            _write_owner_only(tmp, os.O_CREAT | os.O_EXCL, text)
            _rename_over(tmp, self.cache_file)
            return True
        except OSError as e:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            # Another program has the file open (Windows), or only the file is writable, not its
            # folder: overwrite it in place. Removing an approval or a key must also work when the
            # disk is full.
            if "envelope" in obj and not isinstance(e, PermissionError):
                return False
            try:
                _write_owner_only(self.cache_file, 0, text)
                return True
            except OSError:
                return False


def _terms(lic):
    """What a renewal, upgrade or downgrade changes."""
    return lic.expires, lic.plan, lic.kind, lic.features


class _Call:
    """One activate(), check() or start_trial() that is waiting on the server."""

    def __init__(self, key, entered):
        self.key = key
        # A key the user just typed, or a new trial. A re-check must not undo what another copy of the
        # app did meanwhile: switch to a new key, or sign out.
        self.entered = entered
        self.dropped = False
        self.signed_out = False


def _write_owner_only(path, flags, data):
    fd = os.open(path, os.O_WRONLY | getattr(os, "O_BINARY", 0) | flags, 0o600)
    with os.fdopen(fd, "wb") as fh:
        if hasattr(os, "fchmod"):
            os.fchmod(fh.fileno(), 0o600)  # an existing file keeps its old mode otherwise
        fh.write(data)
        fh.truncate()  # an existing file may be longer
        fh.flush()
        try:
            os.fsync(fh.fileno())
        except OSError:
            pass  # some file systems can't


def _rename_over(src, dst):
    # Windows refuses to replace a file while another program has it open, usually only for a moment.
    for left in range(4, -1, -1):
        try:
            return os.replace(src, dst)
        except PermissionError:
            if os.name != "nt" or not left:
                raise
            time.sleep(0.02)
