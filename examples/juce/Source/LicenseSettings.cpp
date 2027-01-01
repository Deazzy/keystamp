#include "PluginLicense.h"

// The three values come from CMake. The public key is meant to be public: it can check a license, not make one.
LicenseSettings getLicenseSettings()
{
    LicenseSettings s;
    s.server = KEYSTAMP_SERVER;
    s.product = KEYSTAMP_PRODUCT;
    s.publicKey = KEYSTAMP_PUBLIC_KEY;
    s.appName = "Keystamp Example";
    // s.freeTrial = true;

    // Did an older version keep a key from another service, such as Lemon Squeezy? Read it here, and
    // customers move over without typing anything. For a key in a JUCE settings file:
    //
    //   s.oldSavedKey = []
    //   {
    //       juce::PropertiesFile::Options o;
    //       o.applicationName = "My Plugin";
    //       o.filenameSuffix = "settings";
    //       o.osxLibrarySubFolder = "Application Support";
    //       return juce::PropertiesFile (o).getValue ("licenseKey");
    //   };
    //
    // From Lemon Squeezy, also fill in s.oldInstanceId the same way, with the instance id you saved.
    return s;
}
