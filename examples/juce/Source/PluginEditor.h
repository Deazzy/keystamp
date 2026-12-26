#pragma once

#include "PluginProcessor.h"

// What a customer without a license sees instead of the plugin: a place for the key, and a free trial
// if you offer one.
class LicenseScreen : public juce::Component, private juce::ChangeListener
{
public:
    explicit LicenseScreen (PluginLicense&);
    ~LicenseScreen() override;
    void resized() override;

private:
    void changeListenerCallback (juce::ChangeBroadcaster*) override  { refresh(); }
    void refresh();
    void waitForAnswer();

    PluginLicense& license;
    juce::Label title { {}, "Activate " JucePlugin_Name }, message;
    juce::TextEditor key;
    juce::TextButton activate { "Activate" }, trial { "Try it free" }, again { "Check again" };
};

// The colours and the knob. Your plugin has its own; LicenseScreen uses whatever look it is placed in.
class ExampleLook : public juce::LookAndFeel_V4
{
public:
    ExampleLook();
    void drawRotarySlider (juce::Graphics&, int x, int y, int width, int height, float position,
                           float startAngle, float endAngle, juce::Slider&) override;
    void fillTextEditorBackground (juce::Graphics&, int width, int height, juce::TextEditor&) override;
    void drawTextEditorOutline (juce::Graphics&, int width, int height, juce::TextEditor&) override;
};

// What the drive does to the sound: level in from left to right, level out from bottom to top.
class CurveView : public juce::Component
{
public:
    void setDrive (float newDrive)                          { drive = newDrive; repaint(); }
    void paint (juce::Graphics&) override;

private:
    float drive = 1.0f;
};

class ExampleEditor : public juce::AudioProcessorEditor, private juce::ChangeListener
{
public:
    explicit ExampleEditor (ExampleProcessor&);
    ~ExampleEditor() override;
    void paint (juce::Graphics&) override;
    void resized() override;

private:
    void changeListenerCallback (juce::ChangeBroadcaster*) override  { refresh(); }
    void refresh();

    ExampleLook look;
    PluginLicense& license;
    CurveView curve;
    juce::Slider drive { juce::Slider::RotaryHorizontalVerticalDrag, juce::Slider::TextBoxBelow };
    juce::Label driveName { {}, "Drive" };
    juce::AudioProcessorValueTreeState::SliderAttachment driveAttachment;
    juce::Label message;
    juce::TextButton release { "Release this computer" };
    LicenseScreen licenseScreen;
};
