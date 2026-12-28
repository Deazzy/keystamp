#pragma once

#include <juce_audio_utils/juce_audio_utils.h>
#include "LicenseGate.h"
#include "PluginLicense.h"

// A small saturator, so there is something to hear.
inline float saturate (float sample, float drive)  { return std::tanh (sample * drive) / std::tanh (drive); }

class ExampleProcessor : public juce::AudioProcessor
{
public:
    ExampleProcessor();

    void prepareToPlay (double sampleRate, int) override    { gate.prepare (sampleRate, license->isLocked()); }
    void releaseResources() override                        {}
    bool isBusesLayoutSupported (const BusesLayout&) const override;
    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override                         { return true; }
    const juce::String getName() const override             { return JucePlugin_Name; }
    bool acceptsMidi() const override                       { return false; }
    bool producesMidi() const override                      { return false; }
    double getTailLengthSeconds() const override            { return 0.0; }
    int getNumPrograms() override                           { return 1; }
    int getCurrentProgram() override                        { return 0; }
    void setCurrentProgram (int) override                   {}
    const juce::String getProgramName (int) override        { return {}; }
    void changeProgramName (int, const juce::String&) override {}

    // Always save and load everything, licensed or not: a locked plugin must never cost anyone their work.
    void getStateInformation (juce::MemoryBlock&) override;
    void setStateInformation (const void*, int) override;

    juce::SharedResourcePointer<PluginLicense> license;     // one for all copies of the plugin
    juce::AudioProcessorValueTreeState parameters;

private:
    std::atomic<float>& drive;
    LicenseGate gate;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (ExampleProcessor)
};
