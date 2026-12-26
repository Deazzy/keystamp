// Silence while the plugin is locked, with a short fade so that it never clicks.
#pragma once

#include <juce_audio_basics/juce_audio_basics.h>

class LicenseGate
{
public:
    void prepare (double sampleRate, bool isLocked)
    {
        gain.reset (sampleRate, 0.05);
        gain.setCurrentAndTargetValue (isLocked ? 0.0f : 1.0f);
    }

    void process (juce::AudioBuffer<float>& buffer, bool isLocked)
    {
        gain.setTargetValue (isLocked ? 0.0f : 1.0f);
        gain.applyGain (buffer, buffer.getNumSamples());
    }

private:
    juce::SmoothedValue<float> gain { 1.0f };
};
