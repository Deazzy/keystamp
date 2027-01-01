#include "PluginLicense.h"

#include <thread>
#include <vector>

// Keystamp uses JUCE for its network calls and libsodium for signatures.
#define KEYSTAMP_NO_CURL 1
#define KEYSTAMP_USE_SODIUM 1
#if JUCE_WINDOWS
 #define NOMINMAX 1
 #define WIN32_LEAN_AND_MEAN 1
#endif
#include "keystamp.hpp"

namespace
{
// HTTPS through JUCE. cancelAll() ends the calls that are waiting and refuses new ones, so removing
// the plugin never makes the host wait for a slow server.
class Network
{
public:
    keystamp::HttpResponse post (const std::string& address, const std::string& body)
    {
        juce::WebInputStream stream (juce::URL (juce::String (address)).withPOSTData (juce::String::fromUTF8 (body.c_str())), true);
        stream.withExtraHeaders ("Content-Type: application/json").withConnectionTimeout (timeoutMs).withNumRedirectsToFollow (0);
        Running running (*this, stream);
        running.watchdog = std::thread ([&running] { running.stopIfSlow(); });
        keystamp::HttpResponse none, answer;

        if (cancelled || ! stream.connect (nullptr))
            return none;

        // A real answer is a few KB. Anything larger or slower counts as no answer.
        for (char part[512];;)
        {
            const auto n = stream.read (part, (int) sizeof (part));
            if (n > 0)
                answer.body.append (part, (size_t) n);
            if (cancelled || running.tooSlow || n < 0 || answer.body.size() > maxBytes)
                return none;
            if (n == 0 || stream.isExhausted())
                break;
        }

        answer.status = stream.getStatusCode();
        return answer;
    }

    void cancelAll()
    {
        const juce::ScopedLock sl (lock);
        cancelled = true;
        for (auto* s : streams)
            s->cancel();
    }

private:
    struct Running
    {
        Running (Network& n, juce::WebInputStream& s) : network (n), stream (s)
        {
            const juce::ScopedLock sl (network.lock);
            network.streams.push_back (&stream);
        }
        ~Running()
        {
            finished.signal();
            if (watchdog.joinable())
                watchdog.join();
            const juce::ScopedLock sl (network.lock);
            forget();
        }
        // connect() and read() can both wait for as long as a slow server likes, so the limit is kept here.
        void stopIfSlow()
        {
            if (finished.wait (2 * timeoutMs))
                return;
            const juce::ScopedLock sl (network.lock);
            if (network.cancelled)
                return;
            forget(); // so cancelAll() doesn't cancel it a second time
            tooSlow = true;
            stream.cancel();
        }
        void forget()
        {
            auto& all = network.streams;
            all.erase (std::remove (all.begin(), all.end(), &stream), all.end());
        }
        Network& network;
        juce::WebInputStream& stream;
        juce::WaitableEvent finished;
        std::atomic<bool> tooSlow { false };
        std::thread watchdog;
        JUCE_DECLARE_NON_COPYABLE (Running)
    };

    static constexpr int timeoutMs = 10'000;
    static constexpr size_t maxBytes = 1 << 20;
    juce::CriticalSection lock;
    std::vector<juce::WebInputStream*> streams;
    std::atomic<bool> cancelled { false };
};

juce::String text (const std::string& s) { return juce::String::fromUTF8 (s.c_str()); }
} // namespace

struct PluginLicense::Client
{
    explicit Client (PluginLicense& o) : owner (o), settings (getLicenseSettings()) {}

    ~Client()
    {
        network.cancelAll();
        jobs.removeAllJobs (true, -1);
        keystamp.reset();
    }

    // Everything runs here, one after another, never on the message or audio thread.
    void run (std::function<void (keystamp::Keystamp&)> job)
    {
        jobs.addJob ([this, job = std::move (job)]
        {
            try
            {
                if (keystamp == nullptr)
                    keystamp = open();
                job (*keystamp);
            }
            catch (const keystamp::LicenseError& e)
            {
                refused (e);
            }
            catch (const std::exception&)
            {
                jassertfalse; // the public key in LicenseSettings.cpp is missing or wrong
                owner.set (State::locked, "This copy isn't set up for licensing yet.");
            }
        });
    }

    std::unique_ptr<keystamp::Keystamp> open()
    {
        keystamp::Options o;
        o.server = settings.server.toStdString();
        o.product = settings.product.toStdString();
        o.publicKey = settings.publicKey.toStdString();
        o.appName = settings.appName.toStdString();
        o.offlineGraceDays = settings.offlineDays;
        o.cacheDir = settings.cacheDir.toStdString();
        o.machineId = settings.machineId.toStdString();
        o.onRevoked = [this] (const keystamp::LicenseError& e) // on the SDK's own thread
        {
            owner.set (State::licensed, text (e.userMessage()) + " You can finish this session. The plugin locks the next time you open it.");
        };
        o.onChange = [this] (const keystamp::License& l) { accepted (l); };
        auto k = std::make_unique<keystamp::Keystamp> (std::move (o));
        k->client.transport = [this] (const std::string& url, const std::string& body) { return network.post (url, body); };
        return k;
    }

    void firstCheck (keystamp::Keystamp& k)
    {
        // Releasing the computer leaves the file without a key. The old key must not take the seat again.
        if (k.savedKey().empty() && settings.oldSavedKey != nullptr && ! juce::File (text (k.cacheFile())).existsAsFile())
            if (const auto old = settings.oldSavedKey().trim(); old.isNotEmpty())
            {
                const auto id = settings.oldInstanceId != nullptr ? settings.oldInstanceId().trim() : juce::String();
                return accepted (k.activateReplacing (old.toStdString(), id.toStdString())); // without an id it is activate()
            }

        accepted (k.check()); // the saved key; works offline too
    }

    void accepted (const keystamp::License& l)
    {
        {
            const juce::ScopedLock sl (owner.lock);
            owner.features.clear();
            for (auto& f : l.features)
                owner.features.add (text (f));
        }
        owner.savedKey = true;
        owner.set (State::licensed, l.kind == "trial" ? "Free trial. Thanks for trying this plugin."
                                  : l.offline         ? "Licensed. Working offline."
                                                      : "Licensed. Thank you for your support.");
    }

    // A session that started with a license keeps it, also when a second key is mistyped.
    void refused (const keystamp::LicenseError& e)
    {
        owner.savedKey = keystamp != nullptr && ! keystamp->savedKey().empty();
        owner.set (owner.state == State::licensed ? State::licensed : State::locked,
                   e.reason() == "no_key" ? juce::String ("Enter your license key to use this plugin.") : text (e.userMessage()));
    }

    void release (keystamp::Keystamp& k)
    {
        juce::String result ("This computer is released. You can use your key on another one.");
        try { k.deactivate(); }
        catch (const keystamp::LicenseError& e) { result = "This computer could not be released yet. " + text (e.userMessage()); }
        owner.savedKey = ! k.savedKey().empty();
        owner.set (State::locked, result);
    }

    PluginLicense& owner;
    const LicenseSettings settings;
    Network network;
    std::unique_ptr<keystamp::Keystamp> keystamp;
    juce::ThreadPool jobs { 1 };
};

PluginLicense::PluginLicense() : message ("Checking your license...")
{
    client = std::make_unique<Client> (*this);
    checkAgain();
}

PluginLicense::~PluginLicense()
{
    client.reset();
}

void PluginLicense::checkAgain()
{
    client->run ([c = client.get()] (auto& k) { c->firstCheck (k); });
}

void PluginLicense::activate (const juce::String& key)
{
    client->run ([c = client.get(), typed = key.toStdString()] (auto& k) { c->accepted (k.activate (typed)); });
}

void PluginLicense::startTrial()
{
    client->run ([c = client.get()] (auto& k) { c->accepted (k.startTrial()); });
}

bool PluginLicense::offersTrial() const noexcept
{
    return client->settings.freeTrial;
}

void PluginLicense::releaseThisComputer()
{
    client->run ([c = client.get()] (auto& k) { c->release (k); });
}

bool PluginLicense::has (const juce::String& feature) const
{
    const juce::ScopedLock sl (lock);
    return state == State::licensed && features.contains (feature);
}

juce::String PluginLicense::getMessage() const
{
    const juce::ScopedLock sl (lock);
    return message;
}

void PluginLicense::set (State newState, const juce::String& newMessage)
{
    {
        const juce::ScopedLock sl (lock);
        message = newMessage;
    }
    state = newState;
    sendChangeMessage();
}
