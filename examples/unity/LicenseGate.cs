// Keystamp license gate for Unity (2021.2+, Windows/macOS/Linux standalone).
//
// 1. Copy sdk/csharp/Keystamp.cs and this file into Assets/Scripts/.
// 2. Add LicenseGate to a GameObject in your first scene and fill in the three fields
//    (`npm run snippet -- --lang unity` prints this file with them filled in).
// 3. Hook up `keyInput`, `statusText` and `lockedPanel` to your own UI, or replace the UI calls.
//
// Events from the SDK arrive on Unity's main thread, so it's safe to touch the UI in them.
using System.Threading.Tasks;
using Keystamp;
using UnityEngine;
using UnityEngine.UI;

public class LicenseGate : MonoBehaviour
{
    [Header("From `npm run admin -- product pubkey`")]
    public string server = "https://licenses.example.com";
    public string product = "myapp";
    public string publicKey = "PASTE-YOUR-PUBLIC-KEY";

    [Header("Your UI")]
    public GameObject lockedPanel; // shown until the game is licensed
    public InputField keyInput;
    public Text statusText;

    public static License Current { get; private set; } // read this from the rest of your game

    KeystampClient ks;

    async void Start()
    {
        ks = new KeystampClient(new Options
        {
            Server = server, Product = product, PublicKey = publicKey,
            AppName = Application.productName,
        });
        ks.Revoked += e => Lock(e.UserMessage);         // banned, expired, offline too long
        ks.Changed += lic => Current = lic;              // upgrade/downgrade while playing

        if (ks.SavedKey == null) { Lock("Enter your license key."); return; }
        await Try(() => ks.CheckAsync());                // works offline for 7 days by default
    }

    // Wire your "Activate" button to this.
    public async void OnActivateClicked() => await Try(() => ks.ActivateAsync(keyInput.text));

    // Wire a "Start free trial" button to this.
    public async void OnTrialClicked() => await Try(() => ks.StartTrialAsync());

    async Task Try(System.Func<Task<License>> step)
    {
        statusText.text = "Checking license...";
        try
        {
            Current = await step();
            lockedPanel.SetActive(false);
            statusText.text = Current.Offline ? "Offline mode" : "";
        }
        catch (LicenseException e) { Lock(e.UserMessage); }
    }

    void Lock(string message)
    {
        Current = null;
        lockedPanel.SetActive(true);
        statusText.text = message;
    }

    async void OnApplicationQuit() { if (ks != null) await ks.CloseAsync(); } // frees a floating seat
}
