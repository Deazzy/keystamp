// Runs the real plugin code without a host, one situation at a time. test/run.js starts it with a
// Keystamp server and changes things on that server between the lines this program prints.
#include "../Source/PluginEditor.h"
#include <iostream>

using State = PluginLicense::State;

static juce::String env (const char* name) { return juce::SystemStats::getEnvironmentVariable (name, {}); }

LicenseSettings getLicenseSettings()
{
    LicenseSettings s;
    s.server = env ("KS_SERVER"); s.product = env ("KS_PRODUCT"); s.publicKey = env ("KS_PUBKEY");
    s.cacheDir = env ("KS_CACHE"); s.machineId = "JUCE-TEST";
    s.freeTrial = env ("KS_TRIAL").isNotEmpty();
    if (env ("KS_OLD_KEY").isNotEmpty())
        s.oldSavedKey = [] { return env ("KS_OLD_KEY"); };
    if (env ("KS_OLD_ID").isNotEmpty())
        s.oldInstanceId = [] { return env ("KS_OLD_ID"); };
    return s;
}

static bool waitFor (const std::function<bool()>& ready, int ms = 40'000)
{
    for (const auto end = juce::Time::getMillisecondCounter() + (juce::uint32) ms; juce::Time::getMillisecondCounter() < end;)
    {
        if (ready())
            return true;
        juce::MessageManager::getInstance()->runDispatchLoopUntil (10);
    }
    return ready();
}

static void check (const char* what, bool ok)
{
    std::cout << (ok ? "ok " : "FAIL ") << what << std::endl;
    if (! ok)
        std::exit (1);
}

// Plays a steady tone through the plugin and returns how many seconds came out silent, as an export would.
static double silentSeconds (ExampleProcessor& p, double seconds)
{
    constexpr double rate = 48'000;
    constexpr int block = 480;
    p.setPlayConfigDetails (2, 2, rate, block);
    p.prepareToPlay (rate, block);
    juce::MidiBuffer midi;
    int silent = 0;
    for (int n = 0; n < (int) (seconds * rate / block); ++n)
    {
        juce::AudioBuffer<float> buffer (2, block);
        for (int c = 0; c < 2; ++c)
            juce::FloatVectorOperations::fill (buffer.getWritePointer (c), 0.5f, block);
        p.processBlock (buffer, midi);
        silent += buffer.getMagnitude (0, block) < 0.0001f ? 1 : 0;
    }
    return silent * block / rate;
}

// How many knobs a customer can reach.
static int controls (ExampleProcessor& p)
{
    const std::unique_ptr<juce::AudioProcessorEditor> editor (p.createEditor());
    int n = 0;
    for (auto* c : editor->getChildren())
        n += c->isVisible() && dynamic_cast<juce::Slider*> (c) != nullptr ? 1 : 0;
    return n;
}

static void picture (ExampleProcessor& p, const char* name)
{
    if (env ("KS_PICTURES").isEmpty())
        return;
    const std::unique_ptr<juce::AudioProcessorEditor> editor (p.createEditor());
    const auto image = editor->createComponentSnapshot (editor->getLocalBounds(), true, 2.0f);
    const auto file = juce::File (env ("KS_PICTURES")).getChildFile (juce::String (name) + ".png");
    file.deleteFile(); // the stream would add to an old picture
    juce::FileOutputStream out (file);
    juce::PNGImageFormat().writeImageToStream (image, out);
}

int main (int argc, char** argv)
{
    const juce::ScopedJuceInitialiser_GUI gui;
    const juce::String scene (argc > 1 ? argv[1] : "");
    auto p = std::make_unique<ExampleProcessor>();
    PluginLicense* license = &p->license.get();
    auto settled = [&] { return license->getState() != State::checking; };
    auto says = [&] (const char* words) { return license->getMessage().contains (words); };

    if (scene == "nokey")
    {
        check ("without a key it is locked", waitFor (settled) && license->isLocked() && says ("Enter your license key"));
        const auto silent = silentSeconds (*p, 60);
        check ("a locked plugin is silent", silent > 59.9);
        juce::MemoryBlock saved;
        p->parameters.getParameter ("drive")->setValueNotifyingHost (1.0f);
        p->getStateInformation (saved);
        ExampleProcessor other;
        other.setStateInformation (saved.getData(), (int) saved.getSize());
        check ("a locked plugin still saves the settings", other.parameters.getParameter ("drive")->getValue() > 0.99f);
        juce::MemoryBlock foreign;
        juce::AudioProcessor::copyXmlToBinary (juce::XmlElement ("something-else"), foreign);
        other.setStateInformation (foreign.getData(), (int) foreign.getSize());
        check ("settings of another plugin change nothing", other.parameters.state.hasType ("state") && other.parameters.getParameter ("drive")->getValue() > 0.99f);
        check ("a locked plugin shows only the license screen", controls (*p) == 0);
        picture (*p, "no-key");
    }
    else if (scene == "activate")
    {
        std::vector<std::unique_ptr<ExampleProcessor>> copies;
        for (int i = 0; i < 20; ++i)
            copies.push_back (std::make_unique<ExampleProcessor>());
        waitFor (settled);
        license->activate ("no-such-key-0000");
        check ("a wrong key is explained", waitFor ([&] { return says ("typos"); }) && license->isLocked());
        picture (*p, "wrong-key");
        license->activate (env ("KS_KEY"));
        check ("the right key unlocks every copy at once", waitFor ([&] { return ! license->isLocked(); }) && ! copies.back()->license->isLocked());
        check ("a licensed plugin shows its controls", controls (*p) > 0);
        check ("no silence at all", silentSeconds (*copies.back(), 60) < 0.001);
        check ("features arrive", license->has ("export") && ! license->has ("nope"));
        license->activate ("no-such-key-0000");
        check ("a mistyped second key does not end the license", waitFor ([&] { return says ("typos"); }) && ! license->isLocked());
    }
    else if (scene == "saved")
    {
        check ("the saved key works at the next start", waitFor (settled) && ! license->isLocked() && says ("Thank you"));
        picture (*p, "licensed");
    }
    else if (scene == "offline")
    {
        check ("no server: the saved license still works", waitFor (settled) && ! license->isLocked() && says ("offline"));
    }
    else if (scene == "never-approved")
    {
        license->activate (env ("KS_KEY"));
        check ("no server and nothing saved: locked, with a reason", waitFor ([&] { return says ("internet connection"); }) && license->isLocked());
    }
    else if (scene == "session")
    {
        check ("licensed at the start", waitFor (settled) && ! license->isLocked());
        std::cout << "BAN" << std::endl;
        check ("a ban is noticed while it runs", waitFor ([&] { return says ("disabled"); }));
        check ("the running session keeps its sound", ! license->isLocked() && silentSeconds (*p, 60) < 0.001);
        picture (*p, "ended");
        p.reset();
        p = std::make_unique<ExampleProcessor>();
        license = &p->license.get();
        check ("the next start is locked", waitFor (settled) && license->isLocked() && says ("disabled"));
    }
    else if (scene == "hang" || scene == "drip")
    {
        if (scene == "drip")
            check ("an endless slow answer counts as no answer", waitFor (settled, 50'000) && license->isLocked());
        else
            check ("an export during the first check is complete", ! license->isLocked() && silentSeconds (*p, 60) < 0.001);
        license->activate (env ("KS_KEY"));
        waitFor ([] { return false; }, 700); // now it is waiting for the server
        const auto start = juce::Time::getMillisecondCounterHiRes();
        p.reset();
        const auto ms = juce::Time::getMillisecondCounterHiRes() - start;
        std::cout << "removed in " << ms << " ms" << std::endl;
       #if JUCE_LINUX
        const auto limit = 1500; // JUCE's libcurl code can sleep for a second before it sees the cancel
       #else
        const auto limit = 500;
       #endif
        check ("removing the plugin does not wait for the server", ms < limit);
    }
    else if (scene == "oldkey")
    {
        check ("the key of an older version is used without typing", waitFor (settled) && ! license->isLocked());
    }
    else if (scene == "trial")
    {
        check ("a free trial has to be started", waitFor (settled) && license->isLocked() && license->offersTrial());
        picture (*p, "trial");
        license->startTrial();
        check ("the free trial unlocks the plugin", waitFor ([&] { return ! license->isLocked(); }) && says ("Free trial"));
        std::cout << "EXPIRE" << std::endl;
        check ("the end of a trial is noticed", waitFor ([&] { return says ("finish this session"); }) && ! license->isLocked());
        p.reset();
        p = std::make_unique<ExampleProcessor>();
        license = &p->license.get();
        check ("after the trial it is locked", waitFor (settled) && license->isLocked() && controls (*p) == 0);
        license->startTrial();
        waitFor ([] { return false; }, 2000);
        check ("there is no second trial", license->isLocked());
    }
    else if (scene == "release")
    {
        waitFor (settled);
        license->releaseThisComputer();
        check ("releasing this computer", waitFor ([&] { return says ("another one"); }) && license->isLocked() && ! license->hasSavedKey());
    }
    else if (scene == "released")
    {
        check ("a released computer does not take the seat again", waitFor (settled) && license->isLocked() && says ("Enter your license key"));
    }
    else if (scene == "nosetup")
    {
        check ("a missing public key is a locked plugin, not a crash", waitFor (settled) && license->isLocked());
    }
    else
        check ("unknown scene", false);

    p.reset();
    std::cout << "DONE" << std::endl;
    return 0;
}
