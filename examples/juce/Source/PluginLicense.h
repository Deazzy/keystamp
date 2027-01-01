// The license check of an audio plugin. Copy PluginLicense.h and .cpp into your own plugin.
//
//   juce::SharedResourcePointer<PluginLicense> license;    // in your AudioProcessor
//   if (license->isLocked()) { ... }                         // in processBlock: no lock, no waiting
//
// What makes a plugin different from an app, and what this class does about it:
//   - It must never close or freeze the host. All network calls run on a thread of their own and are
//     cancelled when the last copy of the plugin is removed.
//   - A session can hold fifty copies. They share one PluginLicense, so there is one check, not fifty.
//   - An export can start the moment a project opens. Until the first answer is in, the sound is full.
//   - A license that ends while the host is open must not spoil a recording. The plugin says so, and
//     locks the next time it is loaded.
#pragma once

#include <atomic>
#include <functional>
#include <memory>
#include <juce_events/juce_events.h>

struct LicenseSettings
{
    juce::String server, product, publicKey;
    juce::String appName;                       // names the folder the license is remembered in

    // Studio computers are often offline. A license that was checked once works this long without a connection.
    double offlineDays = 30;

    // Shows "Try it free". Your product needs a trial policy on the server: see docs/QUICKSTART.md.
    bool freeTrial = false;

    // Moving from another service? Return the key your older versions saved, or an empty string. It is
    // only asked for when Keystamp never had a key here, and it runs on a background thread.
    std::function<juce::String()> oldSavedKey;

    // From Lemon Squeezy? Also return the instance id they saved with it. This computer then takes over its
    // old seat, even when every seat is in use. Without it, it needs a free one.
    std::function<juce::String()> oldInstanceId;

    juce::String cacheDir, machineId;           // leave empty, except in tests
};

LicenseSettings getLicenseSettings();           // yours: see LicenseSettings.cpp

class PluginLicense : public juce::ChangeBroadcaster   // tells the editor when something changed
{
public:
    enum class State { checking, licensed, locked };

    PluginLicense();
    ~PluginLicense() override;

    // For the audio thread. Checking counts as licensed, but not forever.
    bool isLocked() const noexcept
    {
        const auto s = state.load (std::memory_order_relaxed);
        return s == State::locked || (s == State::checking && juce::Time::getMillisecondCounter() - checkingSince > maxCheckingMs);
    }

    // For the editor. All of these return at once; a change message follows when there is an answer.
    State getState() const noexcept             { return state; }
    juce::String getMessage() const;            // a sentence for the customer
    bool hasSavedKey() const noexcept           { return savedKey; }
    bool has (const juce::String& feature) const;   // such as "my-reverb", when one key covers some of your plugins
    void activate (const juce::String& key);
    void startTrial();
    bool offersTrial() const noexcept;
    void checkAgain();
    void releaseThisComputer();

private:
    struct Client;                              // the Keystamp SDK, kept out of this header
    std::unique_ptr<Client> client;
    std::atomic<State> state { State::checking };
    std::atomic<bool> savedKey { false };
    const juce::uint32 checkingSince = juce::Time::getMillisecondCounter();
    static constexpr juce::uint32 maxCheckingMs = 60'000;
    mutable juce::CriticalSection lock;         // guards the two below
    juce::String message;
    juce::StringArray features;

    void set (State, const juce::String& newMessage);

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (PluginLicense)
};
