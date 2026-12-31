#include "PluginProcessor.h"
#include "PluginEditor.h"

ExampleProcessor::ExampleProcessor()
    : AudioProcessor (BusesProperties().withInput ("Input", juce::AudioChannelSet::stereo()).withOutput ("Output", juce::AudioChannelSet::stereo())),
      parameters (*this, nullptr, "state", { std::make_unique<juce::AudioParameterFloat> (juce::ParameterID { "drive", 1 }, "Drive", 1.0f, 10.0f, 2.0f) }),
      drive (*parameters.getRawParameterValue ("drive"))
{
}

bool ExampleProcessor::isBusesLayoutSupported (const BusesLayout& layout) const
{
    const auto out = layout.getMainOutputChannelSet();
    return out == layout.getMainInputChannelSet() && (out == juce::AudioChannelSet::mono() || out == juce::AudioChannelSet::stereo());
}

void ExampleProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&)
{
    const juce::ScopedNoDenormals noDenormals;
    const auto amount = drive.load();
    for (int c = 0; c < buffer.getNumChannels(); ++c)
        for (int i = 0; i < buffer.getNumSamples(); ++i)
        {
            auto& sample = buffer.getWritePointer (c)[i];
            sample = saturate (sample, amount);
        }

    gate.process (buffer, license->isLocked());
}

void ExampleProcessor::getStateInformation (juce::MemoryBlock& data)
{
    if (const auto xml = parameters.copyState().createXml())
        copyXmlToBinary (*xml, data);
}

void ExampleProcessor::setStateInformation (const void* data, int size)
{
    if (const auto xml = getXmlFromBinary (data, size); xml != nullptr && xml->hasTagName (parameters.state.getType()))
        parameters.replaceState (juce::ValueTree::fromXml (*xml));
}

juce::AudioProcessorEditor* ExampleProcessor::createEditor()  { return new ExampleEditor (*this); }
juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()      { return new ExampleProcessor(); }
