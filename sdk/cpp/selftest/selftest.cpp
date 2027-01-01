// Self-check used by test/sdks-test.js:
//   selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>
#include "../keystamp.hpp"
#include <iostream>

static int fail(const std::string& m) { std::cout << "FAIL: " << m << std::endl; return 1; }

// One scenario against the scripted server of test/audit-sdk-native-test.js.
static int session(const std::string& name, const std::string& server, const std::string& pub, const std::string& cache) {
    std::atomic<bool> gone{false};
    auto O = [&](bool heartbeat, double grace = 7) {
        keystamp::Options o; o.server = server; o.product = "p"; o.publicKey = pub; o.cacheDir = cache; o.machineId = "M";
        o.heartbeat = heartbeat; o.offlineGraceDays = grace;
        o.onRevoked = [&](const keystamp::LicenseError&) { gone = true; };
        return o;
    };
    auto reason = [](const std::function<void()>& f) -> std::string {
        try { f(); return "ok"; } catch (const keystamp::LicenseError& e) { return e.reason(); }
    };
    auto sleep = [](int ms) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); };
    if (name == "renew" || name == "differs") {
        keystamp::Keystamp ks(O(true));
        ks.activate("K");
        sleep(6500);
        if (gone || ks.license().key.empty()) return fail("license ended: " + ks.revokedReason().reason());
    } else if (name == "upgrade") {
        keystamp::Keystamp ks(O(true));
        ks.activate("K");
        auto is = [&](const std::string& plan, bool offline) { auto l = ks.license(); return l.plan == plan && l.offline == offline; };
        sleep(4500);
        if (!is("max", false)) return fail("the new plan was lost within 3 lost beats");
        sleep(1000);
        if (!is("pro", true)) return fail("the 4th lost beat should use the saved approval");
        sleep(2000);
        if (!is("max", false)) return fail("the new plan is not back online");
    } else if (name == "grace0") {
        keystamp::Keystamp ks(O(true, 0));
        ks.activate("K");
        for (int i = 0; i < 200 && !gone; i++) sleep(100);
        if (!gone || ks.revokedReason().reason() != "offline") return fail("revoked: " + ks.revokedReason().reason());
    } else if (name == "signout") {
        keystamp::Keystamp ks(O(false));
        ks.activate("K");
        for (std::string want : {"offline", "release_limit", "banned"}) {
            auto got = reason([&] { ks.deactivate(); });
            if (got != want) return fail("deactivate: got " + got + ", want " + want);
            if (ks.savedKey() != (want == "banned" ? "" : "K")) return fail("saved key after " + want);
            if (!ks.license().key.empty()) return fail("license still there after " + want);
        }
    } else if (name == "callback") {
        // The app quits while its onRevoked is waiting on a new activate(): it must not crash.
        keystamp::Keystamp* self = nullptr;
        std::atomic<bool> waiting{false};
        auto o = O(true);
        o.onRevoked = [&](const keystamp::LicenseError&) { waiting = true; self->activate("K"); };
        keystamp::Keystamp ks(o);
        self = &ks;
        ks.activate("K");
        for (int i = 0; i < 100 && !waiting; i++) sleep(50);
        if (!waiting) return fail("not revoked");
        sleep(200);
        ks.close();
    } else if (name == "late") {
        keystamp::Keystamp ks(O(true));
        std::string got;
        std::thread t([&] { got = reason([&] { ks.activate("K"); }); });
        sleep(500);
        ks.stop();
        t.join();
        if (got != "not_activated") return fail("late login: " + got);
        if (!ks.savedKey().empty() || !ks.license().key.empty()) return fail("license came back");
    } else if (name == "badsession") {
        keystamp::Keystamp ks(O(false));
        ks.activate("K");  // the first try is answered bad_session
        for (int i = 0; i < 2; i++) if (!ks.check().offline) return fail("not from the cache");  // always bad_session now
        auto got = reason([&] { ks.check(); });
        if (got != "banned") return fail("then: " + got);
        got = reason([&] { ks.check(); });  // no connection
        if (got != "offline") return fail("after the ban: " + got);
    } else if (name == "shared") {
        // Another copy of the app switches to a new key, then signs out, while this one runs on K.
        keystamp::Keystamp ks(O(true)), other(O(false));
        for (std::string want : {"K2", ""}) {
            gone = false;
            ks.activate("K");
            if (want.empty()) other.deactivate(); else other.activate(want);
            for (int i = 0; i < 250 && ks.license().plan != "max"; i++) sleep(20);
            if (ks.license().plan != "max") return fail("no new login");
            if (ks.savedKey() != want) return fail("a background login saved " + ks.savedKey() + " over '" + want + "'");
            for (int i = 0; i < 100 && !gone; i++) sleep(50);
            if (!gone) return fail("not revoked");
            if (ks.savedKey() != want) return fail("a refusal saved " + ks.savedKey() + " over '" + want + "'");
        }
    } else if (name == "folder") {
        auto o = O(false);
        o.cacheDir = ""; o.appName = "\xD0\x9A\xD0\xBB\xD1\x8E\xD1\x87";  // UTF-8
        keystamp::Keystamp ks(o);
        ks.activate("K");
        if (ks.savedKey() != "K") return fail("not saved in " + ks.cacheFile());
    } else if (name == "kid") {
        keystamp::LicenseClient c(server, "p", pub);
        c.heartbeat(" K\n", "M");
        auto got = reason([&] { c.heartbeat("K", "M"); });  // answered for another key
        if (got != "replay") return fail("another key: " + got);
    } else if (name == "lock") {
        // Another copy of the app holds the lock and switches to a new key while this one saves K.
        keystamp::Keystamp ks(O(false));
        ks.activate("K");
        const std::string file = ks.cacheFile(), lock = file + ".lock";
        auto put = [](const std::string& p, const std::string& s) { std::ofstream(p, std::ios::binary | std::ios::trunc) << s; };
        put(file, "{\"key\":\"K\"}");
        put(lock, "");
        std::atomic<bool> done{false};
        std::string result;
        std::thread t([&] { result = reason([&] { ks.check(); }); done = true; });
        sleep(300);
        const bool waited = !done && keystamp::detail::readFile(file) == "{\"key\":\"K\"}";
        put(file, "{\"key\":\"K2\"}");
        std::remove(lock.c_str());
        t.join();
        if (!waited) return fail("saved while another copy held the lock");
        if (result != "ok") return fail("check: " + result);
        if (ks.savedKey() != "K2") return fail("saved " + ks.savedKey() + " over K2");
        put(lock, "");  // left by a crash
        sleep(7000);
        ks.check();
        if (std::ifstream(lock)) return fail("an old lock file stays");
    } else if (name == "atomic") {
        keystamp::Keystamp ks(O(false)), other(O(false));
        ks.activate("K");
        std::atomic<bool> done{false};
        std::thread t([&] { for (int i = 0; i < 100; i++) reason([&] { ks.activate("K"); }); done = true; });
        bool ok = true;
        while (!done) ok = ok && other.savedKey() == "K";
        t.join();
        if (!ok) return fail("saved key missing while saving");
    } else return fail("unknown scenario");
    std::cout << "ALL OK" << std::endl;
    return 0;
}

int main(int argc, char** argv) {
    if (argc == 6 && std::string(argv[1]) == "session") {
        try { return session(argv[2], argv[3], argv[4], argv[5]); }
        catch (const keystamp::LicenseError& e) { return fail(e.reason() + ": " + e.what()); }
    }
    if (argc != 9) { std::cout << "usage: selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>\n"; return 2; }
    std::string server = argv[1], product = argv[2], pub = argv[3], key = argv[4], machine = argv[5], key2 = argv[6], cache = argv[7];
    try {
        keystamp::LicenseClient c(server, product, pub);
        auto lic = c.activate(key, machine);
        if (!lic.has("export")) return fail("feature missing");
        c.heartbeat(key, machine);
        std::cout << "activate + heartbeat ok" << std::endl;
        try { c.activate("NOPE-NOPE", machine); return fail("bad key accepted"); }
        catch (const keystamp::LicenseError& e) { if (e.reason() != "invalid_key" || e.userMessage().find("typos") == std::string::npos) return fail("wrong error " + e.reason()); }
        auto tk = c.startTrial(machine + "-trial");
        c.activate(tk, machine + "-trial");
        c.deactivate(key, machine);
        keystamp::LicenseClient bad(server, product, "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=");
        try { bad.activate(key, machine); return fail("wrong public key accepted"); }
        catch (const keystamp::LicenseError& e) { if (e.reason() != "bad_signature") return fail("wrong error " + e.reason()); }
        std::cout << "low-level ok" << std::endl;

        auto mid = keystamp::machineId(product, cache);
        if (mid.size() != 32 || mid != keystamp::machineId(product, cache)) return fail("machine id");
        auto O = [&](const std::string& srv, double grace = 7) {
            keystamp::Options o; o.server = srv; o.product = product; o.publicKey = pub; o.cacheDir = cache; o.heartbeat = false; o.offlineGraceDays = grace;
            return o;
        };
        keystamp::Keystamp ks(O(server));
        auto l = ks.activate(key2);
        if (!l.has("export") || l.offline || ks.savedKey() != key2) return fail("activate did not save");
        { keystamp::Keystamp k2(O(server)); if (k2.check().offline) return fail("check online"); }
        { keystamp::Keystamp k3(O("http://127.0.0.1:1")); auto o = k3.check(); if (!o.offline || !o.has("export") || o.offlineUntil <= keystamp::detail::now()) return fail("offline grace"); }
        try { keystamp::Keystamp k4(O("http://127.0.0.1:1", 0)); k4.check(); return fail("grace 0 accepted offline"); }
        catch (const keystamp::LicenseError& e) { if (e.reason() != "offline") return fail("wrong error " + e.reason()); }
        try { ks.activate("NOPE-NOPE"); return fail("bad key accepted"); }
        catch (const keystamp::LicenseError& e) { if (e.reason() != "invalid_key" || ks.savedKey() != key2) return fail("saved key lost"); }
        // Background re-checks start, and stop cleanly when the object goes away.
        keystamp::Options ho = O(server); ho.heartbeat = true;
        keystamp::Keystamp live(ho);
        live.activate(key2);
        live.stop();
        std::cout << "high-level ok" << std::endl;

        // Replies that can't be read count as "couldn't reach the server", so the offline grace applies.
        for (std::string mode : {"cut", "types", "deep", "utf8", "endless"}) {
            keystamp::Keystamp k(O(std::string(argv[8]) + "/" + mode));
            if (!k.check().offline) return fail("unreadable reply (" + mode + ")");
        }
        {
            keystamp::Keystamp k(O(server));
            k.client.transport = [](const std::string&, const std::string&) -> keystamp::HttpResponse { throw 1; };
            if (!k.check().offline) return fail("a transport may throw anything");
        }
        {
            // The old activation's id goes out on both tries of that one call, and never again.
            const std::string old = "0b0e8f0c-1111-4222-8333-444455556666", field = ",\"replaces\":\"" + old + "\"}";
            std::vector<std::string> sent;
            keystamp::Keystamp k(O(server));
            k.client.transport = [&, net = k.client.transport](const std::string& u, const std::string& b) {
                bool login = u.find("/license") != std::string::npos;
                if (login) sent.push_back(b);
                auto r = net(u, b);
                return login && sent.size() == 1 ? net(u, b) : r;  // the same login twice: bad_session
            };
            auto has = [&](size_t i) { return sent[i].size() > field.size() && sent[i].compare(sent[i].size() - field.size(), field.size(), field) == 0; };
            k.activateReplacing(key2, old);
            if (sent.size() != 2 || !has(0) || !has(1)) return fail("replaces is not in both tries");
            k.check();
            k.activate(key2);
            k.activateReplacing(key2, "");
            k.client.activateReplacing(key2, k.machineId(), old);
            if (sent.size() != 6 || !has(5)) return fail("replaces is not sent by the client");
            for (size_t i = 2; i < 5; i++) if (sent[i].find("replaces") != std::string::npos) return fail("replaces was sent again");
            // Apps start activate() on a worker thread like this. An overload of either one wouldn't compile here.
            std::thread(&keystamp::Keystamp::activate, &k, key2).join();
            auto low = &keystamp::LicenseClient::activate;
            (k.client.*low)(key2, k.machineId());
            if (sent.size() != 8) return fail("activate through a member function pointer");
        }
        keystamp::License past; past.features = {"export"}; past.expires = keystamp::detail::now() - 5;
        if (past.has("export")) return fail("a feature still counts after the license expired");
        std::cout << "unreadable replies ok" << std::endl;

        // Background checks (the test server asks for one every second).
        auto waitFor = [](const std::function<bool()>& f) {
            for (int i = 0; i < 100 && !f(); i++) std::this_thread::sleep_for(std::chrono::milliseconds(50));
            return f();
        };
        auto net = keystamp::curlTransport();
        {
            // A license activated again from onRevoked must be re-checked like any other.
            std::atomic<int> beats{0}, revokes{0};
            std::atomic<bool> back{false};
            keystamp::Keystamp* self = nullptr;
            keystamp::Options bo = O(server); bo.heartbeat = true;
            bo.onRevoked = [&](const keystamp::LicenseError&) {
                if (revokes++) return;
                self->stop();
                self->activate(key2);
                beats = 0;
                back = true;
            };
            keystamp::Keystamp bg(bo);
            self = &bg;
            bg.client.transport = [&](const std::string& u, const std::string& b) {
                if (u.find("/heartbeat") != std::string::npos) beats++;
                return net(u, b);
            };
            bg.activate(key2);
            c.deactivate(key2, mid);  // the next heartbeat is refused: not_activated
            if (!waitFor([&] { return revokes == 1; })) return fail("not revoked");
            if (!waitFor([&] { return back && beats >= 1; })) return fail("no more checks after activating from onRevoked");
        }
        {
            // The user types a new key while a check of the old one is still waiting on the server:
            // the late reply must not bring the old license back.
            std::atomic<bool> held{false}, go{false}, answered{false};
            keystamp::Options bo = O(server); bo.heartbeat = true;
            keystamp::Keystamp bg(bo);
            bg.client.transport = [&](const std::string& u, const std::string& b) {
                bool old = u.find("/heartbeat") != std::string::npos && b.find(key2) != std::string::npos;
                if (old) { held = true; while (!go) std::this_thread::sleep_for(std::chrono::milliseconds(5)); }
                auto r = net(u, b);
                if (old) answered = true;
                return r;
            };
            bg.activate(key2);
            if (!waitFor([&] { return held.load(); })) { go = true; return fail("no heartbeat"); }
            bg.activate(key);
            go = true;
            if (!waitFor([&] { return answered.load(); })) return fail("no late reply");
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
            if (bg.license().key != key || bg.savedKey() != key) return fail("a late reply brought the old license back");
        }
        std::cout << "background checks ok" << std::endl;
        std::cout << "machine " << mid << std::endl;
    } catch (const keystamp::LicenseError& e) {
        return fail(e.reason() + ": " + e.what());
    }
    std::cout << "ALL OK" << std::endl;
    return 0;
}
