// Keystamp quickstart (C++17, libcurl, OpenSSL). Build:  cmake -B build && cmake --build build
// Run:  ./build/keystamp_quickstart
// First run asks for the license key (or reads KEYSTAMP_LICENSE_KEY). It is never taken from the
// command line, where other users of the computer could see it in the process list.
// `npm run snippet -- --lang cpp` prints this file with your server and public key filled in.
#include "keystamp.hpp"
#include <cstdlib>
#include <iostream>
#include <string>

int main() {
    keystamp::Options o;
    o.server = "https://licenses.example.com";
    o.product = "myapp";
    o.publicKey = "PASTE-YOUR-PUBLIC-KEY";
    o.appName = "My App";  // names the folder the license is remembered in
    keystamp::Keystamp ks(o);

    keystamp::License lic;
    try {
        const char* env = std::getenv("KEYSTAMP_LICENSE_KEY");
        std::string typed = env ? env : "";
        if (typed.empty() && ks.savedKey().empty()) {
            std::cout << "License key: " << std::flush;
            std::getline(std::cin, typed);
        }
        lic = !typed.empty() ? ks.activate(typed)  // a key was entered: check it and remember it
                             : ks.check();         // later starts: the saved key, works offline too
    } catch (const keystamp::LicenseError& e) {
        std::cout << e.userMessage() << "\n";  // e.g. "That license key wasn't recognised. Check it for typos."
        return 1;
    }

    std::cout << "Licensed: " << lic.plan << " (" << lic.kind << ")" << (lic.offline ? ", offline mode" : "") << "\n";
    if (lic.has("export")) std::cout << "Export is unlocked.\n";

    if (!std::getenv("KEYSTAMP_QUICKSTART_ONCE")) {
        std::cout << "Press Enter to quit.\n";  // your app runs here; in a game loop, check:
        std::cin.get();                        //   if (ks.revoked()) { show ks.revokedReason().userMessage(); quit; }
    }
    if (ks.revoked()) std::cout << ks.revokedReason().userMessage() << "\n";
    ks.close();  // frees a floating seat
    return 0;
}
