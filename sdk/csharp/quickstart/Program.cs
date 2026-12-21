// Keystamp quickstart (.NET 6+). Run:  dotnet run --project quickstart
// First run asks for the license key (or reads KEYSTAMP_LICENSE_KEY). It is never taken from the
// command line, where other users of the computer could see it in the process list.
// `npm run snippet -- --lang csharp` prints this file with your server and public key filled in.
using System;
using System.Threading.Tasks;
using Keystamp;

static class Program
{
    static async Task<int> Main(string[] args)
    {
        var ks = new KeystampClient(new Options
        {
            Server = "https://licenses.example.com",
            Product = "myapp",
            PublicKey = "PASTE-YOUR-PUBLIC-KEY",
            AppName = "My App", // names the folder the license is remembered in
        });
        ks.Revoked += e => { Console.WriteLine(e.UserMessage); Environment.Exit(2); }; // banned, expired, offline too long

        License lic;
        try
        {
            var typed = Environment.GetEnvironmentVariable("KEYSTAMP_LICENSE_KEY");
            if (string.IsNullOrEmpty(typed) && string.IsNullOrEmpty(ks.SavedKey))
            {
                Console.Write("License key: ");
                typed = (Console.ReadLine() ?? "").Trim();
            }
            lic = !string.IsNullOrEmpty(typed) ? await ks.ActivateAsync(typed) // a key was entered: check it and remember it
                                               : await ks.CheckAsync();        // later starts: the saved key, works offline too
        }
        catch (LicenseException e)
        {
            Console.WriteLine(e.UserMessage); // e.g. "That license key wasn't recognised. Check it for typos."
            return 1;
        }

        Console.WriteLine($"Licensed: {lic.Plan} ({lic.Kind}){(lic.Offline ? ", offline mode" : "")}");
        if (lic.Has("export")) Console.WriteLine("Export is unlocked.");

        if (Environment.GetEnvironmentVariable("KEYSTAMP_QUICKSTART_ONCE") == null)
        {
            Console.WriteLine("Press Enter to quit."); // your app runs here
            Console.ReadLine();
        }
        await ks.CloseAsync(); // frees a floating seat
        return 0;
    }
}
