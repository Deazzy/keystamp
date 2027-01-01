using System;
using System.Collections.Generic;
using System.Text;
using System.Threading.Tasks;
using Keystamp;

static class Program
{
    static int Fail(string m) { Console.WriteLine("FAIL: " + m); return 1; }
    static byte[] Hex(string h) { var b = new byte[h.Length / 2]; for (int i = 0; i < b.Length; i++) b[i] = Convert.ToByte(h.Substring(i * 2, 2), 16); return b; }

    static async Task<string> Reason(Func<Task> f)
    {
        try { await f(); return "ok"; } catch (LicenseException e) { return e.Reason; }
    }

    // One scenario against the scripted server of test/audit-sdk-native-test.js.
    static async Task<int> Session(string name, string server, string pub, string cache)
    {
        string revoked = null;
        KeystampClient Open(bool heartbeat, double grace = 7)
        {
            var c = new KeystampClient(new Options { Server = server, Product = "p", PublicKey = pub, CacheDir = cache, MachineId = "M", Heartbeat = heartbeat, OfflineGraceDays = grace });
            c.Revoked += e => revoked = e.Reason;
            return c;
        }
        if (name == "renew" || name == "differs")
        {
            var ks = Open(true);
            await ks.ActivateAsync("K");
            await Task.Delay(6500);
            if (revoked != null || ks.License == null) return Fail("license ended: " + revoked);
            ks.Stop();
        }
        else if (name == "upgrade")
        {
            var ks = Open(true);
            await ks.ActivateAsync("K");
            bool Is(string plan, bool offline) { var l = ks.License; return l != null && l.Plan == plan && l.Offline == offline; }
            await Task.Delay(4500);
            if (!Is("max", false)) return Fail("the new plan was lost within 3 lost beats");
            await Task.Delay(1000);
            if (!Is("pro", true)) return Fail("the 4th lost beat should use the saved approval");
            await Task.Delay(2000);
            if (!Is("max", false)) return Fail("the new plan is not back online");
            ks.Stop();
        }
        else if (name == "grace0")
        {
            var ks = Open(true, 0);
            await ks.ActivateAsync("K");
            for (int i = 0; i < 200 && revoked == null; i++) await Task.Delay(100);
            if (revoked != "offline") return Fail("revoked: " + revoked);
        }
        else if (name == "signout")
        {
            var ks = Open(false);
            await ks.ActivateAsync("K");
            foreach (var want in new[] { "offline", "release_limit", "banned" })
            {
                var got = await Reason(() => ks.DeactivateAsync());
                if (got != want) return Fail("deactivate: got " + got + ", want " + want);
                if (ks.SavedKey != (want == "banned" ? null : "K")) return Fail("saved key after " + want);
                if (ks.License != null) return Fail("license still there after " + want);
            }
        }
        else if (name == "late")
        {
            var ks = Open(true);
            var login = Reason(() => ks.ActivateAsync("K"));
            await Task.Delay(500);
            ks.Stop();
            var got = await login;
            if (got != "not_activated") return Fail("late login: " + got);
            if (ks.SavedKey != null || ks.License != null) return Fail("license came back");
        }
        else if (name == "badsession")
        {
            var ks = Open(false);
            var net = ks.Client.Transport;
            var logins = new List<string>();
            ks.Client.Transport = (url, body) => { if (url.EndsWith("/license")) logins.Add(body); return net(url, body); };
            await ks.ActivateReplacingAsync("K", "OLD"); // the first try is answered bad_session
            for (int i = 0; i < 2; i++) if (!(await ks.CheckAsync()).Offline) return Fail("not from the cache"); // always bad_session now
            var got = await Reason(() => ks.CheckAsync());
            if (got != "banned") return Fail("then: " + got);
            got = await Reason(() => ks.CheckAsync()); // no connection
            if (got != "offline") return Fail("after the ban: " + got);
            await Reason(() => ks.ActivateReplacingAsync("K", ""));
            // `replaces` goes with both tries of its own call, and never with a later login or when it is empty.
            if (logins.Count != 9) return Fail("logins: " + logins.Count);
            for (int i = 0; i < logins.Count; i++)
            {
                var want = "^{\"key\":\"K\",\"hwid\":\"M\",\"sessionid\":\"s[0-9]+\",\"challenge\":\"c[0-9]+\"" + (i < 2 ? ",\"replaces\":\"OLD\"" : "") + "}$";
                if (!System.Text.RegularExpressions.Regex.IsMatch(logins[i], want)) return Fail("login " + (i + 1) + " sent " + logins[i]);
            }
        }
        else if (name == "shared")
        {
            // Another copy of the app switches to a new key, then signs out, while this one runs on K.
            var ks = Open(true);
            var other = Open(false);
            foreach (var want in new[] { "K2", null })
            {
                revoked = null;
                await ks.ActivateAsync("K");
                if (want == null) await other.DeactivateAsync(); else await other.ActivateAsync(want);
                for (int i = 0; i < 250 && ks.License?.Plan != "max"; i++) await Task.Delay(20);
                if (ks.License?.Plan != "max") return Fail("no new login");
                if (ks.SavedKey != want) return Fail("a background login saved " + ks.SavedKey + " over '" + want + "'");
                for (int i = 0; i < 100 && revoked == null; i++) await Task.Delay(50);
                if (revoked != "banned") return Fail("revoked: " + revoked);
                if (ks.SavedKey != want) return Fail("a refusal saved " + ks.SavedKey + " over '" + want + "'");
            }
        }
        else if (name == "kid")
        {
            var c = new LicenseClient(server, "p", pub);
            await c.HeartbeatAsync(" K\n", "M");
            var got = await Reason(() => c.HeartbeatAsync("K", "M")); // answered for another key
            if (got != "replay") return Fail("another key: " + got);
        }
        else if (name == "lock")
        {
            // Another copy of the app holds the lock and switches to a new key while this one saves K.
            var ks = Open(false);
            await ks.ActivateAsync("K");
            string file = ks.CacheFile, held = file + ".lock";
            System.IO.File.WriteAllText(file, "{\"key\":\"K\"}");
            System.IO.File.WriteAllText(held, "");
            var saving = Task.Run(() => ks.CheckAsync());
            await Task.Delay(300);
            bool waited = !saving.IsCompleted && System.IO.File.ReadAllText(file) == "{\"key\":\"K\"}";
            System.IO.File.WriteAllText(file, "{\"key\":\"K2\"}");
            System.IO.File.Delete(held);
            await saving;
            if (!waited) return Fail("saved while another copy held the lock");
            if (ks.SavedKey != "K2") return Fail("saved " + ks.SavedKey + " over K2");
            System.IO.File.WriteAllText(held, ""); // left by a crash
            await Task.Delay(7000);
            await ks.CheckAsync();
            if (System.IO.File.Exists(held)) return Fail("an old lock file stays");
        }
        else if (name == "atomic")
        {
            var ks = Open(false);
            var other = Open(false);
            await ks.ActivateAsync("K");
            var saving = Task.Run(async () => { for (int i = 0; i < 100; i++) await ks.ActivateAsync("K"); });
            bool ok = true;
            while (!saving.IsCompleted) ok = ok && other.SavedKey == "K";
            await saving;
            if (!ok) return Fail("saved key missing while saving");
        }
        else return Fail("unknown scenario");
        Console.WriteLine("ALL OK");
        return 0;
    }

    static async Task<int> Main(string[] a)
    {
        if (a.Length == 5 && a[0] == "session")
        {
            try { return await Session(a[1], a[2], a[3], a[4]); } catch (LicenseException e) { return Fail(e.Reason + ": " + e.Message); }
        }
        // RFC 8032 test vectors 1 and 2
        var pub1 = Hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        var sig1 = Hex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");
        var pub2 = Hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
        var sig2 = Hex("92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00");
        if (!Ed25519.Verify(pub1, new byte[0], sig1)) return Fail("RFC 8032 vector 1");
        if (!Ed25519.Verify(pub2, new byte[] { 0x72 }, sig2)) return Fail("RFC 8032 vector 2");
        if (Ed25519.Verify(pub2, new byte[] { 0x73 }, sig2)) return Fail("tampered message accepted");
        sig2[5] ^= 1;
        if (Ed25519.Verify(pub2, new byte[] { 0x72 }, sig2)) return Fail("tampered signature accepted");
        Console.WriteLine("ed25519 ok");
        if (a.Length != 8) { Console.WriteLine("usage: selftest <server> <product> <pubkey> <key> <machine> <key2> <cache-dir> <flaky-server>"); return a.Length == 0 ? 0 : 2; }
        string server = a[0], product = a[1], pub = a[2], key = a[3], machine = a[4], key2 = a[5], cache = a[6];

        var c = new LicenseClient(server, product, pub);
        var lic = await c.ActivateAsync(key, machine);
        if (!lic.Has("export")) return Fail("feature missing");
        await c.HeartbeatAsync(key, machine);
        Console.WriteLine("activate + heartbeat ok");
        try { await c.ActivateAsync("NOPE-NOPE", machine); return Fail("bad key accepted"); }
        catch (LicenseException e) { if (e.Reason != "invalid_key" || !e.UserMessage.Contains("typos")) return Fail("wrong error " + e.Reason); }
        var tk = await c.StartTrialAsync(machine + "-trial");
        await c.ActivateAsync(tk, machine + "-trial");
        await c.DeactivateAsync(key, machine);
        var bad = new LicenseClient(server, product, "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=");
        try { await bad.ActivateAsync(key, machine); return Fail("wrong public key accepted"); }
        catch (LicenseException e) { if (e.Reason != "bad_signature") return Fail("wrong error " + e.Reason); }
        Console.WriteLine("low-level ok");

        var mid = Machine.Id(product, cache);
        if (mid.Length != 32 || mid != Machine.Id(product, cache)) return Fail("machine id");
        Options O(string srv, double grace = 7) => new Options { Server = srv, Product = product, PublicKey = pub, CacheDir = cache, Heartbeat = false, OfflineGraceDays = grace };
        var ks = new KeystampClient(O(server));
        var l = await ks.ActivateAsync(key2);
        if (!l.Has("export") || l.Offline || ks.SavedKey != key2) return Fail("activate did not save");
        l = await new KeystampClient(O(server)).CheckAsync();
        if (l.Offline) return Fail("check online");
        l = await new KeystampClient(O("http://127.0.0.1:1")).CheckAsync();
        if (!l.Offline || !l.Has("export") || l.OfflineUntil <= DateTimeOffset.UtcNow) return Fail("offline grace");
        try { await new KeystampClient(O("http://127.0.0.1:1", 0)).CheckAsync(); return Fail("grace 0 accepted offline"); }
        catch (LicenseException e) { if (e.Reason != "offline") return Fail("wrong error " + e.Reason); }
        try { await ks.ActivateAsync("NOPE-NOPE"); return Fail("bad key accepted"); }
        catch (LicenseException e) { if (e.Reason != "invalid_key" || ks.SavedKey != key2) return Fail("saved key lost"); }
        // Saving while another program has the file open for a moment (Windows refuses to replace it then).
        using (System.IO.File.Open(ks.CacheFile, System.IO.FileMode.Open, System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite))
            await ks.ActivateAsync(key2);
        if (ks.SavedKey != key2) return Fail("saved key lost while the file was open elsewhere");
        if (System.IO.Directory.GetFiles(cache, "*.tmp*").Length != 0) return Fail("temporary file left behind");
        Console.WriteLine("high-level ok");

        // Replies that can't be read count as "couldn't reach the server", so the offline grace applies.
        foreach (var mode in new[] { "cut", "types", "deep", "utf8", "endless" })
            if (!(await new KeystampClient(O(a[7] + "/" + mode)).CheckAsync()).Offline) return Fail("unreadable reply (" + mode + ")");

        // Signing out while a background check waits on the server: the late reply must not bring the
        // license back (the test server asks for a check every second).
        var bo = O(server); bo.Heartbeat = true;
        var bg = new KeystampClient(bo);
        var net = bg.Client.Transport;
        var held = new TaskCompletionSource<bool>();
        var go = new TaskCompletionSource<bool>();
        bg.Client.Transport = async (url, body) =>
        {
            if (url.EndsWith("/heartbeat")) { held.TrySetResult(true); await go.Task; }
            return await net(url, body);
        };
        await bg.ActivateAsync(key2);
        await held.Task;
        await bg.DeactivateAsync();
        go.SetResult(true);
        await Task.Delay(500);
        if (bg.License != null || bg.SavedKey != null) return Fail("a late reply brought the license back");
        Console.WriteLine("background checks ok");
        Console.WriteLine("machine " + mid);
        Console.WriteLine("ALL OK");
        return 0;
    }
}
