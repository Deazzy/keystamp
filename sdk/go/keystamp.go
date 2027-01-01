// Package keystamp is the Go client SDK for a Keystamp license server. Standard library only.
//
//	c, _ := keystamp.New("https://licenses.example.com", "myapp", "BASE64-PUBLIC-KEY")
//	lic, err := c.Activate(userKey, machineID)   // *keystamp.LicenseError if refused
//	if lic.HasFeature("export") { ... }
//	_, err = c.Heartbeat(userKey, machineID)     // every lic.HeartbeatSec seconds
//	_ = c.Deactivate(userKey, machineID)         // on exit (frees a floating seat)
//
//	file, _ := c.RequestOfflineLicense(userKey, machineID) // save; later with no network:
//	info, err := c.VerifyLicenseFile(file, machineID, time.Now())
//
// Most apps should use the high-level Keystamp type in easy.go instead (saved key, machine id,
// offline grace and background re-checks handled for you).
//
// Every signed reply is checked for a valid Ed25519 signature from YOUR product's key, the right
// product and message type, and the random nonce/challenge this call just sent.
package keystamp

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// LicenseError is returned when the server refuses, or a reply fails verification.
// Reason is e.g. invalid_key, banned, expired, hwid_mismatch, seat_limit, concurrent_limit,
// locked, bad_signature, replay, offline.
type LicenseError struct{ Reason, Msg string }

func (e *LicenseError) Error() string {
	if e.Msg != "" {
		return e.Msg
	}
	return Explain(e.Reason)
}

// UserMessage is a sentence you can show your customer as-is.
func (e *LicenseError) UserMessage() string { return Explain(e.Reason) }

// IsRefusal is true when the server definitely said no (not just "couldn't reach it").
func (e *LicenseError) IsRefusal() bool {
	switch e.Reason {
	case "offline", "bad_response", "rate_limited",
		"bad_session": // about one login attempt (a request delivered late or twice), not about the key
		return false
	}
	return true
}

func lerr(reason, msg string) error { return &LicenseError{Reason: reason, Msg: msg} }

var messages = map[string]string{
	"no_key":              "No license key has been entered yet.",
	"invalid_key":         "That license key wasn't recognised. Check it for typos.",
	"banned":              "This license key has been disabled. Please contact support.",
	"expired":             "This license has expired. Renew it to keep using the app.",
	"hwid_mismatch":       "This license key is already activated on another computer.",
	"seat_limit":          "This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support.",
	"concurrent_limit":    "Too many computers are using this license key right now. Close the app on another computer and try again.",
	"not_activated":       "This computer's activation has ended. Restart the app to activate again.",
	"offline_active":      "This computer has an offline license file that is still valid, so its seat can't be released until the file expires.",
	"release_limit":       "This license has been moved between computers too often recently. Please try again later or contact support.",
	"locked":              "Licensing for this app is paused for the moment. Please try again later.",
	"no_trial":            "Free trials aren't available for this app.",
	"trial_limit":         "Too many free trials were started from your network today. Try again tomorrow or buy a license.",
	"offline_not_allowed": "This license doesn't allow offline use.",
	"offline":             "Can't reach the license server. Check your internet connection and try again.",
	"grace_expired":       "The app has been offline for too long. Connect to the internet to keep using it.",
	"rate_limited":        "Too many attempts. Wait a minute and try again.",
	"clock":               "Your computer's date and time look wrong. Correct them and try again.",
	"bad_signature":       "The license server's reply could not be verified. Something may be intercepting the connection.",
	"bad_file":            "That isn't a valid license file for this app.",
	"ip_limit":            "This key is being used from too many places.",
	"blocked":             "This computer or network has been blocked.",
	"bad_session":         "The sign-in to the license server didn't complete. Please try again.",
	"bad_request":         "The license server couldn't read the app's request. Please update the app or contact support.",
	"tampered":            "This copy of the app seems to have been changed. Reinstall it from the official source.",
}

// Translated messages (machine-translated; needs a native speaker review). English is the fallback.
var translations = map[string]map[string]string{
	"fi": {
		"no_key":              "Lisenssiavainta ei ole vielä syötetty.",
		"invalid_key":         "Lisenssiavainta ei tunnistettu. Tarkista kirjoitusvirheet.",
		"banned":              "Tämä lisenssiavain on poistettu käytöstä. Ota yhteys tukeen.",
		"expired":             "Lisenssi on vanhentunut. Uusi se jatkaaksesi sovelluksen käyttöä.",
		"hwid_mismatch":       "Tämä lisenssiavain on jo aktivoitu toisella tietokoneella.",
		"seat_limit":          "Tämä lisenssiavain on jo aktivoitu suurimmalla sallitulla määrällä tietokoneita. Vapauta paikka asiakasportaalissa tai ota yhteys tukeen.",
		"concurrent_limit":    "Liian monta tietokonetta käyttää tätä lisenssiavainta juuri nyt. Sulje sovellus toisella tietokoneella ja yritä uudelleen.",
		"not_activated":       "Tämän tietokoneen aktivointi on päättynyt. Käynnistä sovellus uudelleen aktivoidaksesi sen.",
		"offline_active":      "Tällä tietokoneella on voimassa oleva offline-lisenssitiedosto, joten sen paikkaa ei voi vapauttaa ennen tiedoston vanhenemista.",
		"release_limit":       "Tätä lisenssiä on siirretty tietokoneelta toiselle liian usein viime aikoina. Yritä myöhemmin uudelleen tai ota yhteys tukeen.",
		"locked":              "Tämän sovelluksen lisensointi on hetkeksi keskeytetty. Yritä myöhemmin uudelleen.",
		"no_trial":            "Ilmaiskokeilut eivät ole käytettävissä tälle sovellukselle.",
		"trial_limit":         "Verkostasi aloitettiin tänään liian monta ilmaiskokeilua. Yritä huomenna uudelleen tai osta lisenssi.",
		"offline_not_allowed": "Tämä lisenssi ei salli offline-käyttöä.",
		"offline":             "Lisenssipalvelimeen ei saada yhteyttä. Tarkista internetyhteytesi ja yritä uudelleen.",
		"grace_expired":       "Sovellus on ollut offline-tilassa liian kauan. Muodosta internetyhteys jatkaaksesi käyttöä.",
		"rate_limited":        "Liian monta yritystä. Odota minuutti ja yritä uudelleen.",
		"clock":               "Tietokoneesi päivämäärä ja kellonaika näyttävät väärältä. Korjaa ne ja yritä uudelleen.",
		"bad_signature":       "Lisenssipalvelimen vastausta ei voitu todentaa. Jokin saattaa siepata yhteyttä.",
		"bad_file":            "Tämä ei ole kelvollinen lisenssitiedosto tälle sovellukselle.",
		"ip_limit":            "Tätä avainta käytetään liian monesta paikasta.",
		"blocked":             "Tämä tietokone tai verkko on estetty.",
		"bad_session":         "Kirjautuminen lisenssipalvelimeen jäi kesken. Yritä uudelleen.",
		"bad_request":         "Lisenssipalvelin ei ymmärtänyt sovelluksen pyyntöä. Päivitä sovellus tai ota yhteys tukeen.",
		"tampered":            "Tätä sovelluksen kopiota on ilmeisesti muutettu. Asenna se uudelleen virallisesta lähteestä.",
		"generic":             "Lisenssitarkistus epäonnistui ({reason}). Yritä uudelleen tai ota yhteys tukeen.",
	},
	"es": {
		"no_key":              "Todavía no se ha introducido ninguna clave de licencia.",
		"invalid_key":         "No se reconoció esa clave de licencia. Comprueba que no tenga errores.",
		"banned":              "Esta clave de licencia ha sido desactivada. Ponte en contacto con soporte.",
		"expired":             "Esta licencia ha caducado. Renuévala para seguir usando la aplicación.",
		"hwid_mismatch":       "Esta clave de licencia ya está activada en otro equipo.",
		"seat_limit":          "Esta clave de licencia ya está activada en el máximo de equipos. Libera uno en el portal del cliente o contacta con soporte.",
		"concurrent_limit":    "Demasiados equipos están usando esta clave de licencia ahora mismo. Cierra la aplicación en otro equipo e inténtalo de nuevo.",
		"not_activated":       "La activación de este equipo ha terminado. Reinicia la aplicación para activarla de nuevo.",
		"offline_active":      "Este equipo tiene un archivo de licencia sin conexión aún válido, así que su puesto no se puede liberar hasta que caduque.",
		"release_limit":       "Esta licencia se ha movido entre equipos demasiadas veces recientemente. Inténtalo más tarde o contacta con soporte.",
		"locked":              "El licenciamiento de esta aplicación está en pausa por el momento. Inténtalo más tarde.",
		"no_trial":            "Las pruebas gratuitas no están disponibles para esta aplicación.",
		"trial_limit":         "Hoy se iniciaron demasiadas pruebas gratuitas desde tu red. Inténtalo mañana o compra una licencia.",
		"offline_not_allowed": "Esta licencia no permite el uso sin conexión.",
		"offline":             "No se puede conectar con el servidor de licencias. Comprueba tu conexión a internet e inténtalo de nuevo.",
		"grace_expired":       "La aplicación ha estado sin conexión demasiado tiempo. Conéctate a internet para seguir usándola.",
		"rate_limited":        "Demasiados intentos. Espera un minuto e inténtalo de nuevo.",
		"clock":               "La fecha y la hora de tu equipo parecen incorrectas. Corrígelas e inténtalo de nuevo.",
		"bad_signature":       "No se pudo verificar la respuesta del servidor de licencias. Algo podría estar interceptando la conexión.",
		"bad_file":            "Ese no es un archivo de licencia válido para esta aplicación.",
		"ip_limit":            "Esta clave se está usando desde demasiados lugares.",
		"blocked":             "Este equipo o esta red ha sido bloqueado.",
		"bad_session":         "No se completó el inicio de sesión en el servidor de licencias. Inténtalo de nuevo.",
		"bad_request":         "El servidor de licencias no pudo leer la solicitud de la aplicación. Actualiza la aplicación o contacta con soporte.",
		"tampered":            "Parece que esta copia de la aplicación ha sido modificada. Vuelve a instalarla desde la fuente oficial.",
		"generic":             "La comprobación de licencia falló ({reason}). Inténtalo de nuevo o contacta con soporte.",
	},
	"pl": {
		"no_key":              "Nie wpisano jeszcze klucza licencji.",
		"invalid_key":         "Nie rozpoznano tego klucza licencji. Sprawdź, czy nie ma literówek.",
		"banned":              "Ten klucz licencji został wyłączony. Skontaktuj się z pomocą techniczną.",
		"expired":             "Ta licencja wygasła. Odnów ją, aby dalej korzystać z aplikacji.",
		"hwid_mismatch":       "Ten klucz licencji jest już aktywowany na innym komputerze.",
		"seat_limit":          "Ten klucz licencji jest już aktywowany na maksymalnej liczbie komputerów. Zwolnij jedno stanowisko w portalu klienta lub skontaktuj się z pomocą techniczną.",
		"concurrent_limit":    "Zbyt wiele komputerów używa teraz tego klucza licencji. Zamknij aplikację na innym komputerze i spróbuj ponownie.",
		"not_activated":       "Aktywacja na tym komputerze dobiegła końca. Uruchom aplikację ponownie, aby aktywować ją jeszcze raz.",
		"offline_active":      "Ten komputer ma nadal ważny plik licencji offline, więc jego stanowiska nie można zwolnić, dopóki plik nie wygaśnie.",
		"release_limit":       "Ta licencja była ostatnio zbyt często przenoszona między komputerami. Spróbuj później lub skontaktuj się z pomocą techniczną.",
		"locked":              "Licencjonowanie tej aplikacji jest chwilowo wstrzymane. Spróbuj ponownie później.",
		"no_trial":            "Wersje próbne nie są dostępne dla tej aplikacji.",
		"trial_limit":         "Z Twojej sieci uruchomiono dziś zbyt wiele wersji próbnych. Spróbuj jutro lub kup licencję.",
		"offline_not_allowed": "Ta licencja nie pozwala na użycie offline.",
		"offline":             "Nie można połączyć się z serwerem licencji. Sprawdź połączenie z internetem i spróbuj ponownie.",
		"grace_expired":       "Aplikacja była offline zbyt długo. Połącz się z internetem, aby dalej z niej korzystać.",
		"rate_limited":        "Zbyt wiele prób. Odczekaj minutę i spróbuj ponownie.",
		"clock":               "Data i godzina na komputerze wyglądają na nieprawidłowe. Popraw je i spróbuj ponownie.",
		"bad_signature":       "Nie udało się zweryfikować odpowiedzi serwera licencji. Coś może przechwytywać połączenie.",
		"bad_file":            "To nie jest prawidłowy plik licencji dla tej aplikacji.",
		"ip_limit":            "Ten klucz jest używany z zbyt wielu miejsc.",
		"blocked":             "Ten komputer lub ta sieć została zablokowana.",
		"bad_session":         "Logowanie do serwera licencji nie zostało ukończone. Spróbuj ponownie.",
		"bad_request":         "Serwer licencji nie mógł odczytać żądania aplikacji. Zaktualizuj aplikację lub skontaktuj się z pomocą techniczną.",
		"tampered":            "Wygląda na to, że ta kopia aplikacji została zmieniona. Zainstaluj ją ponownie z oficjalnego źródła.",
		"generic":             "Weryfikacja licencji nie powiodła się ({reason}). Spróbuj ponownie lub skontaktuj się z pomocą techniczną.",
	},
	"zh": {
		"no_key":              "尚未输入许可证密钥。",
		"invalid_key":         "无法识别该许可证密钥，请检查是否有输入错误。",
		"banned":              "此许可证密钥已被停用，请联系客服。",
		"expired":             "此许可证已过期，请续费后继续使用。",
		"hwid_mismatch":       "此许可证密钥已在另一台电脑上激活。",
		"seat_limit":          "此许可证密钥已在允许的最大数量的电脑上激活。请在客户门户中释放一台，或联系客服。",
		"concurrent_limit":    "目前使用此许可证密钥的电脑过多。请关闭另一台电脑上的应用后重试。",
		"not_activated":       "这台电脑的激活已结束。请重启应用以重新激活。",
		"offline_active":      "这台电脑有一个仍然有效的离线许可证文件，在文件过期前无法释放它的名额。",
		"release_limit":       "此许可证最近在电脑之间转移过于频繁。请稍后再试或联系客服。",
		"locked":              "此应用的授权服务暂时停用，请稍后再试。",
		"no_trial":            "此应用不提供免费试用。",
		"trial_limit":         "今天你的网络已开始过多次免费试用。请明天再试或购买许可证。",
		"offline_not_allowed": "此许可证不允许离线使用。",
		"offline":             "无法连接到许可证服务器。请检查网络连接后重试。",
		"grace_expired":       "应用离线时间过长。请联网后继续使用。",
		"rate_limited":        "尝试次数过多。请等待一分钟后重试。",
		"clock":               "你电脑的日期和时间似乎不正确。请更正后重试。",
		"bad_signature":       "无法验证许可证服务器的响应，可能有程序在拦截连接。",
		"bad_file":            "这不是适用于此应用的有效许可证文件。",
		"ip_limit":            "此密钥在过多的地方被使用。",
		"blocked":             "这台电脑或此网络已被屏蔽。",
		"bad_session":         "未能完成与许可证服务器的登录，请重试。",
		"bad_request":         "许可证服务器无法读取应用的请求。请更新应用或联系客服。",
		"tampered":            "此应用副本似乎已被修改，请从官方来源重新安装。",
		"generic":             "许可证校验失败（{reason}）。请重试或联系客服。",
	},
}

var language = "en"

// SetLanguage picks the language of Explain and UserMessage: "en" (default), "fi", "es", "pl" or "zh".
// Missing text falls back to English. Call it once at startup.
func SetLanguage(lang string) { language = langCode(lang) }

func langCode(l string) string {
	if len(l) > 2 {
		l = l[:2]
	}
	return strings.ToLower(l)
}

// Explain turns a reason code into a sentence for your customer, in the language set with SetLanguage.
func Explain(reason string) string { return ExplainIn(reason, language) }

// ExplainIn is Explain for one specific language ("en", "fi", "es", "pl", "zh").
func ExplainIn(reason, lang string) string {
	tr := translations[langCode(lang)]
	if m, ok := tr[reason]; ok {
		return m
	}
	if m, ok := messages[reason]; ok {
		return m
	}
	g := "The license check failed ({reason}). Please try again or contact support."
	if m, ok := tr["generic"]; ok {
		g = m
	}
	return strings.ReplaceAll(g, "{reason}", reason)
}

type Client struct {
	Product string
	base    string
	pub     ed25519.PublicKey
	HTTP    *http.Client
}

func New(server, product, publicKeyB64 string) (*Client, error) {
	raw, err := base64.StdEncoding.DecodeString(publicKeyB64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("public key must be the 32-byte Ed25519 key, base64")
	}
	return &Client{Product: product, base: strings.TrimRight(server, "/") + "/v1/products/" + product,
		pub: ed25519.PublicKey(raw), HTTP: &http.Client{Timeout: 10 * time.Second}}, nil
}

type License struct {
	Plan         string         `json:"plan"`
	Kind         string         `json:"kind"`
	Features     []string       `json:"features"`
	Meta         map[string]any `json:"meta"`    // the seller's custom fields, signed with the reply
	Expires      int64          `json:"expires"` // unix seconds, 0 = never
	Secret       []byte         `json:"-"`
	Epoch        int            `json:"epoch"`
	Seats        int            `json:"seats"`
	SeatsUsed    int            `json:"seats_used"`
	Concurrent   int            `json:"concurrent"`
	HeartbeatSec int            `json:"hb_interval"`

	// Set by the high-level Keystamp type.
	Key          string    `json:"-"`
	Offline      bool      `json:"-"` // true when this came from the offline cache
	OfflineUntil time.Time `json:"-"`

	envelope *envelope
}

// HasFeature is true while the license is in date and includes the feature.
func (l *License) HasFeature(f string) bool {
	if l.Expires != 0 && l.Expires < time.Now().Unix() {
		return false
	}
	for _, x := range l.Features {
		if x == f {
			return true
		}
	}
	return false
}

type reply struct {
	V         int            `json:"v"`
	T         string         `json:"t"`
	Product   string         `json:"product"`
	Status    string         `json:"status"`
	Reason    string         `json:"reason"`
	SessionID string         `json:"sessionid"`
	Challenge string         `json:"challenge"`
	Nonce     string         `json:"nonce"`
	Hwid      string         `json:"hwid"`
	Secret    string         `json:"secret"`
	Plan      string         `json:"plan"`
	Kind      string         `json:"kind"`
	Features  []string       `json:"features"`
	Meta      map[string]any `json:"meta"`
	Expires   int64          `json:"expires"`
	Epoch     int            `json:"epoch"`
	Seats     int            `json:"seats"`
	SeatsUsed int            `json:"seats_used"`
	Concur    int            `json:"concurrent"`
	HB        int            `json:"hb_interval"`
	Ts        int64          `json:"ts"`
	Key       string         `json:"key"`
	Kid       string         `json:"kid"`
	Existing  bool           `json:"existing"`

	env *envelope
	raw []byte // the reply exactly as received, for license files
}

type envelope struct {
	Data  string `json:"data"`
	Sig   string `json:"sig"`
	Error string `json:"error,omitempty"`
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("keystamp: no random source: " + err.Error()) // a predictable nonce would allow replays
	}
	return b
}

func nonce(n int) string { return base64.StdEncoding.EncodeToString(randomBytes(n)) }

func (c *Client) post(path string, body any) (int, []byte, error) {
	buf, _ := json.Marshal(body)
	resp, err := c.HTTP.Post(c.base+path, "application/json", bytes.NewReader(buf))
	if err != nil {
		return 0, nil, lerr("offline", "license server unreachable: "+err.Error())
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil { // the connection broke halfway through the reply
		return 0, nil, lerr("offline", "license server unreachable: "+err.Error())
	}
	return resp.StatusCode, b, nil
}

func (c *Client) verify(data, sigB64 string) error {
	sig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil || !ed25519.Verify(c.pub, []byte(data), sig) {
		return lerr("bad_signature", "reply was not signed by the license server")
	}
	return nil
}

// call is the one way every reply is read: check the signature, then that it answers this
// product and one of the expected request types.
func (c *Client) call(path string, body any, expectTypes ...string) (*reply, error) {
	status, b, err := c.post(path, body)
	if err != nil {
		return nil, err
	}
	var env envelope
	if json.Unmarshal(b, &env) != nil || env.Data == "" || env.Sig == "" {
		if status == 429 {
			return nil, lerr("rate_limited", "slow down")
		}
		return nil, lerr("bad_response", fmt.Sprintf("license server returned HTTP %d %s", status, env.Error))
	}
	if err := c.verify(env.Data, env.Sig); err != nil {
		return nil, err
	}
	var r reply
	if err := json.Unmarshal([]byte(env.Data), &r); err != nil {
		return nil, lerr("bad_response", "bad signed data")
	}
	known := false
	for _, t := range expectTypes {
		known = known || r.T == t
	}
	if !known || r.Product != c.Product {
		return nil, lerr("bad_response", "reply is for a different request")
	}
	r.env = &envelope{Data: env.Data, Sig: env.Sig}
	r.raw = b
	return &r, nil
}

// callWithNonce is for every call except a license login: the reply must echo our nonce, and a
// refusal becomes a LicenseError with the server's reason.
func (c *Client) callWithNonce(path string, body map[string]string, expectType string) (*reply, error) {
	n := nonce(16)
	body["nonce"] = n
	r, err := c.call(path, body, expectType)
	if err != nil {
		return nil, err
	}
	if r.Nonce != n {
		return nil, lerr("replay", path[1:]+" reply does not carry our nonce")
	}
	if r.Status != "ok" {
		return nil, lerr(r.Reason, "")
	}
	return r, nil
}

// Activate performs a full login (init + license) and activates this machine if needed.
func (c *Client) Activate(key, machineID string) (*License, error) {
	return c.ActivateReplacing(key, machineID, "")
}

// ActivateReplacing is Activate for a computer that was activated through the Lemon Squeezy style
// addresses: replaces is the instance id saved back then, and this machine takes over its seat.
func (c *Client) ActivateReplacing(key, machineID, replaces string) (*License, error) {
	lic, err := c.login(key, machineID, replaces)
	if le, ok := err.(*LicenseError); ok && le.Reason == "bad_session" {
		return c.login(key, machineID, replaces) // that login was lost, not the key: one fresh try
	}
	return lic, err
}

func (c *Client) login(key, machineID, replaces string) (*License, error) {
	n := nonce(32)
	init, err := c.call("/init", map[string]string{"nonce": n}, "init")
	if err != nil {
		return nil, err
	}
	if init.Nonce != n {
		return nil, lerr("replay", "init reply does not carry our nonce")
	}
	body := map[string]string{"key": key, "hwid": machineID, "sessionid": init.SessionID, "challenge": init.Challenge}
	if replaces != "" {
		body["replaces"] = replaces
	}
	lic, err := c.call("/license", body, "license")
	if err != nil {
		return nil, err
	}
	if lic.Challenge != init.Challenge || (lic.Status == "ok" && lic.Nonce != n) {
		return nil, lerr("replay", "license reply does not match this login")
	}
	if lic.Status != "ok" {
		return nil, lerr(lic.Reason, "")
	}
	if lic.Hwid != machineID {
		return nil, lerr("replay", "license reply is for another machine")
	}
	return licenseFrom(lic), nil
}

func licenseFrom(lic *reply) *License {
	secret, _ := base64.StdEncoding.DecodeString(lic.Secret)
	hb := lic.HB
	if hb <= 0 {
		hb = 180
	}
	return &License{Plan: lic.Plan, Kind: lic.Kind, Features: lic.Features, Meta: lic.Meta, Expires: lic.Expires, Secret: secret,
		Epoch: lic.Epoch, Seats: lic.Seats, SeatsUsed: lic.SeatsUsed, Concurrent: lic.Concur, HeartbeatSec: hb, envelope: lic.env}
}

// keyID is a short fingerprint of a license key, as the server puts it in signed heartbeat replies.
// The server trims the key first.
func keyID(key string) string {
	h := sha256.Sum256([]byte(strings.TrimSpace(key)))
	return hex.EncodeToString(h[:16])
}

// Heartbeat re-checks the license while the app runs.
func (c *Client) Heartbeat(key, machineID string) (*License, error) {
	hb, err := c.callWithNonce("/heartbeat", map[string]string{"key": key, "hwid": machineID}, "heartbeat")
	if err != nil {
		return nil, err
	}
	// The signed reply names the machine and key it approved; it must be ours. (Servers from before
	// this check don't send the fields, so their absence is allowed.)
	if hb.Hwid != "" && hb.Hwid != machineID {
		return nil, lerr("replay", "heartbeat reply is for another machine")
	}
	if hb.Kid != "" && hb.Kid != keyID(key) {
		return nil, lerr("replay", "heartbeat reply is for another license")
	}
	secret, _ := base64.StdEncoding.DecodeString(hb.Secret)
	return &License{Plan: hb.Plan, Kind: hb.Kind, Features: hb.Features, Meta: hb.Meta, Expires: hb.Expires, Secret: secret, Epoch: hb.Epoch}, nil
}

// Deactivate gives this machine's seat back.
func (c *Client) Deactivate(key, machineID string) error {
	_, err := c.callWithNonce("/deactivate", map[string]string{"key": key, "hwid": machineID}, "deactivate")
	return err
}

// StartTrial starts (or resumes) this machine's free trial and returns its key.
func (c *Client) StartTrial(machineID string) (string, error) {
	r, err := c.callWithNonce("/trial", map[string]string{"hwid": machineID}, "trial")
	if err != nil {
		return "", err
	}
	if r.Hwid != machineID || r.Key == "" {
		return "", lerr("replay", "trial reply is for another machine")
	}
	return r.Key, nil
}

// RequestOfflineLicense activates this machine and returns a signed license file to store.
// Success is the license file itself (type "offline", no nonce: it's meant to be stored);
// a refusal is a signed "offline_refused" reply that echoes our nonce.
func (c *Client) RequestOfflineLicense(key, machineID string) (string, error) {
	n := nonce(16)
	r, err := c.call("/offline", map[string]string{"key": key, "hwid": machineID, "nonce": n}, "offline", "offline_refused")
	if err != nil {
		return "", err
	}
	if r.T == "offline_refused" {
		if r.Nonce != n {
			return "", lerr("replay", "offline reply does not carry our nonce")
		}
		return "", lerr(r.Reason, "")
	}
	if _, err := c.VerifyLicenseFile(string(r.raw), machineID, time.Now()); err != nil {
		return "", err
	}
	return string(r.raw), nil
}

type OfflineLicense struct {
	Key        string         `json:"key"`
	Hwid       string         `json:"hwid"`
	Product    string         `json:"product"`
	T          string         `json:"t"`
	Plan       string         `json:"plan"`
	Kind       string         `json:"kind"`
	Features   []string       `json:"features"`
	Meta       map[string]any `json:"meta"`
	Expires    int64          `json:"expires"`
	Issued     int64          `json:"issued"`
	ValidUntil int64          `json:"valid_until"`
}

// VerifyLicenseFile checks an offline license file with no network.
func (c *Client) VerifyLicenseFile(fileText, machineID string, now time.Time) (*OfflineLicense, error) {
	var env envelope
	if json.Unmarshal([]byte(fileText), &env) != nil || env.Data == "" {
		return nil, lerr("bad_file", "not a license file")
	}
	if err := c.verify(env.Data, env.Sig); err != nil {
		return nil, err
	}
	var d OfflineLicense
	if err := json.Unmarshal([]byte(env.Data), &d); err != nil {
		return nil, lerr("bad_file", "bad license data")
	}
	if d.T != "offline" || d.Product != c.Product {
		return nil, lerr("bad_file", "license file is for another product")
	}
	if d.Hwid != machineID {
		return nil, lerr("hwid_mismatch", "license file is for another machine")
	}
	t := now.Unix()
	if d.Issued > t+86400 {
		return nil, lerr("clock", "system clock is behind the license issue date")
	}
	if d.ValidUntil < t {
		return nil, lerr("expired", "license file has expired; reconnect to renew it")
	}
	return &d, nil
}
