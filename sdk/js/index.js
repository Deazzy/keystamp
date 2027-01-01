'use strict';
// Keystamp JavaScript client SDK (Node 18+). Zero dependencies.
//
//   const { LicenseClient } = require('./sdk/js');
//   const client = new LicenseClient({
//     server: 'https://licenses.example.com',
//     product: 'myapp',
//     publicKey: 'BASE64-PUBLIC-KEY-FROM-`admin product create`',
//   });
//   const lic = await client.activate(userKey, machineId);   // throws LicenseError if refused
//   console.log(lic.plan, lic.expires);
//   client.startHeartbeat(userKey, machineId, { onRevoked: (err) => process.exit(1) });
//   if (lic.features.includes('export')) enableExport();
//   await client.deactivate(userKey, machineId);              // on exit: frees a floating seat
//
//   const { key } = await client.startTrial(machineId);         // free trial for this machine
//   const file = await client.requestOfflineLicense(key, id);   // save it; then, with no network:
//   const offline = client.verifyLicenseFile(file, machineId);  // throws if forged/expired/other PC
//
// What it checks for you, on every reply:
//   1. the Ed25519 signature is valid for YOUR product's public key (a fake server can't forge it)
//   2. the reply names your product and the right message type
//   3. the reply echoes the random nonce this call just generated (a recorded old reply is refused)
//   4. the login reply echoes the one-time challenge from this login

const crypto = require('node:crypto');

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DEFAULT_SEAL_MAGIC = 'KEYSTAMP-SEAL-v1';

// Plain-English text for every reason code, safe to show to your customers.
const MESSAGES = {
  no_key: 'No license key has been entered yet.',
  invalid_key: "That license key wasn't recognised. Check it for typos.",
  banned: 'This license key has been disabled. Please contact support.',
  expired: 'This license has expired. Renew it to keep using the app.',
  hwid_mismatch: 'This license key is already activated on another computer.',
  seat_limit: 'This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support.',
  concurrent_limit: 'Too many computers are using this license key right now. Close the app on another computer and try again.',
  not_activated: "This computer's activation has ended. Restart the app to activate again.",
  offline_active: "This computer has an offline license file that is still valid, so its seat can't be released until the file expires.",
  release_limit: 'This license has been moved between computers too often recently. Please try again later or contact support.',
  locked: 'Licensing for this app is paused for the moment. Please try again later.',
  no_trial: "Free trials aren't available for this app.",
  trial_limit: "Too many free trials were started from your network today. Try again tomorrow or buy a license.",
  offline_not_allowed: "This license doesn't allow offline use.",
  offline: "Can't reach the license server. Check your internet connection and try again.",
  grace_expired: 'The app has been offline for too long. Connect to the internet to keep using it.',
  rate_limited: 'Too many attempts. Wait a minute and try again.',
  clock: "Your computer's date and time look wrong. Correct them and try again.",
  bad_signature: "The license server's reply could not be verified. Something may be intercepting the connection.",
  bad_file: "That isn't a valid license file for this app.",
  ip_limit: 'This key is being used from too many places.',
  blocked: 'This computer or network has been blocked.',
  bad_session: "The sign-in to the license server didn't complete. Please try again.",
  bad_request: "The license server couldn't read the app's request. Please update the app or contact support.",
  tampered: "This copy of the app seems to have been changed. Reinstall it from the official source.",
};
const GENERIC = 'The license check failed ({reason}). Please try again or contact support.';
// Translated messages (machine-translated; needs a native speaker review). English is the fallback.
const TRANSLATIONS = {
  fi: {
    no_key: "Lisenssiavainta ei ole vielä syötetty.",
    invalid_key: "Lisenssiavainta ei tunnistettu. Tarkista kirjoitusvirheet.",
    banned: "Tämä lisenssiavain on poistettu käytöstä. Ota yhteys tukeen.",
    expired: "Lisenssi on vanhentunut. Uusi se jatkaaksesi sovelluksen käyttöä.",
    hwid_mismatch: "Tämä lisenssiavain on jo aktivoitu toisella tietokoneella.",
    seat_limit: "Tämä lisenssiavain on jo aktivoitu suurimmalla sallitulla määrällä tietokoneita. Vapauta paikka asiakasportaalissa tai ota yhteys tukeen.",
    concurrent_limit: "Liian monta tietokonetta käyttää tätä lisenssiavainta juuri nyt. Sulje sovellus toisella tietokoneella ja yritä uudelleen.",
    not_activated: "Tämän tietokoneen aktivointi on päättynyt. Käynnistä sovellus uudelleen aktivoidaksesi sen.",
    offline_active: "Tällä tietokoneella on voimassa oleva offline-lisenssitiedosto, joten sen paikkaa ei voi vapauttaa ennen tiedoston vanhenemista.",
    release_limit: "Tätä lisenssiä on siirretty tietokoneelta toiselle liian usein viime aikoina. Yritä myöhemmin uudelleen tai ota yhteys tukeen.",
    locked: "Tämän sovelluksen lisensointi on hetkeksi keskeytetty. Yritä myöhemmin uudelleen.",
    no_trial: "Ilmaiskokeilut eivät ole käytettävissä tälle sovellukselle.",
    trial_limit: "Verkostasi aloitettiin tänään liian monta ilmaiskokeilua. Yritä huomenna uudelleen tai osta lisenssi.",
    offline_not_allowed: "Tämä lisenssi ei salli offline-käyttöä.",
    offline: "Lisenssipalvelimeen ei saada yhteyttä. Tarkista internetyhteytesi ja yritä uudelleen.",
    grace_expired: "Sovellus on ollut offline-tilassa liian kauan. Muodosta internetyhteys jatkaaksesi käyttöä.",
    rate_limited: "Liian monta yritystä. Odota minuutti ja yritä uudelleen.",
    clock: "Tietokoneesi päivämäärä ja kellonaika näyttävät väärältä. Korjaa ne ja yritä uudelleen.",
    bad_signature: "Lisenssipalvelimen vastausta ei voitu todentaa. Jokin saattaa siepata yhteyttä.",
    bad_file: "Tämä ei ole kelvollinen lisenssitiedosto tälle sovellukselle.",
    ip_limit: "Tätä avainta käytetään liian monesta paikasta.",
    blocked: "Tämä tietokone tai verkko on estetty.",
    bad_session: "Kirjautuminen lisenssipalvelimeen jäi kesken. Yritä uudelleen.",
    bad_request: "Lisenssipalvelin ei ymmärtänyt sovelluksen pyyntöä. Päivitä sovellus tai ota yhteys tukeen.",
    tampered: "Tätä sovelluksen kopiota on ilmeisesti muutettu. Asenna se uudelleen virallisesta lähteestä.",
    generic: "Lisenssitarkistus epäonnistui ({reason}). Yritä uudelleen tai ota yhteys tukeen.",
  },
  es: {
    no_key: "Todavía no se ha introducido ninguna clave de licencia.",
    invalid_key: "No se reconoció esa clave de licencia. Comprueba que no tenga errores.",
    banned: "Esta clave de licencia ha sido desactivada. Ponte en contacto con soporte.",
    expired: "Esta licencia ha caducado. Renuévala para seguir usando la aplicación.",
    hwid_mismatch: "Esta clave de licencia ya está activada en otro equipo.",
    seat_limit: "Esta clave de licencia ya está activada en el máximo de equipos. Libera uno en el portal del cliente o contacta con soporte.",
    concurrent_limit: "Demasiados equipos están usando esta clave de licencia ahora mismo. Cierra la aplicación en otro equipo e inténtalo de nuevo.",
    not_activated: "La activación de este equipo ha terminado. Reinicia la aplicación para activarla de nuevo.",
    offline_active: "Este equipo tiene un archivo de licencia sin conexión aún válido, así que su puesto no se puede liberar hasta que caduque.",
    release_limit: "Esta licencia se ha movido entre equipos demasiadas veces recientemente. Inténtalo más tarde o contacta con soporte.",
    locked: "El licenciamiento de esta aplicación está en pausa por el momento. Inténtalo más tarde.",
    no_trial: "Las pruebas gratuitas no están disponibles para esta aplicación.",
    trial_limit: "Hoy se iniciaron demasiadas pruebas gratuitas desde tu red. Inténtalo mañana o compra una licencia.",
    offline_not_allowed: "Esta licencia no permite el uso sin conexión.",
    offline: "No se puede conectar con el servidor de licencias. Comprueba tu conexión a internet e inténtalo de nuevo.",
    grace_expired: "La aplicación ha estado sin conexión demasiado tiempo. Conéctate a internet para seguir usándola.",
    rate_limited: "Demasiados intentos. Espera un minuto e inténtalo de nuevo.",
    clock: "La fecha y la hora de tu equipo parecen incorrectas. Corrígelas e inténtalo de nuevo.",
    bad_signature: "No se pudo verificar la respuesta del servidor de licencias. Algo podría estar interceptando la conexión.",
    bad_file: "Ese no es un archivo de licencia válido para esta aplicación.",
    ip_limit: "Esta clave se está usando desde demasiados lugares.",
    blocked: "Este equipo o esta red ha sido bloqueado.",
    bad_session: "No se completó el inicio de sesión en el servidor de licencias. Inténtalo de nuevo.",
    bad_request: "El servidor de licencias no pudo leer la solicitud de la aplicación. Actualiza la aplicación o contacta con soporte.",
    tampered: "Parece que esta copia de la aplicación ha sido modificada. Vuelve a instalarla desde la fuente oficial.",
    generic: "La comprobación de licencia falló ({reason}). Inténtalo de nuevo o contacta con soporte.",
  },
  pl: {
    no_key: "Nie wpisano jeszcze klucza licencji.",
    invalid_key: "Nie rozpoznano tego klucza licencji. Sprawdź, czy nie ma literówek.",
    banned: "Ten klucz licencji został wyłączony. Skontaktuj się z pomocą techniczną.",
    expired: "Ta licencja wygasła. Odnów ją, aby dalej korzystać z aplikacji.",
    hwid_mismatch: "Ten klucz licencji jest już aktywowany na innym komputerze.",
    seat_limit: "Ten klucz licencji jest już aktywowany na maksymalnej liczbie komputerów. Zwolnij jedno stanowisko w portalu klienta lub skontaktuj się z pomocą techniczną.",
    concurrent_limit: "Zbyt wiele komputerów używa teraz tego klucza licencji. Zamknij aplikację na innym komputerze i spróbuj ponownie.",
    not_activated: "Aktywacja na tym komputerze dobiegła końca. Uruchom aplikację ponownie, aby aktywować ją jeszcze raz.",
    offline_active: "Ten komputer ma nadal ważny plik licencji offline, więc jego stanowiska nie można zwolnić, dopóki plik nie wygaśnie.",
    release_limit: "Ta licencja była ostatnio zbyt często przenoszona między komputerami. Spróbuj później lub skontaktuj się z pomocą techniczną.",
    locked: "Licencjonowanie tej aplikacji jest chwilowo wstrzymane. Spróbuj ponownie później.",
    no_trial: "Wersje próbne nie są dostępne dla tej aplikacji.",
    trial_limit: "Z Twojej sieci uruchomiono dziś zbyt wiele wersji próbnych. Spróbuj jutro lub kup licencję.",
    offline_not_allowed: "Ta licencja nie pozwala na użycie offline.",
    offline: "Nie można połączyć się z serwerem licencji. Sprawdź połączenie z internetem i spróbuj ponownie.",
    grace_expired: "Aplikacja była offline zbyt długo. Połącz się z internetem, aby dalej z niej korzystać.",
    rate_limited: "Zbyt wiele prób. Odczekaj minutę i spróbuj ponownie.",
    clock: "Data i godzina na komputerze wyglądają na nieprawidłowe. Popraw je i spróbuj ponownie.",
    bad_signature: "Nie udało się zweryfikować odpowiedzi serwera licencji. Coś może przechwytywać połączenie.",
    bad_file: "To nie jest prawidłowy plik licencji dla tej aplikacji.",
    ip_limit: "Ten klucz jest używany z zbyt wielu miejsc.",
    blocked: "Ten komputer lub ta sieć została zablokowana.",
    bad_session: "Logowanie do serwera licencji nie zostało ukończone. Spróbuj ponownie.",
    bad_request: "Serwer licencji nie mógł odczytać żądania aplikacji. Zaktualizuj aplikację lub skontaktuj się z pomocą techniczną.",
    tampered: "Wygląda na to, że ta kopia aplikacji została zmieniona. Zainstaluj ją ponownie z oficjalnego źródła.",
    generic: "Weryfikacja licencji nie powiodła się ({reason}). Spróbuj ponownie lub skontaktuj się z pomocą techniczną.",
  },
  zh: {
    no_key: "尚未输入许可证密钥。",
    invalid_key: "无法识别该许可证密钥，请检查是否有输入错误。",
    banned: "此许可证密钥已被停用，请联系客服。",
    expired: "此许可证已过期，请续费后继续使用。",
    hwid_mismatch: "此许可证密钥已在另一台电脑上激活。",
    seat_limit: "此许可证密钥已在允许的最大数量的电脑上激活。请在客户门户中释放一台，或联系客服。",
    concurrent_limit: "目前使用此许可证密钥的电脑过多。请关闭另一台电脑上的应用后重试。",
    not_activated: "这台电脑的激活已结束。请重启应用以重新激活。",
    offline_active: "这台电脑有一个仍然有效的离线许可证文件，在文件过期前无法释放它的名额。",
    release_limit: "此许可证最近在电脑之间转移过于频繁。请稍后再试或联系客服。",
    locked: "此应用的授权服务暂时停用，请稍后再试。",
    no_trial: "此应用不提供免费试用。",
    trial_limit: "今天你的网络已开始过多次免费试用。请明天再试或购买许可证。",
    offline_not_allowed: "此许可证不允许离线使用。",
    offline: "无法连接到许可证服务器。请检查网络连接后重试。",
    grace_expired: "应用离线时间过长。请联网后继续使用。",
    rate_limited: "尝试次数过多。请等待一分钟后重试。",
    clock: "你电脑的日期和时间似乎不正确。请更正后重试。",
    bad_signature: "无法验证许可证服务器的响应，可能有程序在拦截连接。",
    bad_file: "这不是适用于此应用的有效许可证文件。",
    ip_limit: "此密钥在过多的地方被使用。",
    blocked: "这台电脑或此网络已被屏蔽。",
    bad_session: "未能完成与许可证服务器的登录，请重试。",
    bad_request: "许可证服务器无法读取应用的请求。请更新应用或联系客服。",
    tampered: "此应用副本似乎已被修改，请从官方来源重新安装。",
    generic: "许可证校验失败（{reason}）。请重试或联系客服。",
  },
};
// Language for userMessage and explain(): 'en' (default), 'fi', 'es', 'pl' or 'zh'. Anything missing falls back to English.
let language = 'en';
const langOf = (l) => String(l || language).slice(0, 2).toLowerCase();
function setLanguage(lang) { language = langOf(lang || 'en'); }
function explain(reason, lang) {
  const tr = TRANSLATIONS[langOf(lang)] || {};
  return tr[reason] || MESSAGES[reason] || (tr.generic || GENERIC).replace('{reason}', reason);
}

class LicenseError extends Error {
  constructor(reason, message) {
    super(message || explain(reason));
    this.name = 'LicenseError';
    this.reason = reason;            // machine-readable code, e.g. invalid_key, banned, expired, seat_limit, offline
    this.userMessage = explain(reason); // a sentence you can show your customer as-is
  }
  // True when the server definitely said no (as opposed to "couldn't reach it").
  get isRefusal() { return !NETWORK_REASONS.has(this.reason); }
}
// bad_session is about one login attempt (a request delivered late or twice), not about the key.
const NETWORK_REASONS = new Set(['offline', 'bad_response', 'rate_limited', 'bad_session']);
// Sign-out errors after which the server still counts this machine, so the key must be kept.
const SEAT_STILL_HELD = new Set(['release_limit', 'offline_active', 'bad_signature', 'replay']);
// Real replies are a few KB. Stop reading anything far bigger instead of filling the app's memory.
const MAX_REPLY = 1 << 20;
async function readText(r) {
  if (!r.body || !r.body.getReader) return r.text(); // a custom fetchImpl
  const reader = r.body.getReader();
  const chunks = [];
  let size = 0;
  for (let x = await reader.read(); !x.done; x = await reader.read()) {
    size += x.value.length;
    if (size > MAX_REPLY) {
      reader.cancel().catch(() => {});
      throw new LicenseError('bad_response', 'reply is too large');
    }
    chunks.push(x.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
// Short fingerprint of a license key, as the server puts it in signed heartbeat replies. The server
// trims the key first.
const keyId = (key) => crypto.createHash('sha256').update(String(key).trim(), 'utf8').digest('hex').slice(0, 32);

class LicenseClient {
  constructor({ server, product, publicKey, fetchImpl = globalThis.fetch, timeoutMs = 10_000, version, branch } = {}) {
    if (!server || !product || !publicKey) throw new Error('LicenseClient needs { server, product, publicKey }');
    const raw = Buffer.from(publicKey, 'base64');
    if (raw.length !== 32) throw new Error('publicKey must be the 32-byte Ed25519 key, base64');
    this.base = String(server).replace(/\/+$/, '') + `/v1/products/${encodeURIComponent(product)}`;
    this.product = product;
    this.pub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.appVersion = version ? { version: String(version), branch: String(branch || 'stable') } : null; // lets the server announce updates
    this._hb = null;
  }

  // POST to the server and return { status, text }. A connection that breaks halfway through the
  // reply is "couldn't reach the server" too, so the offline grace applies.
  async _post(path, body) {
    try {
      const r = await this.fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(this.appVersion ? { ...body, ...this.appVersion } : body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { status: r.status, text: await readText(r) };
    } catch (e) {
      if (e instanceof LicenseError) throw e;
      throw new LicenseError('offline', `license server unreachable: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
    }
  }

  // The one way every reply is read: check the signature, then that it answers this product and
  // one of the expected request types. Returns the signed payload; `_env` is the signed original
  // (for the offline cache) and `_text` the reply exactly as received (for license files).
  async _call(path, body, expectTypes) {
    const { status, text } = await this._post(path, body);
    let env; try { env = JSON.parse(text); } catch { env = null; }
    if (!env || typeof env.data !== 'string' || typeof env.sig !== 'string') {
      throw new LicenseError(status === 429 ? 'rate_limited' : 'bad_response', env && env.error ? String(env.error) : `HTTP ${status}`);
    }
    const ok = crypto.verify(null, Buffer.from(env.data, 'utf8'), this.pub, Buffer.from(env.sig, 'base64'));
    if (!ok) throw new LicenseError('bad_signature', 'reply was not signed by the license server');
    const msg = JSON.parse(env.data);
    if (![].concat(expectTypes).includes(msg.t) || msg.product !== this.product) throw new LicenseError('bad_response', 'reply is for a different request');
    Object.defineProperty(msg, '_env', { value: env });
    Object.defineProperty(msg, '_text', { value: text });
    return msg;
  }

  // Calls that carry a nonce (everything except a license login) all end the same way: the reply
  // must echo our nonce, and a refusal becomes a LicenseError with the server's reason.
  async _callWithNonce(path, body, expectTypes) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const msg = await this._call(path, { ...body, nonce }, expectTypes);
    if (msg.nonce !== nonce) throw new LicenseError('replay', `${path.slice(1)} reply does not carry our nonce`);
    if (msg.status !== 'ok') throw new LicenseError(msg.reason || 'refused');
    return msg;
  }

  // Full login: init (get a one-time challenge) then license (check the key on this machine).
  // Resolves { plan, kind, features[], expires (Date|null), secret (Buffer K), epoch, seats,
  //            seatsUsed, concurrent, heartbeatSec }.
  // `options.replaces`: the Lemon Squeezy instance id an older version of the app saved on this
  // computer. This machine takes over that activation's seat instead of needing a free one.
  async activate(key, machineId, options) {
    const replaces = options?.replaces;
    try { return await this._login(key, machineId, replaces); } catch (e) {
      if (!(e instanceof LicenseError) || e.reason !== 'bad_session') throw e;
      return this._login(key, machineId, replaces); // that login was lost, not the key: one fresh try
    }
  }

  async _login(key, machineId, replaces) {
    const nonce = crypto.randomBytes(32).toString('base64');
    const init = await this._call('/init', { nonce }, 'init');
    if (init.nonce !== nonce) throw new LicenseError('replay', 'init reply does not carry our nonce');

    const lic = await this._call('/license', {
      key, hwid: machineId, sessionid: init.sessionid, challenge: init.challenge,
      replaces: (typeof replaces === 'string' && replaces) || undefined, // undefined is left out of the JSON
    }, 'license');
    // A refusal only echoes the challenge; an approval must echo both the challenge and our nonce.
    if (lic.challenge !== init.challenge || (lic.status === 'ok' && lic.nonce !== nonce)) {
      throw new LicenseError('replay', 'license reply does not match this login');
    }
    if (lic.status !== 'ok') throw new LicenseError(lic.reason || 'refused');
    if (lic.hwid !== machineId) throw new LicenseError('replay', 'license reply is for another machine');
    const out = licenseFromSigned(lic);
    Object.defineProperty(out, '_env', { value: lic._env });
    return out;
  }

  // One re-check while the app runs. Resolves { plan, expires, secret } or throws LicenseError.
  // Don't use `proof`: a valid one must cover this call's nonce, which is made in here, so nothing
  // you pass can match. It is kept so existing calls still work.
  async heartbeat(key, machineId, proof = undefined) {
    const hb = await this._callWithNonce('/heartbeat', { key, hwid: machineId, proof }, 'heartbeat');
    // The signed reply names the machine and key it approved; it must be ours. (Servers from before
    // this check don't send the fields, so their absence is allowed.)
    if ('hwid' in hb && hb.hwid !== machineId) throw new LicenseError('replay', 'heartbeat reply is for another machine');
    if ('kid' in hb && hb.kid !== keyId(key)) throw new LicenseError('replay', 'heartbeat reply is for another license');
    return { plan: hb.plan, kind: hb.kind, features: hb.features || [], meta: hb.meta || {}, expires: hb.expires ? new Date(hb.expires * 1000) : null, secret: Buffer.from(hb.secret, 'base64'), update: hb.update || null };
  }

  // Give this machine's seat back (call when the app exits, for floating licenses, or when the
  // user wants to move the license to another PC).
  async deactivate(key, machineId) {
    this.stopHeartbeat();
    await this._callWithNonce('/deactivate', { key, hwid: machineId }, 'deactivate');
    return true;
  }

  // Start (or resume) the free trial for this machine. Resolves { key, expires (Date|null) }.
  // Then call activate(key, machineId) like any other key.
  async startTrial(machineId) {
    const r = await this._callWithNonce('/trial', { hwid: machineId }, 'trial');
    if (r.hwid !== machineId) throw new LicenseError('replay', 'trial reply is for another machine');
    return { key: r.key, expires: r.expires ? new Date(r.expires * 1000) : null, existing: r.existing };
  }

  // Activate this machine and get a signed license file (a string) to store on disk.
  async requestOfflineLicense(key, machineId) {
    // Success is the license file itself (type 'offline', no nonce: it's meant to be stored);
    // a refusal is a signed 'offline_refused' reply that echoes our nonce.
    const nonce = crypto.randomBytes(16).toString('base64');
    const msg = await this._call('/offline', { key, hwid: machineId, nonce }, ['offline', 'offline_refused']);
    if (msg.t === 'offline_refused') {
      if (msg.nonce !== nonce) throw new LicenseError('replay', 'offline reply does not carry our nonce');
      throw new LicenseError(msg.reason || 'refused');
    }
    this.verifyLicenseFile(msg._text, machineId); // never store something we can't verify
    return msg._text;
  }

  // Check a license file with NO network: signature, product, machine and dates.
  // Returns { key, plan, kind, features, expires, validUntil } or throws LicenseError.
  verifyLicenseFile(fileText, machineId, now = new Date()) {
    let env;
    try { env = JSON.parse(fileText); } catch { throw new LicenseError('bad_file', 'not a license file'); }
    if (!env || typeof env.data !== 'string' || typeof env.sig !== 'string') throw new LicenseError('bad_file', 'not a license file');
    if (!crypto.verify(null, Buffer.from(env.data, 'utf8'), this.pub, Buffer.from(env.sig, 'base64'))) {
      throw new LicenseError('bad_signature', 'license file was not signed by the license server');
    }
    const d = JSON.parse(env.data);
    if (d.t !== 'offline' || d.product !== this.product) throw new LicenseError('bad_file', 'license file is for another product');
    if (d.hwid !== machineId) throw new LicenseError('hwid_mismatch', 'license file is for another machine');
    const t = Math.floor(now.getTime() / 1000);
    if (d.issued > t + 86_400) throw new LicenseError('clock', 'system clock is behind the license issue date');
    if (d.valid_until < t) throw new LicenseError('expired', 'license file has expired; reconnect to renew it');
    return { key: d.key, plan: d.plan, kind: d.kind, features: d.features || [], meta: d.meta || {}, expires: d.expires ? new Date(d.expires * 1000) : null,
             validUntil: new Date(d.valid_until * 1000) };
  }

  // Re-check every `intervalSec`. A definite refusal (banned/expired/...) calls onRevoked.
  // Network errors are tolerated up to `maxMissed` times in a row (so a Wi-Fi blip doesn't
  // kill the app), then onRevoked is called with reason 'offline'.
  startHeartbeat(key, machineId, { intervalSec = 180, maxMissed = 3, onRevoked = () => {}, onOk = () => {} } = {}) {
    this.stopHeartbeat();
    let missed = 0;
    const tick = async () => {
      try {
        const r = await this.heartbeat(key, machineId);
        if (this._hb !== timer) return; // stopped or replaced while we waited on the server
        missed = 0;
        onOk(r);
      } catch (e) {
        if (this._hb !== timer) return;
        const definite = e instanceof LicenseError && e.isRefusal;
        if (definite) { this.stopHeartbeat(); return onRevoked(e); }
        if (++missed >= maxMissed) { this.stopHeartbeat(); return onRevoked(new LicenseError('offline', 'license server unreachable')); }
      }
    };
    const timer = setInterval(tick, intervalSec * 1000);
    this._hb = timer;
    if (this._hb.unref) this._hb.unref();
    return this._hb;
  }

  stopHeartbeat() { if (this._hb) clearInterval(this._hb); this._hb = null; }
}

function licenseFromSigned(lic) {
  return {
    plan: lic.plan,
    kind: lic.kind,
    features: lic.features || [],
    meta: lic.meta || {}, // the seller's custom fields from the policy or key, signed like the rest
    expires: lic.expires ? new Date(lic.expires * 1000) : null,
    secret: Buffer.from(lic.secret, 'base64'),
    epoch: lic.epoch,
    seats: lic.seats,
    seatsUsed: lic.seats_used,
    concurrent: lic.concurrent,
    heartbeatSec: lic.hb_interval || 180,
    update: lic.update || null, // { version, sha256, size, notes } when a newer release is available
  };
}

// Unlock a blob sealed with `admin seal` using the secret K from a successful activate().
// Returns the plaintext Buffer, or null if K is wrong or the blob was tampered with.
function unseal({ nonce, data, tag }, K, magic = DEFAULT_SEAL_MAGIC) {
  // `admin seal` always makes a 16-byte nonce. Refuse anything else before doing any work: the tag
  // has no length marker between nonce and plaintext, so a longer nonce could hide a swap.
  if (!nonce || nonce.length !== 16 || !data || !tag) return null;
  const sha = (...b) => { const h = crypto.createHash('sha256'); for (const x of b) h.update(x); return h.digest(); };
  const out = Buffer.alloc(data.length);
  for (let i = 0; i * 32 < data.length; i++) {
    const ctr = Buffer.alloc(4); ctr.writeUInt32LE(i, 0);
    const block = sha(K, nonce, ctr);
    for (let j = 0; j < 32 && i * 32 + j < data.length; j++) out[i * 32 + j] = data[i * 32 + j] ^ block[j];
  }
  const expect = sha(Buffer.from(magic), K, nonce, out);
  return expect.length === tag.length && crypto.timingSafeEqual(expect, tag) ? out : null;
}

// ---------------------------------------------------------------------------------------------
// Machine id and cache folder helpers (also used by the high-level Keystamp class below).
// ---------------------------------------------------------------------------------------------
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The OS's own install id: Windows MachineGuid, macOS IOPlatformUUID, Linux /etc/machine-id.
// Returns null if none could be read.
function rawMachineId() {
  const { execFileSync } = require('node:child_process');
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true });
  try {
    if (process.platform === 'win32') {
      // Full path: a bare "reg" would run a reg.exe lying in the current folder.
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(run(`${process.env.SystemRoot || String.raw`C:\Windows`}\\System32\\reg.exe`, ['query', String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`, '/v', 'MachineGuid', '/reg:64']));
      if (m) return m[1];
    } else if (process.platform === 'darwin') {
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']));
      if (m) return m[1];
    } else {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v; } catch {}
      }
    }
  } catch {}
  return null;
}

// Where an app should keep its license cache: %LOCALAPPDATA%\<app>, ~/Library/Application Support/<app>,
// or $XDG_CONFIG_HOME/<app> (~/.config/<app>).
function defaultCacheDir(appName) {
  const home = os.homedir();
  let base;
  if (process.platform === 'win32') base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  else if (process.platform === 'darwin') base = path.join(home, 'Library', 'Application Support');
  else base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, appName);
}

// A stable id for this computer, scoped to one product: hex(SHA-256("keystamp:" + product + ":" + raw))[0:32].
// Every Keystamp SDK computes it the same way. If the OS id can't be read, a random id is created
// once and kept in `fallbackDir`.
function machineId(product, fallbackDir) {
  let raw = rawMachineId();
  if (!raw) {
    const dir = fallbackDir || defaultCacheDir(product);
    const f = path.join(dir, 'machine-id');
    try { raw = fs.readFileSync(f, 'utf8').trim(); } catch {}
    if (!raw) {
      raw = crypto.randomBytes(16).toString('hex');
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, raw, { mode: 0o600 }); } catch {}
    }
  }
  return crypto.createHash('sha256').update(`keystamp:${product}:${raw}`).digest('hex').slice(0, 32);
}

// ---------------------------------------------------------------------------------------------
// Keystamp: the easy way. One object that remembers the key, works offline for a grace period,
// re-checks in the background and tells you when the license goes away.
//
//   const ks = new Keystamp({ server, product, publicKey, appName: 'My App' });
//   let lic;
//   try { lic = await ks.check(); }                      // the key saved last time (works offline too)
//   catch { lic = await ks.activate(askUserForKey()); }  // first run: activate and save the key
//   if (lic.has('export')) enableExport();
//   ks.on('revoked', (err) => { showMessage(err.userMessage); quit(); });
//   await ks.close();   // before quitting (SIGINT, Electron's before-quit): frees a floating seat.
//                       // Not in process.on('exit'): Node can't wait for the request there.
// ---------------------------------------------------------------------------------------------
const DAY = 86_400;
const MAX_MISSED = 3; // lost beats in a row a running session survives when it has no offline cache

class Keystamp extends require('node:events').EventEmitter {
  constructor({ server, product, publicKey, appName, offlineGraceDays = 7, cacheDir, machineId: mid,
                heartbeat = true, fetchImpl, timeoutMs, version, branch } = {}) {
    super();
    this.client = new LicenseClient({ server, product, publicKey, fetchImpl, timeoutMs, version, branch });
    this.product = product;
    this.graceSec = Math.max(0, offlineGraceDays) * DAY;
    this.cacheDir = cacheDir || defaultCacheDir(appName || product);
    this.cacheFile = path.join(this.cacheDir, `keystamp-${product.replaceAll(/[^\w.-]/g, '_')}.json`);
    this.machineId = mid || machineId(product, this.cacheDir);
    this.autoHeartbeat = heartbeat;
    this.license = null;
    this._timer = null;
    this._gen = 0;
    this._pending = new Set(); // logins waiting on the server, oldest first
    this._inUse = null;        // the key whose seat this app is using
    this._lastFull = 0;        // when the last full login succeeded
    this._cached = false;      // whether that login's reply is on disk
    this._missed = 0;
  }

  // The key saved by the last successful activate(), or null.
  get savedKey() { return this._load().key || null; }

  // First run, or the user typed a new key: check it online and remember it. `options.replaces` (see
  // LicenseClient.activate) is for this call only: it is not saved, and later logins don't send it.
  async activate(key, options) {
    key = String(key || '').trim();
    if (!key) throw new LicenseError('no_key');
    return this._login(this._begin(key), false, options);
  }

  // Every later start: re-check the saved key. If the server can't be reached, the last signed
  // reply on disk is accepted for up to `offlineGraceDays` after it was issued.
  async check(key) {
    const entered = key !== undefined;
    key = String((entered ? key : this.savedKey) || '').trim();
    if (!key) throw new LicenseError('no_key');
    return this._login(this._begin(key, entered), true);
  }

  // Start (or resume) this machine's free trial, then activate it like a normal key.
  async startTrial() {
    const call = this._begin(null);
    try { call.key = (await this.client.startTrial(this.machineId)).key; } catch (e) { this._pending.delete(call); throw e; }
    if (call.dropped) { this._pending.delete(call); throw new LicenseError('not_activated'); }
    return this._login(call);
  }

  // Sign out: hand this machine's seat back to the key and forget the key. If the seat could not be
  // handed back (no connection, release_limit, offline_active) this throws and the key stays saved,
  // so calling it again later can still free the seat. The license ends either way.
  async deactivate() {
    const key = this.savedKey;
    for (const c of this._pending) c.signedOut = true;
    this.stop();
    this._inUse = null;
    let forget = true;
    try { if (key) await this.client.deactivate(key, this.machineId); } catch (e) {
      forget = e instanceof LicenseError && e.isRefusal && !SEAT_STILL_HELD.has(e.reason);
      throw e;
    } finally {
      if (this._inUse === null) { // else a new activate() finished while we waited: leave it alone
        if (forget) this._save({}, key); // not a key another copy switched to
        this.license = null;
      }
    }
  }

  // Call when the app quits. Floating licenses give their "running now" slot back.
  async close() {
    this.stop();
    this._inUse = null;
    const lic = this.license;
    if (lic && lic.concurrent > 0 && !lic.offline) {
      try { await this.client.deactivate(lic.key, this.machineId); } catch {}
    }
  }

  // Ends the background checks. An activate(), check() or startTrial() still waiting on the server
  // rejects with not_activated instead of saving its result or reinstating the license.
  stop() {
    for (const c of this._pending) c.dropped = true;
    this._cancelTimer();
  }

  // ---- internals ----------------------------------------------------------------------------
  _wrap(key, lic, offline, offlineUntil = null) {
    return Object.assign(lic, {
      key, offline, offlineUntil,
      // A feature only counts while the license itself is still in date.
      has: (f) => (!lic.expires || lic.expires.getTime() > Date.now()) && lic.features.includes(f),
    });
  }

  // Bumping _gen makes a background check still waiting on the server drop its result.
  _cancelTimer() { this._gen += 1; if (this._timer) clearTimeout(this._timer); this._timer = null; }

  // `entered`: a key the user just typed, or a new trial. A re-check must not undo what another copy
  // of the app did meanwhile: switch to a new key, or sign out.
  _begin(key, entered = true) {
    const call = { key, entered, dropped: false, signedOut: false };
    this._pending.add(call);
    return call;
  }

  async _login(call, offlineOk = false, options = undefined) {
    const { key } = call;
    let lic;
    try { lic = await this.client.activate(key, this.machineId, options); } catch (e) {
      this._pending.delete(call);
      if (!(e instanceof LicenseError)) throw e;
      if (e.isRefusal) {
        this._save({ key }, key); // no offline grace for a refused key
        throw e;
      }
      if (call.dropped) throw new LicenseError('not_activated');
      if (!offlineOk) throw e;
      return this._use(this._fromCache(key)); // throws grace_expired / clock / ... if unusable
    }
    if (this._settle(call)) { await this._giveBack(call, lic); throw new LicenseError('not_activated'); }
    this._saveLogin(call, lic);
    return this._use(this._wrap(key, lic, false));
  }

  // Ends a login the server approved. True if its result must be dropped.
  _settle(call) {
    if (!call.dropped) {
      for (const c of this._pending) {
        if (c === call) break;
        if (c.key !== call.key) c.dropped = true; // an older login for another key lost the race
      }
    }
    this._pending.delete(call);
    return call.dropped;
  }

  // A dropped login may have taken a seat. Give it back when nothing here uses it: always after a
  // sign-out, otherwise only a floating slot (releasing a node-locked seat uses up one of the
  // customer's limited moves).
  async _giveBack(call, lic) {
    if (this._inUse === call.key || [...this._pending].some((c) => !c.dropped && c.key === call.key)) return;
    if (!call.signedOut && !(lic.concurrent > 0)) return;
    try { await this.client.deactivate(call.key, this.machineId); } catch {}
  }

  // A full login in the background. Null if it no longer matters when the answer comes.
  async _relogin(key, gen) {
    const call = this._begin(key, false);
    let lic;
    try { lic = await this.client.activate(key, this.machineId); } catch (e) { this._pending.delete(call); throw e; }
    if (this._settle(call)) { await this._giveBack(call, lic); return null; }
    if (gen !== this._gen) return null;
    this._saveLogin(call, lic);
    return this._wrap(key, lic, false);
  }

  _saveLogin({ key, entered }, lic) {
    this._lastFull = Math.floor(Date.now() / 1000);
    this._cached = this._save({ key, envelope: lic._env }, entered ? undefined : key) && this.graceSec > 0;
  }

  _use(lic) {
    this.license = lic;
    this._inUse = lic.key;
    this._missed = 0;
    if (this.autoHeartbeat) this._schedule();
    return lic;
  }

  _schedule() {
    this._cancelTimer();
    const sec = this.license.offline ? Math.min(this.license.heartbeatSec, 60) : this.license.heartbeatSec;
    // _tick handles its own errors; if something unexpected still escapes, keep checking rather
    // than leaving the current license in place with no further checks.
    const gen = this._gen;
    this._timer = setTimeout(() => this._tick(gen).catch(() => { if (this.license && gen === this._gen) this._schedule(); }), sec * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  async _tick(gen) {
    const cur = this.license;
    if (!cur || gen !== this._gen) return;
    const now = Math.floor(Date.now() / 1000);
    let event = null; // told to the app last, so its listener can call stop() or throw without undoing our work
    try {
      let next;
      if (cur.offline || Math.abs(now - this._lastFull) > DAY) {
        // Offline start, or the last full login is a day old: do one so the cache stays fresh.
        next = await this._relogin(cur.key, gen);
        if (!next) return;
      } else {
        const hb = await this.client.heartbeat(cur.key, this.machineId);
        if (gen !== this._gen) return;
        next = this._wrap(cur.key, Object.assign({}, cur, hb), false);
        if (terms(next) !== terms(cur)) {
          // Renewed or changed: the reply on disk still has the old terms (say, the old expiry date),
          // so replace it now. Until that works it doesn't count as a cache, and each beat retries.
          this.license = next;
          this._lastFull = 0;
          this._cached = false;
          try {
            next = await this._relogin(cur.key, gen);
            if (!next) return;
          } catch (e) {
            if (e instanceof LicenseError && e.isRefusal) throw e;
            if (gen !== this._gen) return;
            next = this.license;
          }
        }
      }
      const changed = cur.offline || next.plan !== cur.plan || String(next.features) !== String(cur.features);
      this.license = next;
      this._missed = 0;
      if (changed) event = ['change', next];
    } catch (e) {
      if (gen !== this._gen) return; // signed out or restarted while we were waiting
      if (e instanceof LicenseError && e.isRefusal) {
        this._save({ key: cur.key }, cur.key); // no offline grace for a refused key
        this.license = this._inUse = null;
        return this.emit('revoked', e);
      }
      // Can't reach the server: keep running while the offline grace lasts. If the current license
      // isn't on disk (grace 0, unwritable folder, terms that just changed), first ride out a brief
      // outage on what the server said last.
      if (cur.offline || this._cached || ++this._missed > MAX_MISSED) {
        try {
          const cached = this._fromCache(cur.key);
          if (!cur.offline) { this.license = cached; event = ['offline', cached]; }
        } catch (ge) {
          this.license = this._inUse = null;
          return this.emit('revoked', ge);
        }
      }
    }
    this._schedule();
    if (event) this.emit(...event);
  }

  _fromCache(key) {
    const c = this._load();
    if (!c.envelope || c.key !== key || this.graceSec === 0) throw new LicenseError('offline');
    const env = c.envelope;
    const pub = this.client.pub;
    if (typeof env.data !== 'string' || !crypto.verify(null, Buffer.from(env.data, 'utf8'), pub, Buffer.from(String(env.sig), 'base64'))) {
      throw new LicenseError('offline');
    }
    const d = JSON.parse(env.data);
    if (d.t !== 'license' || d.product !== this.product || d.status !== 'ok' || d.hwid !== this.machineId) throw new LicenseError('offline');
    const now = Math.floor(Date.now() / 1000);
    if (d.ts > now + DAY) throw new LicenseError('clock');
    if (d.expires && d.expires < now) throw new LicenseError('expired');
    let until = d.ts + this.graceSec;
    if (d.expires && d.expires < until) until = d.expires;
    if (until < now) throw new LicenseError('grace_expired');
    return this._wrap(key, licenseFromSigned(d), true, new Date(until * 1000));
  }

  _load() {
    for (let tries = 0; ; tries++) {
      try { const j = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch (e) {
        // Windows locks the file for a moment while another copy of the app replaces it.
        if (process.platform !== 'win32' || e.code === 'ENOENT' || tries === 4) return {};
        sleep20();
      }
    }
  }

  // Saves `obj`, or with `onlyIf` only while that key is still the saved one. Look and write are one
  // step: a copy of the app that saves another key meanwhile waits for the lock file, or we do.
  _save(obj, onlyIf) {
    // shortcut: two copies clearing the same crashed lock at the same instant can both get in; use a system file lock if that ever matters
    const lock = `${this.cacheFile}.lock`;
    let mine = false;
    for (let waits = 0, odd = 0; !mine && waits < 50 && odd < 5; waits++) { // at most a second, then without it
      try { fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 }); fs.closeSync(fs.openSync(lock, 'wx', 0o600)); mine = true; } catch {
        try {
          if (Math.abs(Date.now() - fs.statSync(lock).mtimeMs) > 5000) fs.unlinkSync(lock); // left by a crash
          odd = 0;
        } catch { odd++; } // just released, or this folder takes no new files
        sleep20();
      }
    }
    try { return (onlyIf === undefined || this.savedKey === onlyIf) && this._write(obj); } finally {
      if (mine) try { fs.unlinkSync(lock); } catch {}
    }
  }

  // Writes a new file and renames it over the old one, so a full disk or a crash halfway can't lose
  // the saved key. Returns whether `obj` is on disk.
  _write(obj) {
    if (this.graceSec === 0) delete obj.envelope; // offline grace off: never store signed replies
    const text = JSON.stringify(obj);
    const tmp = `${this.cacheFile}.tmp${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      writeOwnerOnly(tmp, 'wx', text);
      renameOver(tmp, this.cacheFile);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      // Another program has the file open (Windows), or only the file is writable, not its folder:
      // overwrite it in place. Removing an approval or a key must also work when the disk is full.
      if (obj.envelope && !FILE_BUSY.has(e.code)) return false;
      try { writeOwnerOnly(this.cacheFile, 'r+', text); return true; } catch { return false; }
    }
  }
}

// What a renewal, upgrade or downgrade changes.
const terms = (l) => JSON.stringify([l.expires, l.plan, l.kind, l.features]);

const sleep20 = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const FILE_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
function writeOwnerOnly(file, flags, text) {
  const fd = fs.openSync(file, flags, 0o600);
  try {
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, text);
    fs.ftruncateSync(fd, Buffer.byteLength(text)); // 'r+' keeps the tail of a longer old file
    try { fs.fsyncSync(fd); } catch {} // some file systems can't
  } finally { fs.closeSync(fd); }
}
// Windows refuses to replace a file while another program has it open, usually only for a moment.
function renameOver(from, to) {
  for (let tries = 0; ; tries++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (process.platform !== 'win32' || !FILE_BUSY.has(e.code) || tries === 4) throw e;
      sleep20();
    }
  }
}

module.exports = { Keystamp, LicenseClient, LicenseError, unseal, machineId, defaultCacheDir, explain, setLanguage };

