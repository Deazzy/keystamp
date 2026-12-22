// Self-check used by test/sdks-test.js:
//   selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>
#include "../keystamp.hpp"
#include <iostream>

static int fail(const std::string& m) { std::cout << "FAIL: " << m << std::endl; return 1; }

int main(int argc, char** argv) {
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
            keystamp::Keystamp* self = nullptr;
            keystamp::Options bo = O(server); bo.heartbeat = true;
            bo.onRevoked = [&](const keystamp::LicenseError&) {
                if (revokes++) return;
                self->stop();
                self->activate(key2);
                beats = 0;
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
            if (!waitFor([&] { return beats >= 1; })) return fail("no more checks after activating from onRevoked");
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
