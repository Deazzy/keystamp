// Keystamp C++ client SDK. Header-only, C++17.
//
// Needs, by default: libcurl (HTTPS) and OpenSSL 1.1.1+ (Ed25519 + SHA-256).
//   - Use libsodium instead of OpenSSL:  #define KEYSTAMP_USE_SODIUM before including.
//   - Use your engine's own HTTP stack (Unreal FHttpModule, WinHTTP, ...): #define KEYSTAMP_NO_CURL
//     and set client.transport to a function that POSTs JSON and returns {status, body}.
//
//   #include "keystamp.hpp"
//   keystamp::Options o;
//   o.server = "https://licenses.example.com"; o.product = "myapp"; o.publicKey = "BASE64..."; o.appName = "My App";
//   o.onRevoked = [](const keystamp::LicenseError& e) { /* background thread! */ };
//   keystamp::Keystamp ks(o);
//   keystamp::License lic;
//   try { lic = ks.check(); }                                       // key saved last time; works offline too
//   catch (const keystamp::LicenseError&) { lic = ks.activate(askUserForKey()); }   // first run
//   if (lic.has("export")) enableExport();
//   ... in your main loop:  if (ks.revoked()) { showMessage(ks.revokedReason().userMessage()); quit(); }
//   ks.close();                                                      // on exit: frees a floating seat
//
// All network calls block, so call activate()/check() from a worker thread if you can't freeze
// your UI. Background re-checks run on their own thread.
//
// Every signed reply is checked for a valid Ed25519 signature from YOUR product's public key, the
// right product and message type, and the random nonce/challenge this call just sent.
#pragma once

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fstream>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <random>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <filesystem>
#pragma comment(lib, "advapi32.lib")
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#ifdef KEYSTAMP_USE_SODIUM
#include <sodium.h>
#else
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#endif

#ifndef KEYSTAMP_NO_CURL
#include <curl/curl.h>
#endif

namespace keystamp {

// ---- errors ----------------------------------------------------------------------------------
inline std::string explain(const std::string& reason) {
    static const std::map<std::string, std::string> m = {
        {"no_key", "No license key has been entered yet."},
        {"invalid_key", "That license key wasn't recognised. Check it for typos."},
        {"banned", "This license key has been disabled. Please contact support."},
        {"expired", "This license has expired. Renew it to keep using the app."},
        {"hwid_mismatch", "This license key is already activated on another computer."},
        {"seat_limit", "This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support."},
        {"concurrent_limit", "Too many computers are using this license key right now. Close the app on another computer and try again."},
        {"not_activated", "This computer's activation has ended. Restart the app to activate again."},
        {"offline_active", "This computer has an offline license file that is still valid, so its seat can't be released until the file expires."},
        {"release_limit", "This license has been moved between computers too often recently. Please try again later or contact support."},
        {"locked", "Licensing for this app is paused for the moment. Please try again later."},
        {"no_trial", "Free trials aren't available for this app."},
        {"trial_limit", "Too many free trials were started from your network today. Try again tomorrow or buy a license."},
        {"offline_not_allowed", "This license doesn't allow offline use."},
        {"offline", "Can't reach the license server. Check your internet connection and try again."},
        {"grace_expired", "The app has been offline for too long. Connect to the internet to keep using it."},
        {"rate_limited", "Too many attempts. Wait a minute and try again."},
        {"clock", "Your computer's date and time look wrong. Correct them and try again."},
        {"bad_signature", "The license server's reply could not be verified. Something may be intercepting the connection."},
        {"bad_file", "That isn't a valid license file for this app."},
        {"ip_limit", "This key is being used from too many places."},
        {"blocked", "This computer or network has been blocked."},
        {"bad_session", "The sign-in to the license server didn't complete. Please try again."},
        {"bad_request", "The license server couldn't read the app's request. Please update the app or contact support."},
        {"tampered", "This copy of the app seems to have been changed. Reinstall it from the official source."},
    };
    auto it = m.find(reason);
    return it != m.end() ? it->second : "The license check failed (" + reason + "). Please try again or contact support.";
}

class LicenseError : public std::runtime_error {
public:
    explicit LicenseError(std::string reason, const std::string& detail = "")
        : std::runtime_error(detail.empty() ? explain(reason) : detail), reason_(std::move(reason)) {}
    // Machine-readable code: invalid_key, banned, expired, seat_limit, offline, ...
    const std::string& reason() const { return reason_; }
    // A sentence you can show your customer as-is.
    std::string userMessage() const { return explain(reason_); }
    // True when the server definitely said no (not just "couldn't reach it").
    // bad_session is about one login attempt (a request delivered late or twice), not about the key.
    bool isRefusal() const { return reason_ != "offline" && reason_ != "bad_response" && reason_ != "rate_limited" && reason_ != "bad_session"; }
private:
    std::string reason_;
};

// ---- tiny JSON -------------------------------------------------------------------------------
namespace json {
struct Value {
    enum Type { Null, Bool, Number, String, Array, Object } type = Null;
    bool b = false;
    double n = 0;
    std::string s;
    std::vector<Value> a;
    std::map<std::string, Value> o;
    const Value& operator[](const std::string& k) const {
        static const Value none;
        auto it = o.find(k);
        return it == o.end() ? none : it->second;
    }
    std::string str() const { return type == String ? s : std::string(); }
    long long num() const { return type == Number ? (long long)n : 0; }
    bool isNull() const { return type == Null; }
};

class Parser {
public:
    explicit Parser(const std::string& s) : s_(s) {}
    Value parse() { Value v = value(); ws(); if (i_ != s_.size()) fail(); return v; }
private:
    // Replies are parsed before their signature is checked, so nesting is capped: a deeply nested
    // reply must fail as bad JSON, not overflow the stack and kill the app.
    static constexpr int kMaxDepth = 32;
    const std::string& s_;
    size_t i_ = 0;
    int depth_ = 0;
    Value value() {
        if (++depth_ > kMaxDepth) fail();
        Value v = valueAt();
        --depth_;
        return v;
    }
    [[noreturn]] void fail() { throw std::runtime_error("bad json"); }
    void ws() { while (i_ < s_.size() && (s_[i_] == ' ' || s_[i_] == '\n' || s_[i_] == '\r' || s_[i_] == '\t')) i_++; }
    bool lit(const char* w) { size_t n = strlen(w); if (s_.compare(i_, n, w) == 0) { i_ += n; return true; } return false; }
    static void utf8(std::string& out, unsigned cp) {
        if (cp < 0x80) out += (char)cp;
        else if (cp < 0x800) { out += (char)(0xC0 | (cp >> 6)); out += (char)(0x80 | (cp & 0x3F)); }
        else if (cp < 0x10000) { out += (char)(0xE0 | (cp >> 12)); out += (char)(0x80 | ((cp >> 6) & 0x3F)); out += (char)(0x80 | (cp & 0x3F)); }
        else { out += (char)(0xF0 | (cp >> 18)); out += (char)(0x80 | ((cp >> 12) & 0x3F)); out += (char)(0x80 | ((cp >> 6) & 0x3F)); out += (char)(0x80 | (cp & 0x3F)); }
    }
    unsigned hex4() {
        if (i_ + 4 > s_.size()) fail();
        unsigned v = (unsigned)std::stoul(s_.substr(i_, 4), nullptr, 16);
        i_ += 4;
        return v;
    }
    std::string string() {
        std::string out;
        i_++;
        while (i_ < s_.size()) {
            char c = s_[i_++];
            if (c == '"') return out;
            if (c != '\\') { out += c; continue; }
            if (i_ >= s_.size()) fail();
            char e = s_[i_++];
            switch (e) {
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case '/': out += '/'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u': {
                    unsigned cp = hex4();
                    if (cp >= 0xD800 && cp < 0xDC00 && s_.compare(i_, 2, "\\u") == 0) {
                        i_ += 2;
                        unsigned lo = hex4();
                        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    }
                    utf8(out, cp);
                    break;
                }
                default: fail();
            }
        }
        fail();
    }
    Value valueAt() {
        ws();
        if (i_ >= s_.size()) fail();
        Value v;
        char c = s_[i_];
        if (c == '{') {
            v.type = Value::Object; i_++; ws();
            if (i_ < s_.size() && s_[i_] == '}') { i_++; return v; }
            for (;;) {
                ws(); if (i_ >= s_.size() || s_[i_] != '"') fail();
                std::string k = string(); ws();
                if (i_ >= s_.size() || s_[i_] != ':') fail();
                i_++;
                v.o[k] = value(); ws();
                if (i_ < s_.size() && s_[i_] == ',') { i_++; continue; }
                if (i_ < s_.size() && s_[i_] == '}') { i_++; return v; }
                fail();
            }
        }
        if (c == '[') {
            v.type = Value::Array; i_++; ws();
            if (i_ < s_.size() && s_[i_] == ']') { i_++; return v; }
            for (;;) {
                v.a.push_back(value()); ws();
                if (i_ < s_.size() && s_[i_] == ',') { i_++; continue; }
                if (i_ < s_.size() && s_[i_] == ']') { i_++; return v; }
                fail();
            }
        }
        if (c == '"') { v.type = Value::String; v.s = string(); return v; }
        if (lit("true")) { v.type = Value::Bool; v.b = true; return v; }
        if (lit("false")) { v.type = Value::Bool; return v; }
        if (lit("null")) return v;
        size_t st = i_;
        while (i_ < s_.size() && strchr("+-0123456789.eE", s_[i_])) i_++;
        if (st == i_) fail();
        v.type = Value::Number; v.n = std::strtod(s_.substr(st, i_ - st).c_str(), nullptr);
        return v;
    }
};

inline Value parse(const std::string& s) { return Parser(s).parse(); }

inline std::string quote(const std::string& s) {
    std::string o = "\"";
    for (unsigned char c : s) {
        if (c == '"') o += "\\\"";
        else if (c == '\\') o += "\\\\";
        else if (c < 0x20) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); o += b; }
        else o += (char)c;
    }
    return o + "\"";
}

inline std::string object(const std::vector<std::pair<std::string, std::string>>& kv) {
    std::string o = "{";
    for (size_t i = 0; i < kv.size(); i++) o += (i ? "," : "") + quote(kv[i].first) + ":" + quote(kv[i].second);
    return o + "}";
}
}  // namespace json

// ---- crypto helpers --------------------------------------------------------------------------
namespace detail {
inline std::vector<unsigned char> b64decode(const std::string& in) {
    static const std::string chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::vector<unsigned char> out;
    unsigned val = 0;  // unsigned: only the low bits matter, and overflow must be harmless
    int bits = -8;
    for (char c : in) {
        if (c == '=') break;
        auto p = chars.find(c);
        if (p == std::string::npos) throw LicenseError("bad_response", "bad base64");
        val = (val << 6) + (unsigned)p; bits += 6;
        if (bits >= 0) { out.push_back((unsigned char)((val >> bits) & 0xFF)); bits -= 8; }
    }
    return out;
}

inline std::string b64encode(const unsigned char* d, size_t n) {
    static const char* chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    unsigned val = 0;
    int bits = -6;
    for (size_t i = 0; i < n; i++) {
        val = (val << 8) + d[i]; bits += 8;
        while (bits >= 0) { out += chars[(val >> bits) & 0x3F]; bits -= 6; }
    }
    if (bits > -6) out += chars[((val << 8) >> (bits + 8)) & 0x3F];
    while (out.size() % 4) out += '=';
    return out;
}

inline bool ed25519Verify(const std::vector<unsigned char>& pub, const std::string& msg, const std::vector<unsigned char>& sig) {
    if (pub.size() != 32 || sig.size() != 64) return false;
#ifdef KEYSTAMP_USE_SODIUM
    if (sodium_init() < 0) return false;
    return crypto_sign_verify_detached(sig.data(), (const unsigned char*)msg.data(), msg.size(), pub.data()) == 0;
#else
    EVP_PKEY* key = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr, pub.data(), pub.size());
    if (!key) return false;
    EVP_MD_CTX* ctx = EVP_MD_CTX_new();
    bool ok = ctx && EVP_DigestVerifyInit(ctx, nullptr, nullptr, nullptr, key) == 1 &&
              EVP_DigestVerify(ctx, sig.data(), sig.size(), (const unsigned char*)msg.data(), msg.size()) == 1;
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(key);
    return ok;
#endif
}

inline std::string sha256hex(const std::string& s) {
    unsigned char h[32];
#ifdef KEYSTAMP_USE_SODIUM
    crypto_hash_sha256(h, (const unsigned char*)s.data(), s.size());
#else
    SHA256((const unsigned char*)s.data(), s.size(), h);
#endif
    static const char* hx = "0123456789abcdef";
    std::string o;
    for (unsigned char c : h) { o += hx[c >> 4]; o += hx[c & 15]; }
    return o;
}

inline std::string randomB64(size_t n) {
    std::vector<unsigned char> b(n);
#ifdef KEYSTAMP_USE_SODIUM
    randombytes_buf(b.data(), n);
#else
    if (RAND_bytes(b.data(), (int)n) != 1) throw LicenseError("bad_response", "no random source");
#endif
    return b64encode(b.data(), n);
}

inline long long now() { return (long long)std::time(nullptr); }

#ifdef _WIN32
// Paths are UTF-8 on every system. One that isn't valid UTF-8 comes from an app that uses Windows' own code page.
inline std::filesystem::path filePath(const std::string& s) {
    std::wstring w(s.size(), L'\0');
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), (int)s.size(), &w[0], (int)w.size());
    if (n <= 0) n = MultiByteToWideChar(CP_ACP, 0, s.data(), (int)s.size(), &w[0], (int)w.size());
    w.resize(n > 0 ? n : 0);
    return w;
}
inline std::string toUtf8(const std::wstring& w) {
    std::string s(w.size() * 3, '\0');
    int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), &s[0], (int)s.size(), nullptr, nullptr);
    s.resize(n > 0 ? n : 0);
    return s;
}
#else
inline const std::string& filePath(const std::string& s) { return s; }
#endif

inline std::string readFile(const std::string& p) {
    std::ifstream f(filePath(p), std::ios::binary);
    if (!f) return "";
    std::stringstream ss; ss << f.rdbuf();
    return ss.str();
}

inline void mkdirs(const std::string& path) {
#ifdef _WIN32
    std::error_code ignored;
    std::filesystem::create_directories(filePath(path), ignored);
#else
    std::string cur;
    for (size_t i = 0; i < path.size(); i++) {
        cur += path[i];
        if ((path[i] == '/' || i + 1 == path.size()) && cur.size() > 1) mkdir(cur.c_str(), 0700);
    }
#endif
}

// Makes `data` the whole content of file `p`, by writing a new file and renaming it over the old one: a
// full disk or a crash halfway can't lose the saved key, and another copy of the app never reads half
// a file. Off Windows the file is owner-only (0600) from the start, because it holds the license key.
// If the old file can't be replaced (held open, or a read-only folder) it is overwritten in place;
// `force` does that after any failure, so removing an approval also works when the disk is full.
inline bool writeFile(const std::string& dir, const std::string& file, const std::string& data, bool force = false) {
    mkdirs(dir);
    const auto p = filePath(file), tmp = filePath(file + ".tmp" + sha256hex(randomB64(16)).substr(0, 12));
#ifdef _WIN32
    std::error_code ec, ignored;
    {
        std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
        f << data;
        f.close();
        if (!f) ec = std::make_error_code(std::errc::io_error);
    }
    if (!ec) {
        std::filesystem::rename(tmp, p, ec);
        // Refused while another program has the file open, usually only for a moment.
        for (int i = 0; i < 4 && ec; i++) {
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
            std::filesystem::rename(tmp, p, ec);
        }
        if (!ec) return true;
    }
    std::filesystem::remove(tmp, ignored);
    const bool busy = ec == std::errc::permission_denied || ec.value() == 32;  // 32: ERROR_SHARING_VIOLATION
    if (!force && !busy) return false;
    std::fstream f(p, std::ios::binary | std::ios::in | std::ios::out);  // must exist; not truncated
    f << data;
    f.close();
    if (!f) return false;
    std::filesystem::resize_file(p, data.size(), ec);
    return !ec;
#else
    auto writeAll = [&](int fd) {
        size_t off = 0;
        bool ok = fchmod(fd, 0600) == 0;
        while (ok && off < data.size()) {
            ssize_t n = write(fd, data.data() + off, data.size() - off);
            if (n <= 0) ok = false; else off += (size_t)n;
        }
        ok = ok && ftruncate(fd, (off_t)data.size()) == 0;
        fsync(fd);
        return close(fd) == 0 && ok;
    };
    int fd = open(tmp.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    int why = errno;
    if (fd >= 0) {
        why = 0;
        if (writeAll(fd)) {
            if (rename(tmp.c_str(), p.c_str()) == 0) return true;
            why = errno;
        }
        unlink(tmp.c_str());
    }
    if (!force && why != EACCES && why != EPERM && why != EBUSY) return false;
    fd = open(p.c_str(), O_WRONLY);
    return fd >= 0 && writeAll(fd);
#endif
}

// Held while the saved key is looked at and written, so two copies of the app can't undo each other. Waits at
// most a second, then goes on without it.
// shortcut: two copies clearing the same crashed lock at the same instant can both get in; use a system file lock if that ever matters
class FileLock {
    std::string file_;
    bool mine_ = false;
    bool create() const {
#ifdef _WIN32
        HANDLE h = CreateFileW(filePath(file_).c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
        return h != INVALID_HANDLE_VALUE && CloseHandle(h);
#else
        int fd = open(file_.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        return fd >= 0 && close(fd) == 0;
#endif
    }
    void remove() const {
#ifdef _WIN32
        DeleteFileW(filePath(file_).c_str());
#else
        unlink(file_.c_str());
#endif
    }
    // Seconds since it was made, or -1 if it isn't there.
    long long age() const {
#ifdef _WIN32
        WIN32_FILE_ATTRIBUTE_DATA a;
        if (!GetFileAttributesExW(filePath(file_).c_str(), GetFileExInfoStandard, &a)) return -1;
        const long long t = ((long long)a.ftLastWriteTime.dwHighDateTime << 32) | a.ftLastWriteTime.dwLowDateTime;
        return std::llabs(now() - (t / 10000000 - 11644473600LL));
#else
        struct stat st;
        return stat(file_.c_str(), &st) ? -1 : std::llabs(now() - (long long)st.st_mtime);
#endif
    }
public:
    FileLock(const std::string& dir, const std::string& file) : file_(file + ".lock") {
        mkdirs(dir);
        for (int waits = 0, odd = 0; waits < 50 && odd < 5; waits++) {
            if ((mine_ = create())) return;
            const long long old = age();
            odd = old < 0 ? odd + 1 : 0;  // just released, or this folder takes no new files
            if (old > 5) remove();        // left by a crash
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
    }
    ~FileLock() { if (mine_) remove(); }
    FileLock(const FileLock&) = delete;
    FileLock& operator=(const FileLock&) = delete;
};

inline std::string trim(std::string s) {
    while (!s.empty() && isspace((unsigned char)s.back())) s.pop_back();
    size_t i = 0;
    while (i < s.size() && isspace((unsigned char)s[i])) i++;
    return s.substr(i);
}

inline std::string env(const char* k) {
#ifdef _WIN32
    std::wstring v(32768, L'\0');  // the longest Windows allows
    v.resize(GetEnvironmentVariableW(std::wstring(k, k + strlen(k)).c_str(), &v[0], (DWORD)v.size()));
    return toUtf8(v);
#else
    const char* v = std::getenv(k);
    return v ? v : "";
#endif
}

inline std::string join(const std::string& a, const std::string& b) {
#ifdef _WIN32
    return a + "\\" + b;
#else
    return a + "/" + b;
#endif
}
}  // namespace detail

// ---- machine id ------------------------------------------------------------------------------
// The OS's own install id: Windows MachineGuid, macOS IOPlatformUUID, Linux /etc/machine-id.
inline std::string rawMachineId() {
#ifdef _WIN32
    char buf[128]; DWORD len = sizeof buf;
    if (RegGetValueA(HKEY_LOCAL_MACHINE, "SOFTWARE\\Microsoft\\Cryptography", "MachineGuid",
                     RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, buf, &len) == ERROR_SUCCESS)
        return buf;
    return "";
#elif defined(__APPLE__)
    std::string out;
    if (FILE* p = popen("/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice", "r")) {
        char b[512];
        while (fgets(b, sizeof b, p)) out += b;
        pclose(p);
    }
    auto k = out.find("\"IOPlatformUUID\"");
    if (k == std::string::npos) return "";
    auto q1 = out.find('"', out.find('=', k));
    auto q2 = q1 == std::string::npos ? q1 : out.find('"', q1 + 1);
    return q2 == std::string::npos ? "" : out.substr(q1 + 1, q2 - q1 - 1);
#else
    for (const char* f : {"/etc/machine-id", "/var/lib/dbus/machine-id"}) {
        auto v = detail::trim(detail::readFile(f));
        if (!v.empty()) return v;
    }
    return "";
#endif
}

// %LOCALAPPDATA%\<app>, ~/Library/Application Support/<app>, or $XDG_CONFIG_HOME/<app>.
inline std::string defaultCacheDir(const std::string& app) {
#ifdef _WIN32
    auto b = detail::env("LOCALAPPDATA");
    if (b.empty()) b = detail::env("USERPROFILE") + "\\AppData\\Local";
    return b + "\\" + detail::toUtf8(detail::filePath(app).wstring());
#elif defined(__APPLE__)
    return detail::env("HOME") + "/Library/Application Support/" + app;
#else
    auto b = detail::env("XDG_CONFIG_HOME");
    if (b.empty()) b = detail::env("HOME") + "/.config";
    return b + "/" + app;
#endif
}

// hex(SHA-256("keystamp:" + product + ":" + raw))[0:32], the same in every Keystamp SDK.
// If the OS id can't be read, a random id is created once and kept in fallbackDir.
inline std::string machineId(const std::string& product, std::string fallbackDir = "") {
    std::string raw = rawMachineId();
    if (raw.empty()) {
        if (fallbackDir.empty()) fallbackDir = defaultCacheDir(product);
        auto f = detail::join(fallbackDir, "machine-id");
        raw = detail::trim(detail::readFile(f));
        if (raw.empty()) {
            raw = detail::sha256hex(detail::randomB64(32)).substr(0, 32);
            detail::writeFile(fallbackDir, f, raw);
        }
    }
    return detail::sha256hex("keystamp:" + product + ":" + raw).substr(0, 32);
}

// ---- license ---------------------------------------------------------------------------------
struct License {
    std::string key, plan, kind;  // kind: perpetual | subscription | trial
    std::vector<std::string> features;
    long long expires = 0;        // unix seconds, 0 = never
    std::vector<unsigned char> secret;
    long long epoch = 0;
    int seats = 0, seatsUsed = 0;
    int concurrent = 0;           // floating limit; 0 = node-locked
    int heartbeatSec = 180;
    bool offline = false;         // came from the offline cache
    long long offlineUntil = 0;
    std::string envData, envSig;  // the signed original (for the cache)

    // A feature only counts while the license itself is still in date.
    bool has(const std::string& f) const {
        if (expires && expires < detail::now()) return false;
        for (auto& x : features) if (x == f) return true;
        return false;
    }

    static License from(const json::Value& d) {
        License l;
        l.plan = d["plan"].str();
        l.kind = d["kind"].str();
        for (auto& f : d["features"].a) if (f.type == json::Value::String) l.features.push_back(f.s);
        l.expires = d["expires"].num();
        if (!d["secret"].str().empty()) l.secret = detail::b64decode(d["secret"].str());
        l.epoch = d["epoch"].num();
        l.seats = (int)d["seats"].num();
        l.seatsUsed = (int)d["seats_used"].num();
        l.concurrent = (int)d["concurrent"].num();
        int hb = (int)d["hb_interval"].num();
        l.heartbeatSec = hb > 0 ? hb : 180;
        return l;
    }
};

struct HttpResponse { int status = 0; std::string body; };
// POST `body` (JSON) to `url`. Throw anything (or return status 0) for "couldn't reach the server".
using Transport = std::function<HttpResponse(const std::string& url, const std::string& body)>;

#ifndef KEYSTAMP_NO_CURL
inline Transport curlTransport(long timeoutSec = 10) {
    static std::once_flag once;
    std::call_once(once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });
    return [timeoutSec](const std::string& url, const std::string& body) {
        HttpResponse r;
        CURL* c = curl_easy_init();
        if (!c) return r;
        struct curl_slist* h = curl_slist_append(nullptr, "Content-Type: application/json");
        // Real replies are a few KB; stop reading past 1 MiB (returning less than given aborts curl).
        auto sink = +[](char* p, size_t s, size_t n, void* u) -> size_t {
            auto* out = (std::string*)u;
            if (out->size() + s * n > (1u << 20)) return 0;
            out->append(p, s * n);
            return s * n;
        };
        curl_easy_setopt(c, CURLOPT_URL, url.c_str());
        curl_easy_setopt(c, CURLOPT_HTTPHEADER, h);
        curl_easy_setopt(c, CURLOPT_POSTFIELDS, body.c_str());
        curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, (long)body.size());
        curl_easy_setopt(c, CURLOPT_TIMEOUT, timeoutSec);
        curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, sink);
        curl_easy_setopt(c, CURLOPT_WRITEDATA, &r.body);
        if (curl_easy_perform(c) == CURLE_OK) {
            long code = 0;
            curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &code);
            r.status = (int)code;
        }
        curl_slist_free_all(h);
        curl_easy_cleanup(c);
        return r;
    };
}
#endif

// ---- low-level protocol client ---------------------------------------------------------------
class LicenseClient {
public:
    std::string product;
    Transport transport;

    LicenseClient(const std::string& server, const std::string& product_, const std::string& publicKeyB64)
        : product(product_) {
        pub_ = detail::b64decode(publicKeyB64);
        if (pub_.size() != 32) throw std::invalid_argument("publicKey must be the 32-byte Ed25519 key, base64");
        base_ = server;
        while (!base_.empty() && base_.back() == '/') base_.pop_back();
        base_ += "/v1/products/" + product;
#ifndef KEYSTAMP_NO_CURL
        transport = curlTransport();
#endif
    }

    bool verifySig(const std::string& data, const std::string& sigB64) const {
        try { return detail::ed25519Verify(pub_, data, detail::b64decode(sigB64)); } catch (...) { return false; }
    }

    // Full login: init (one-time challenge) then license. Throws LicenseError if refused.
    License activate(const std::string& key, const std::string& machineId) { return activateReplacing(key, machineId, ""); }

    // The same, and this machine takes over the seat of an old activation on the key. `replaces` is the
    // instance id an app that used Lemon Squeezy saved. Empty: a normal activate().
    // Not an overload: that would break std::thread(&LicenseClient::activate, ...) in existing apps.
    License activateReplacing(const std::string& key, const std::string& machineId, const std::string& replaces) {
        try { return login(key, machineId, replaces); }
        catch (const LicenseError& e) { if (e.reason() != "bad_session") throw; }
        return login(key, machineId, replaces);  // that login was lost, not the key: one fresh try
    }

    // One re-check while the app runs.
    License heartbeat(const std::string& key, const std::string& machineId) {
        auto hb = callWithNonce("/heartbeat", {{"key", key}, {"hwid", machineId}}, "heartbeat");
        // The signed reply names the machine and key it approved; it must be ours. (Servers from
        // before this check don't send the fields, so their absence is allowed.)
        if (!hb["hwid"].isNull() && hb["hwid"].str() != machineId) throw LicenseError("replay", "heartbeat reply is for another machine");
        // The server trims the key before it makes the fingerprint.
        if (!hb["kid"].isNull() && hb["kid"].str() != detail::sha256hex(detail::trim(key)).substr(0, 32)) throw LicenseError("replay", "heartbeat reply is for another license");
        License l = License::from(hb);
        l.key = key;
        return l;
    }

    // Give this machine's seat back.
    void deactivate(const std::string& key, const std::string& machineId) {
        callWithNonce("/deactivate", {{"key", key}, {"hwid", machineId}}, "deactivate");
    }

    // Start (or resume) this machine's free trial. Returns the trial key.
    std::string startTrial(const std::string& machineId) {
        auto r = callWithNonce("/trial", {{"hwid", machineId}}, "trial");
        if (r["hwid"].str() != machineId || r["key"].str().empty())
            throw LicenseError("replay", "trial reply is for another machine");
        return r["key"].str();
    }

private:
    std::vector<unsigned char> pub_;
    std::string base_;

    License login(const std::string& key, const std::string& machineId, const std::string& replaces) {
        auto nonce = detail::randomB64(32);
        auto init = call("/init", {{"nonce", nonce}}, "init");
        if (init["nonce"].str() != nonce) throw LicenseError("replay", "init reply does not carry our nonce");
        auto challenge = init["challenge"].str();
        std::vector<std::pair<std::string, std::string>> body = {{"key", key}, {"hwid", machineId}, {"sessionid", init["sessionid"].str()}, {"challenge", challenge}};
        if (!replaces.empty()) body.emplace_back("replaces", replaces);
        auto lic = call("/license", body, "license");
        bool ok = lic["status"].str() == "ok";
        if (lic["challenge"].str() != challenge || (ok && lic["nonce"].str() != nonce))
            throw LicenseError("replay", "license reply does not match this login");
        if (!ok) throw LicenseError(lic["reason"].str().empty() ? "refused" : lic["reason"].str());
        if (lic["hwid"].str() != machineId) throw LicenseError("replay", "license reply is for another machine");
        License l = License::from(lic);
        l.key = key; l.envData = lic["__data"].str(); l.envSig = lic["__sig"].str();
        return l;
    }

    HttpResponse post(const std::string& path, const std::vector<std::pair<std::string, std::string>>& body) {
        if (!transport) throw LicenseError("offline", "no transport set (KEYSTAMP_NO_CURL is defined)");
        HttpResponse r;
        try { r = transport(base_ + path, json::object(body)); }
        catch (const std::exception& e) { throw LicenseError("offline", std::string("license server unreachable: ") + e.what()); }
        catch (...) { throw LicenseError("offline", "license server unreachable"); }
        if (r.status == 0) throw LicenseError("offline", "license server unreachable");
        return r;
    }

    json::Value call(const std::string& path, const std::vector<std::pair<std::string, std::string>>& body, const std::string& expectType) {
        auto r = post(path, body);
        json::Value env;
        try { env = json::parse(r.body); } catch (...) {}
        auto data = env["data"].str(), sig = env["sig"].str();
        if (env["data"].type != json::Value::String || sig.empty())
            throw LicenseError(r.status == 429 ? "rate_limited" : "bad_response", "license server returned HTTP " + std::to_string(r.status));
        if (!verifySig(data, sig)) throw LicenseError("bad_signature");
        json::Value msg;
        try { msg = json::parse(data); } catch (...) { throw LicenseError("bad_response", "bad signed data"); }
        if (msg["t"].str() != expectType || msg["product"].str() != product)
            throw LicenseError("bad_response", "reply is for a different request");
        // The signed original, for the cache. Kept in the reply, not in the client: a background check
        // and a call from the app can be in here at the same time.
        msg.o["__data"].type = msg.o["__sig"].type = json::Value::String;
        msg.o["__data"].s = data; msg.o["__sig"].s = sig;
        return msg;
    }

    // Every call except a license login: the reply must echo our nonce, and a refusal becomes a
    // LicenseError with the server's reason.
    json::Value callWithNonce(const std::string& path, std::vector<std::pair<std::string, std::string>> body, const std::string& expectType) {
        auto nonce = detail::randomB64(16);
        body.emplace_back("nonce", nonce);
        auto r = call(path, body, expectType);
        if (r["nonce"].str() != nonce) throw LicenseError("replay", path.substr(1) + " reply does not carry our nonce");
        if (r["status"].str() != "ok") throw LicenseError(r["reason"].str().empty() ? "refused" : r["reason"].str());
        return r;
    }
};

// ---- the easy way ----------------------------------------------------------------------------
struct Options {
    std::string server, product, publicKey;
    std::string appName;             // names the cache folder; defaults to product
    double offlineGraceDays = 7;     // how long a cached license works offline; 0 = off
    std::string cacheDir;            // default: per-user app data folder
    std::string machineId;           // default: keystamp::machineId(product, cacheDir)
    bool heartbeat = true;           // re-check in the background
    std::function<void(const LicenseError&)> onRevoked;  // background thread
    std::function<void(const License&)> onChange;        // background thread
};

class Keystamp {
public:
    LicenseClient client;

    explicit Keystamp(Options o) : client(o.server, o.product, o.publicKey), o_(std::move(o)) {
        graceSec_ = (long long)((o_.offlineGraceDays > 0 ? o_.offlineGraceDays : 0) * 86400);
        dir_ = o_.cacheDir.empty() ? defaultCacheDir(o_.appName.empty() ? o_.product : o_.appName) : o_.cacheDir;
        std::string safe = o_.product;
        for (auto& c : safe) if (!(isalnum((unsigned char)c) || c == '.' || c == '-' || c == '_')) c = '_';
        file_ = detail::join(dir_, "keystamp-" + safe + ".json");
        mid_ = o_.machineId.empty() ? keystamp::machineId(o_.product, dir_) : o_.machineId;
    }
    ~Keystamp() { stop(); }
    Keystamp(const Keystamp&) = delete;
    Keystamp& operator=(const Keystamp&) = delete;

    const std::string& machineId() const { return mid_; }
    const std::string& cacheFile() const { return file_; }
    std::string savedKey() const { return load().key; }

    // The current license (empty plan if none).
    License license() const { std::lock_guard<std::mutex> g(mu_); return lic_; }
    // Poll this from your main loop: true once the license was refused mid-session or the offline
    // grace ran out. revokedReason() says why.
    bool revoked() const { return revoked_; }
    LicenseError revokedReason() const { std::lock_guard<std::mutex> g(mu_); return revokedErr_; }

    // Check a key online and remember it (first run, or the user typed a new key).
    // If stop(), close() or deactivate() is called while it waits, it throws not_activated.
    License activate(std::string key) { return activateReplacing(std::move(key), ""); }

    // The same, taking over the seat of an old Lemon Squeezy activation (see LicenseClient). `replaces`
    // is sent by this call only: it isn't saved, and later checks don't send it.
    License activateReplacing(std::string key, const std::string& replaces) {
        key = detail::trim(key);
        if (key.empty()) throw LicenseError("no_key");
        Login l(this, key);
        return login(l, false, replaces);
    }

    // Re-check the saved key. Offline, the signed cache is accepted for offlineGraceDays.
    License check() {
        auto key = savedKey();
        if (key.empty()) throw LicenseError("no_key");
        Login l(this, key);
        return login(l, true);
    }

    // Start (or resume) this machine's free trial and activate it.
    License startTrial() {
        Login l(this, "");
        auto key = client.startTrial(mid_);
        {
            std::lock_guard<std::mutex> g(mu_);
            l.key = key;
            if (l.dropped) throw LicenseError("not_activated");
        }
        return login(l, false);
    }

    // Sign out: give this machine's seat back and forget the key. If the seat could not be handed back
    // (no connection, release_limit, offline_active) this throws and the key stays saved, so calling it
    // again later can still free the seat. The license ends either way.
    void deactivate() {
        auto key = savedKey();
        { std::lock_guard<std::mutex> g(mu_); for (auto* l : pending_) l->signedOut = true; }
        stop();
        { std::lock_guard<std::mutex> g(mu_); inUse_.clear(); }
        auto finish = [&](bool forget) {
            std::lock_guard<std::mutex> g(mu_);
            if (!inUse_.empty()) return;  // a new activate() finished while we waited: leave it alone
            if (forget) saveOver(key, "", "", "");  // not a key another copy switched to
            lic_ = License();
        };
        try { if (!key.empty()) client.deactivate(key, mid_); }
        catch (const LicenseError& e) {
            const auto& r = e.reason();
            // After these the server still counts this machine, so the key must be kept.
            finish(e.isRefusal() && r != "release_limit" && r != "offline_active" && r != "bad_signature" && r != "replay");
            throw;
        }
        catch (...) { finish(false); throw; }
        finish(true);
    }

    // Call on exit. Floating licenses give their "running now" slot back.
    void close() {
        stop();
        License l;
        { std::lock_guard<std::mutex> g(mu_); inUse_.clear(); l = lic_; }
        if (l.concurrent > 0 && !l.offline && !l.key.empty()) {
            try { client.deactivate(l.key, mid_); } catch (...) {}
        }
    }

    // Stop background re-checks. An activate(), check() or startTrial() still waiting on the server
    // throws not_activated instead of saving its result.
    void stop() {
        {
            std::lock_guard<std::mutex> g(mu_);
            stopping_ = true;
            gen_++;
            for (auto* l : pending_) l->dropped = true;
            if (thread_.get_id() == std::this_thread::get_id()) return;  // from a callback: the loop ends after it
            joining_ = true;
        }
        cv_.notify_all();
        if (thread_.joinable()) thread_.join();
        std::lock_guard<std::mutex> g(mu_);
        stopping_ = joining_ = false;
    }

private:
    struct Cache { std::string key, data, sig; };
    static constexpr int kMaxMissed = 3;  // lost beats in a row a running session survives without an offline cache
    // One activate(), check(), startTrial() or full re-check waiting on the server. Guarded by mu_.
    struct Login {
        Keystamp* k;
        std::string key;
        bool dropped = false, signedOut = false;
        Login(Keystamp* k_, const std::string& key_) : k(k_), key(key_) { std::lock_guard<std::mutex> g(k->mu_); k->pending_.push_back(this); }
        ~Login() { std::lock_guard<std::mutex> g(k->mu_); k->end(this); }
        Login(const Login&) = delete;
        Login& operator=(const Login&) = delete;
    };
    Options o_;
    long long graceSec_ = 0;
    std::string dir_, file_, mid_;
    mutable std::mutex mu_;
    std::condition_variable cv_;
    std::thread thread_;
    // Everything below is guarded by mu_, and so is writing the cache file.
    bool stopping_ = false, joining_ = false, running_ = false;
    // Changes on every stop() and every new license. A background check that started under an older
    // value drops its result instead of saving it or reinstating the license.
    unsigned long long gen_ = 0;
    std::vector<Login*> pending_;  // oldest first
    std::string inUse_;            // the key whose seat this app is using
    long long lastFull_ = 0;       // when the last full login succeeded
    bool cached_ = false;          // that login's reply is on disk and still describes the license
    std::string reLogin_;          // the heartbeat values that last caused a full login
    int missed_ = 0;
    std::atomic<bool> revoked_{false};
    License lic_;
    LicenseError revokedErr_{"none", "not revoked"};

    // The functions from here to use() need mu_ held, except login() and finish().
    void end(Login* l) { pending_.erase(std::remove(pending_.begin(), pending_.end(), l), pending_.end()); }

    License login(Login& l, bool offlineOk, const std::string& replaces = "") {
        License lic;
        try { lic = client.activateReplacing(l.key, mid_, replaces); }
        catch (const LicenseError& e) {
            std::lock_guard<std::mutex> g(mu_);
            if (e.isRefusal()) {
                saveOver(l.key, l.key, "", "");  // no offline grace for a refused key
                throw;
            }
            if (l.dropped) throw LicenseError("not_activated");
            if (!offlineOk) throw;
            return use(fromCache(l.key));
        }
        if (!finish(l, lic, [&] { saveLogin(lic, !offlineOk); use(lic); })) throw LicenseError("not_activated");
        return lic;
    }

    // Ends a successful login: calls `then` with mu_ held, or returns false if the login was dropped
    // while it waited. A dropped login's seat is given back when nothing here uses it: always after a
    // sign-out, otherwise only a floating slot (releasing a node-locked seat counts against the
    // customer's limited moves).
    bool finish(Login& l, const License& lic, const std::function<void()>& then) {
        {
            std::lock_guard<std::mutex> g(mu_);
            for (auto* p : pending_) {
                if (p == &l || l.dropped) break;
                if (p->key != l.key) p->dropped = true;  // an older login for another key lost the race
            }
            end(&l);
            if (!l.dropped) { then(); return true; }
            bool used = inUse_ == l.key;
            for (auto* p : pending_) used = used || (!p->dropped && p->key == l.key);
            if (used || !(l.signedOut || lic.concurrent > 0)) return false;
        }
        try { client.deactivate(l.key, mid_); } catch (...) {}
        return false;
    }

    // `entered`: a key the user just typed, or a new trial. A re-check must not undo what another copy of
    // the app did meanwhile: switch to a new key, or sign out.
    void saveLogin(const License& l, bool entered) {
        lastFull_ = detail::now();
        cached_ = (entered ? save(l.key, l.envData, l.envSig) : saveOver(l.key, l.key, l.envData, l.envSig)) && graceSec_ > 0;
    }

    License use(const License& l) {
        lic_ = l;
        inUse_ = l.key;
        missed_ = 0;
        reLogin_.clear();
        gen_++;
        revoked_ = false;
        if (!joining_) {  // otherwise another thread is in stop(), and that wins
            stopping_ = false;
            if (o_.heartbeat && !running_) {
                if (thread_.joinable()) thread_.join();  // already past its last use of mu_
                running_ = true;
                thread_ = std::thread([this] { loop(); });
            }
        }
        cv_.notify_all();
        return l;
    }

    // Runs until stop(), or until there is no license left to check. Clearing running_ under the same
    // lock as that decision means use() either sees a loop that will pick up its license, or starts one.
    void loop() {
        std::unique_lock<std::mutex> lk(mu_);
        while (!stopping_ && !lic_.key.empty()) {
            const License cur = lic_;
            const auto gen = gen_;
            const int sec = cur.offline ? (std::min)(cur.heartbeatSec, 60) : cur.heartbeatSec;
            if (cv_.wait_for(lk, std::chrono::seconds(sec), [&] { return stopping_ || gen != gen_; })) continue;
            lk.unlock();
            tick(cur, gen);
            lk.lock();
        }
        running_ = false;
    }

    // What a renewal, upgrade or downgrade changes.
    static std::string signedValues(const License& l) {
        std::string s = std::to_string(l.expires) + "\n" + l.plan + "\n" + l.kind;
        for (auto& f : l.features) s += "\n" + f;
        return s;
    }

    void tick(const License& cur, unsigned long long gen) {
        bool full;
        std::string reLogin;
        {
            std::lock_guard<std::mutex> g(mu_);
            const long long age = detail::now() - lastFull_;
            // Offline start, or the last full login is a day old: do one, so the cache stays fresh.
            full = cur.offline || age > 86400 || age < -86400;
            reLogin = reLogin_;
        }
        License next;
        LicenseError err("none");
        bool failed = false, gone = false, beat = false, loginMissed = false;
        try {
            if (!full) {
                auto hb = client.heartbeat(cur.key, mid_);
                next = cur;
                next.plan = hb.plan; next.kind = hb.kind; next.features = hb.features; next.expires = hb.expires; next.secret = hb.secret; next.epoch = hb.epoch;
                beat = true;
                // Renewed, upgraded or downgraded: the cached reply is out of date, so replace it now.
                auto v = signedValues(next);
                if (v != signedValues(cur) && v != reLogin) { full = true; reLogin = v; }
            }
            if (full) {
                Login l(this, cur.key);
                License lic;
                try { lic = client.activate(cur.key, mid_); }
                catch (const LicenseError& e) { if (!beat || e.isRefusal()) throw; loginMissed = true; }
                if (!loginMissed) {
                    if (!finish(l, lic, [&] { if (gen == gen_) saveLogin(lic, false); })) return;
                    next = lic;
                }
            }
        } catch (const LicenseError& e) { failed = true; err = e; }
        bool changed = !failed && (cur.offline || next.plan != cur.plan || next.features != cur.features);
        {
            std::lock_guard<std::mutex> g(mu_);
            if (gen != gen_) return;  // stopped, signed out or given a new key while we waited on the server
            if (!failed) {
                // The heartbeat got through but the login didn't: the cache is out of date, retry next beat.
                if (loginMissed) { lastFull_ = 0; cached_ = false; }
                lic_ = next;
                missed_ = 0;
                reLogin_ = reLogin;
            } else if (err.isRefusal()) {
                saveOver(cur.key, cur.key, "", "");
                gone = true;
            } else if (cur.offline || cached_ || ++missed_ > kMaxMissed) {
                // Otherwise there is no up-to-date approval on disk (grace off, unwritable folder, terms
                // just changed), and a brief outage is still tolerated.
                try { auto cached = fromCache(cur.key); if (!cur.offline) lic_ = cached; }
                catch (const LicenseError& e) { gone = true; err = e; }
            }
            if (gone) { lic_ = License(); inUse_.clear(); revokedErr_ = err; revoked_ = true; }
        }
        // A callback may call activate(), which throws if it is refused or stop() is called meanwhile. An
        // exception leaving this thread would end the app.
        try {
            if (gone && o_.onRevoked) o_.onRevoked(err);
            if (changed && o_.onChange) o_.onChange(next);
        } catch (const LicenseError&) {}
    }

    License fromCache(const std::string& key) const {
        auto c = load();
        if (c.data.empty() || c.key != key || graceSec_ == 0 || !client.verifySig(c.data, c.sig)) throw LicenseError("offline");
        json::Value d;
        try { d = json::parse(c.data); } catch (...) { throw LicenseError("offline"); }
        if (d["t"].str() != "license" || d["product"].str() != client.product || d["status"].str() != "ok" || d["hwid"].str() != mid_)
            throw LicenseError("offline");
        long long now = detail::now(), ts = d["ts"].num(), exp = d["expires"].num();
        if (ts > now + 86400) throw LicenseError("clock");
        if (exp && exp < now) throw LicenseError("expired");
        long long until = ts + graceSec_;
        if (exp && exp < until) until = exp;
        if (until < now) throw LicenseError("grace_expired");
        License l = License::from(d);
        l.key = key; l.offline = true; l.offlineUntil = until;
        return l;
    }

    Cache load() const {
        for (int tries = 0; ; tries++) {
            Cache c;
            try {
                auto j = json::parse(detail::readFile(file_));
                c.key = j["key"].str();
                c.data = j["envelope"]["data"].str();
                c.sig = j["envelope"]["sig"].str();
                return c;
            } catch (...) {}
#ifdef _WIN32
            // Windows locks the file for a moment while another copy of the app replaces it.
            if (tries < 4 && GetFileAttributesW(detail::filePath(file_).c_str()) != INVALID_FILE_ATTRIBUTES) {
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
                continue;
            }
#endif
            return Cache();
        }
    }

    bool save(const std::string& key, const std::string& data, const std::string& sig) {
        detail::FileLock lock(dir_, file_);
        return write(key, data, sig);
    }
    // Saves only while `over` is still the saved key. Look and write are one step: a copy of the app that
    // saves another key meanwhile waits for the lock file, or we do.
    bool saveOver(const std::string& over, const std::string& key, const std::string& data, const std::string& sig) {
        detail::FileLock lock(dir_, file_);
        return savedKey() == over && write(key, data, sig);
    }

    // Whether it is on disk now.
    bool write(const std::string& key, const std::string& data, const std::string& sig) {
        std::string s = "{";
        if (!key.empty()) s += "\"key\":" + json::quote(key);
        if (!data.empty() && graceSec_ > 0)
            s += ",\"envelope\":{\"data\":" + json::quote(data) + ",\"sig\":" + json::quote(sig) + "}";
        return detail::writeFile(dir_, file_, s + "}", data.empty() || graceSec_ == 0);
    }
};

}  // namespace keystamp
