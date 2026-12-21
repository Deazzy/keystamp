// Self-check used by test/sdks-test.js:
//   selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir>
#include "../keystamp.hpp"
#include <iostream>

static int fail(const std::string& m) { std::cout << "FAIL: " << m << std::endl; return 1; }

int main(int argc, char** argv) {
    if (argc != 8) { std::cout << "usage: selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir>\n"; return 2; }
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
        std::cout << "high-level ok" << std::endl;
        std::cout << "machine " << mid << std::endl;
    } catch (const keystamp::LicenseError& e) {
        return fail(e.reason() + ": " + e.what());
    }
    std::cout << "ALL OK" << std::endl;
    return 0;
}
