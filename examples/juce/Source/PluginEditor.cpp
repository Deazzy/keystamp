#include "PluginEditor.h"

LicenseScreen::LicenseScreen (PluginLicense& l) : license (l)
{
    title.setFont (juce::FontOptions (22.0f, juce::Font::bold));
    title.setJustificationType (juce::Justification::centred);
    message.setJustificationType (juce::Justification::centred);
    key.setTextToShowWhenEmpty ("License key", juce::Colours::grey);
    key.setJustification (juce::Justification::centredLeft);
    key.setIndents (10, 0);
    key.setInputRestrictions (200);
    activate.setColour (juce::TextButton::buttonColourId, juce::Colour (0xffededef));
    activate.setColour (juce::TextButton::textColourOffId, juce::Colour (0xff0b0b0c));

    activate.onClick = [this] { license.activate (key.getText()); waitForAnswer(); };
    key.onReturnKey = activate.onClick;
    trial.onClick = [this] { license.startTrial(); waitForAnswer(); };
    again.onClick = [this] { license.checkAgain(); waitForAnswer(); };

    for (auto* c : std::initializer_list<juce::Component*> { &title, &message, &key, &activate })
        addAndMakeVisible (c);
    addChildComponent (trial);
    addChildComponent (again);
    license.addChangeListener (this);
    refresh();
}

LicenseScreen::~LicenseScreen()
{
    license.removeChangeListener (this);
}

void LicenseScreen::refresh()
{
    message.setText (license.getMessage(), juce::dontSendNotification);
    again.setVisible (license.hasSavedKey());
    trial.setVisible (license.offersTrial() && ! license.hasSavedKey());
    setEnabled (true);
    resized();
}

void LicenseScreen::waitForAnswer()
{
    message.setText ("One moment...", juce::dontSendNotification);
    setEnabled (false); // until the next change message
}

void LicenseScreen::resized()
{
    auto area = getLocalBounds().withSizeKeepingCentre (juce::jmin (400, getWidth() - 48), 208);
    title.setBounds (area.removeFromTop (32));
    message.setBounds (area.removeFromTop (52));
    area.removeFromTop (8);
    auto row = area.removeFromTop (36);
    activate.setBounds (row.removeFromRight (100));
    key.setBounds (row.withTrimmedRight (8));
    area.removeFromTop (12);
    row = area.removeFromTop (32).withSizeKeepingCentre (120, 32);
    trial.setBounds (row);
    again.setBounds (row);
}

namespace colours
{
    const juce::Colour background { 0xff0b0b0c }, panel { 0xff131315 }, line { 0xff29292d },
                       text { 0xffededef }, quiet { 0xff9a9aa2 }, accent { 0xffe5533d };
}

ExampleLook::ExampleLook()
    : LookAndFeel_V4 (ColourScheme { colours::background, colours::panel, colours::panel, colours::line, colours::text,
                                     colours::line, colours::text, colours::accent, colours::text })
{
    setColour (juce::Slider::textBoxOutlineColourId, juce::Colours::transparentBlack);
    setColour (juce::TextEditor::backgroundColourId, juce::Colours::transparentBlack);   // drawn below, with round corners
}

void ExampleLook::drawRotarySlider (juce::Graphics& g, int x, int y, int width, int height, float position,
                                    float startAngle, float endAngle, juce::Slider&)
{
    const auto area = juce::Rectangle<int> (x, y, width, height).toFloat();
    const auto centre = area.getCentre();
    const auto radius = juce::jmin (area.getWidth(), area.getHeight()) * 0.5f - 3.0f;
    const auto angle = startAngle + position * (endAngle - startAngle);

    const auto arc = [&] (float to, juce::Colour colour)
    {
        juce::Path p;
        p.addCentredArc (centre.x, centre.y, radius, radius, 0.0f, startAngle, to, true);
        g.setColour (colour);
        g.strokePath (p, { 4.0f, juce::PathStrokeType::curved, juce::PathStrokeType::rounded });
    };
    arc (endAngle, colours::line);
    arc (angle, colours::accent);

    const auto knob = juce::Rectangle<float> (radius * 1.56f, radius * 1.56f).withCentre (centre);
    g.setColour (juce::Colour (0xff1d1d20));
    g.fillEllipse (knob);
    g.setColour (juce::Colour (0xff3a3a40));
    g.drawEllipse (knob, 1.0f);
    g.setColour (colours::text);
    g.drawLine ({ centre.getPointOnCircumference (radius * 0.42f, angle), centre.getPointOnCircumference (radius * 0.66f, angle) }, 3.0f);
}

void ExampleLook::fillTextEditorBackground (juce::Graphics& g, int width, int height, juce::TextEditor&)
{
    g.setColour (colours::background);
    g.fillRoundedRectangle (0.0f, 0.0f, (float) width, (float) height, 6.0f);
}

void ExampleLook::drawTextEditorOutline (juce::Graphics& g, int width, int height, juce::TextEditor& editor)
{
    g.setColour (editor.hasKeyboardFocus (true) ? colours::quiet : colours::line);
    g.drawRoundedRectangle (0.5f, 0.5f, (float) width - 1.0f, (float) height - 1.0f, 6.0f, 1.0f);
}

void CurveView::paint (juce::Graphics& g)
{
    const auto area = getLocalBounds().toFloat().reduced (0.5f);
    g.setColour (colours::panel);
    g.fillRoundedRectangle (area, 8.0f);
    g.setColour (colours::line);
    g.drawRoundedRectangle (area, 8.0f, 1.0f);

    const auto plot = area.reduced (16.0f);
    g.drawHorizontalLine (juce::roundToInt (plot.getCentreY()), plot.getX(), plot.getRight());
    g.drawVerticalLine (juce::roundToInt (plot.getCentreX()), plot.getY(), plot.getBottom());

    juce::Path p;
    for (int i = 0; i <= 200; ++i)
    {
        const auto in = (float) i / 100.0f - 1.0f;
        const juce::Point<float> point (plot.getCentreX() + in * plot.getWidth() * 0.5f,
                                        plot.getCentreY() - saturate (in, drive) * plot.getHeight() * 0.5f);
        i == 0 ? p.startNewSubPath (point) : p.lineTo (point);
    }
    g.setColour (colours::accent);
    g.strokePath (p, { 2.5f, juce::PathStrokeType::curved, juce::PathStrokeType::rounded });
}

ExampleEditor::ExampleEditor (ExampleProcessor& p)
    : AudioProcessorEditor (p), license (p.license.get()), driveAttachment (p.parameters, "drive", drive), licenseScreen (license)
{
    setLookAndFeel (&look);
    driveName.setJustificationType (juce::Justification::centred);
    driveName.setColour (juce::Label::textColourId, colours::quiet);
    drive.textFromValueFunction = [] (double value) { return juce::String (value, 1); };
    drive.updateText();
    drive.onValueChange = [this] { curve.setDrive ((float) drive.getValue()); };
    drive.onValueChange();
    message.setColour (juce::Label::textColourId, colours::quiet);
    message.setBorderSize ({});
    release.onClick = [this] { release.setEnabled (false); license.releaseThisComputer(); };

    for (auto* c : std::initializer_list<juce::Component*> { &curve, &drive, &driveName, &message, &release, &licenseScreen })
        addChildComponent (c);
    license.addChangeListener (this);
    setSize (560, 340);
    refresh();
}

ExampleEditor::~ExampleEditor()
{
    license.removeChangeListener (this);
    setLookAndFeel (nullptr);
}

// Locked: only the license screen, so nothing of the plugin can be used, also not with the keyboard.
void ExampleEditor::refresh()
{
    const bool locked = license.isLocked();
    licenseScreen.setVisible (locked);
    for (auto* c : std::initializer_list<juce::Component*> { &curve, &drive, &driveName, &message })
        c->setVisible (! locked);
    release.setVisible (! locked && license.hasSavedKey());
    release.setEnabled (true);
    message.setText (license.getMessage(), juce::dontSendNotification);
    repaint();
}

void ExampleEditor::paint (juce::Graphics& g)
{
    g.fillAll (colours::background);
    if (licenseScreen.isVisible())
        return;

    g.setColour (colours::text);
    g.setFont (juce::FontOptions (17.0f, juce::Font::bold));
    g.drawText (JucePlugin_Name, getLocalBounds().removeFromTop (56).reduced (24, 0), juce::Justification::centredLeft);

    const auto footer = getLocalBounds().removeFromBottom (68);
    g.setColour (colours::panel);
    g.fillRect (footer);
    g.setColour (colours::line);
    g.fillRect (footer.withHeight (1));
}

void ExampleEditor::resized()
{
    licenseScreen.setBounds (getLocalBounds());
    auto area = getLocalBounds();
    auto footer = area.removeFromBottom (68).reduced (24, 6);
    release.setBounds (footer.removeFromRight (170).withSizeKeepingCentre (170, 32));
    message.setBounds (footer.withTrimmedRight (16));
    area.removeFromTop (56);
    area = area.reduced (24, 0).withTrimmedBottom (20);
    curve.setBounds (area.removeFromLeft (320));
    area.removeFromLeft (24);
    driveName.setBounds (area.removeFromTop (20));
    drive.setTextBoxStyle (juce::Slider::TextBoxBelow, false, 64, 22);
    drive.setBounds (area);
}
