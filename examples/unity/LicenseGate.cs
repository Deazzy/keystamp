// Keystamp license gate for Unity (2021.2+, Windows/macOS/Linux standalone).
//
// 1. Copy sdk/csharp/Keystamp.cs and this file into Assets/Scripts/.
// 2. Add LicenseGate to a GameObject in your first scene and fill in the three fields
//    (`npm run snippet -- --lang unity` prints this file with them filled in).
// 3. Hook up `keyInput`, `statusText` and `lockedPanel` to your own UI, or replace the UI calls.
//    Put that UI under the same top-level GameObject: it stays alive when you load other scenes, so
//    a license that ends later can still show its message.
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

    static LicenseGate instance;
    KeystampClient ks;

    void Awake()
    {
        if (instance != null) { Destroy(gameObject); return; } // back in the first scene: keep the running one
        instance = this;
        DontDestroyOnLoad(gameObject);
    }

    async void Start()
    {
        ks = new KeystampClient(new Options
        {
            Server = server, Product = product, PublicKey = publicKey,
            AppName = Application.productName,
#if ENABLE_IL2CPP
            // IL2CPP can't read the computer's own id. Without this the id is a random one in the cache
            // folder, and copying that folder would share the license. If you already shipped an IL2CPP
            // build without this line, adding it makes each computer take a new seat.
            MachineId = SystemInfo.deviceUniqueIdentifier,
#endif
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

    // Frees a floating seat. Unity doesn't wait for async code here, so wait for it, but not for long.
    void OnApplicationQuit()
    {
        try { ks?.CloseAsync().Wait(2000); } catch (System.AggregateException) { }
    }
}
