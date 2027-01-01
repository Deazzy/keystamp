// Keystamp C# client SDK. One file, no packages: drop it into a .NET 6+ app or a Unity project
// (Unity 2021.2+, .NET Standard 2.1 or .NET Framework API level).
//
//   var ks = new Keystamp.KeystampClient(new Keystamp.Options {
//       Server = "https://licenses.example.com", Product = "myapp", PublicKey = "BASE64...", AppName = "My App" });
//   ks.Revoked += err => ShowMessageAndQuit(err.UserMessage);   // runs on the thread that created ks
//   License lic;
//   try { lic = await ks.CheckAsync(); }                          // the key saved last time (works offline too)
//   catch (LicenseException) { lic = await ks.ActivateAsync(AskUserForKey()); }   // first run
//   if (lic.Has("export")) EnableExport();
//   ...
//   await ks.CloseAsync();                                        // on exit: frees a floating seat
//
// Every signed reply is checked for a valid Ed25519 signature from YOUR product's public key, the
// right product and message type, and the random nonce/challenge this call just sent. The Ed25519
// check is built in (System.Numerics), because .NET has no Ed25519 of its own.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Keystamp
{
    /// <summary>A refused or failed license check. Show <see cref="UserMessage"/> to your customer.</summary>
    public class LicenseException : Exception
    {
        /// <summary>Machine-readable code: invalid_key, banned, expired, seat_limit, offline, ...</summary>
        public string Reason { get; }
        /// <summary>A sentence you can show your customer as-is.</summary>
        public string UserMessage => Messages.Explain(Reason);
        /// <summary>True when the server definitely said no (not just "couldn't reach it").</summary>
        // bad_session is about one login attempt (a request delivered late or twice), not about the key.
        public bool IsRefusal => Reason != "offline" && Reason != "bad_response" && Reason != "rate_limited" && Reason != "bad_session";

        public LicenseException(string reason, string detail = null) : base(detail ?? Messages.Explain(reason)) { Reason = reason; }
    }

    public static class Messages
    {
        static readonly Dictionary<string, string> M = new Dictionary<string, string>
        {
            ["no_key"] = "No license key has been entered yet.",
            ["invalid_key"] = "That license key wasn't recognised. Check it for typos.",
            ["banned"] = "This license key has been disabled. Please contact support.",
            ["expired"] = "This license has expired. Renew it to keep using the app.",
            ["hwid_mismatch"] = "This license key is already activated on another computer.",
            ["seat_limit"] = "This license key is already activated on the maximum number of computers. Free one up in the customer portal, or contact support.",
            ["concurrent_limit"] = "Too many computers are using this license key right now. Close the app on another computer and try again.",
            ["not_activated"] = "This computer's activation has ended. Restart the app to activate again.",
            ["offline_active"] = "This computer has an offline license file that is still valid, so its seat can't be released until the file expires.",
            ["release_limit"] = "This license has been moved between computers too often recently. Please try again later or contact support.",
            ["locked"] = "Licensing for this app is paused for the moment. Please try again later.",
            ["no_trial"] = "Free trials aren't available for this app.",
            ["trial_limit"] = "Too many free trials were started from your network today. Try again tomorrow or buy a license.",
            ["offline_not_allowed"] = "This license doesn't allow offline use.",
            ["offline"] = "Can't reach the license server. Check your internet connection and try again.",
            ["grace_expired"] = "The app has been offline for too long. Connect to the internet to keep using it.",
            ["rate_limited"] = "Too many attempts. Wait a minute and try again.",
            ["clock"] = "Your computer's date and time look wrong. Correct them and try again.",
            ["bad_signature"] = "The license server's reply could not be verified. Something may be intercepting the connection.",
            ["bad_file"] = "That isn't a valid license file for this app.",
            ["ip_limit"] = "This key is being used from too many places.",
            ["blocked"] = "This computer or network has been blocked.",
            ["bad_session"] = "The sign-in to the license server didn't complete. Please try again.",
            ["bad_request"] = "The license server couldn't read the app's request. Please update the app or contact support.",
            ["tampered"] = "This copy of the app seems to have been changed. Reinstall it from the official source.",
        };
        public static string Explain(string reason) =>
            reason != null && M.TryGetValue(reason, out var m) ? m : $"The license check failed ({reason}). Please try again or contact support.";
    }

    public class License
    {
        public string Key { get; internal set; }
        public string Plan { get; internal set; }
        /// <summary>perpetual | subscription | trial</summary>
        public string Kind { get; internal set; }
        public IReadOnlyList<string> Features { get; internal set; } = new string[0];
        /// <summary>When the license ends; null = never.</summary>
        public DateTimeOffset? Expires { get; internal set; }
        /// <summary>The product secret K (for sealed blobs).</summary>
        public byte[] Secret { get; internal set; }
        public long Epoch { get; internal set; }
        public int Seats { get; internal set; }
        public int SeatsUsed { get; internal set; }
        /// <summary>Floating limit (machines running at once); 0 = node-locked.</summary>
        public int Concurrent { get; internal set; }
        public int HeartbeatSec { get; internal set; } = 180;
        /// <summary>True when this came from the offline cache because the server was unreachable.</summary>
        public bool Offline { get; internal set; }
        public DateTimeOffset? OfflineUntil { get; internal set; }
        /// <summary>True while the license is in date and includes the feature.</summary>
        public bool Has(string feature) => (Expires == null || Expires.Value >= DateTimeOffset.UtcNow) && Features.Contains(feature);
        internal string EnvData, EnvSig;

        internal static License From(Dictionary<string, object> d)
        {
            long exp = Json.Long(d, "expires");
            var hb = (int)Json.Long(d, "hb_interval");
            return new License
            {
                Plan = Json.Str(d, "plan"),
                Kind = Json.Str(d, "kind"),
                Features = d.TryGetValue("features", out var f) && f is List<object> l ? l.Select(x => x as string).Where(x => x != null).ToArray() : new string[0],
                Expires = exp > 0 ? DateTimeOffset.FromUnixTimeSeconds(exp) : (DateTimeOffset?)null,
                Secret = Json.Str(d, "secret") is string s ? Convert.FromBase64String(s) : null,
                Epoch = Json.Long(d, "epoch"),
                Seats = (int)Json.Long(d, "seats"),
                SeatsUsed = (int)Json.Long(d, "seats_used"),
                Concurrent = (int)Json.Long(d, "concurrent"),
                HeartbeatSec = hb > 0 ? hb : 180,
            };
        }
    }

    /// <summary>Low-level protocol client: one method per server call. Most apps want <see cref="KeystampClient"/>.</summary>
    public class LicenseClient
    {
        public string Product { get; }
        readonly string _base;
        readonly byte[] _pub;
        /// <summary>
        /// Sends a JSON POST and returns (HTTP status, body). Replace it to use your own HTTP stack.
        /// Throw any exception for "couldn't reach the server". It is called from background threads,
        /// so in Unity it can't use UnityWebRequest, which only works on the main thread.
        /// </summary>
        public Func<string, string, Task<(int status, string body)>> Transport { get; set; }
        // Real replies are a few KB; anything over 1 MiB is refused instead of read into memory.
        static readonly HttpClient Http = new HttpClient { MaxResponseContentBufferSize = 1 << 20 };

        public LicenseClient(string server, string product, string publicKeyBase64, TimeSpan? timeout = null)
        {
            if (string.IsNullOrEmpty(server) || string.IsNullOrEmpty(product) || string.IsNullOrEmpty(publicKeyBase64))
                throw new ArgumentException("LicenseClient needs server, product and publicKey");
            _pub = Convert.FromBase64String(publicKeyBase64);
            if (_pub.Length != 32) throw new ArgumentException("publicKey must be the 32-byte Ed25519 key, base64");
            Product = product;
            _base = server.TrimEnd('/') + "/v1/products/" + Uri.EscapeDataString(product);
            var t = timeout ?? TimeSpan.FromSeconds(10);
            Transport = async (url, body) =>
            {
                using (var cts = new CancellationTokenSource(t))
                using (var content = new StringContent(body, Encoding.UTF8, "application/json"))
                using (var r = await Http.PostAsync(url, content, cts.Token).ConfigureAwait(false))
                    return ((int)r.StatusCode, await r.Content.ReadAsStringAsync().ConfigureAwait(false));
            };
        }

        async Task<(int, string)> Post(string path, Dictionary<string, string> body)
        {
            try { return await Transport(_base + path, Json.Object(body)).ConfigureAwait(false); }
            catch (Exception e) { throw new LicenseException("offline", "license server unreachable: " + e.Message); }
        }

        internal bool VerifySig(string data, string sigB64)
        {
            byte[] sig;
            try { sig = Convert.FromBase64String(sigB64 ?? ""); } catch (FormatException) { return false; }
            return Ed25519.Verify(_pub, Encoding.UTF8.GetBytes(data), sig);
        }

        async Task<Dictionary<string, object>> Call(string path, Dictionary<string, string> body, string expectType)
        {
            var (status, text) = await Post(path, body).ConfigureAwait(false);
            Dictionary<string, object> env;
            try { env = Json.Parse(text) as Dictionary<string, object>; } catch (Exception) { env = null; }
            var data = env != null ? Json.Str(env, "data") : null;
            var sig = env != null ? Json.Str(env, "sig") : null;
            if (data == null || sig == null)
                throw new LicenseException(status == 429 ? "rate_limited" : "bad_response", $"license server returned HTTP {status}");
            if (!VerifySig(data, sig)) throw new LicenseException("bad_signature");
            var msg = Json.Parse(data) as Dictionary<string, object>;
            if (msg == null || Json.Str(msg, "t") != expectType || Json.Str(msg, "product") != Product)
                throw new LicenseException("bad_response", "reply is for a different request");
            msg["__data"] = data; msg["__sig"] = sig;
            return msg;
        }

        /// <summary>Every call except a license login: the reply must echo our nonce, and a refusal
        /// becomes a LicenseException with the server's reason.</summary>
        async Task<Dictionary<string, object>> CallWithNonce(string path, Dictionary<string, string> body, string expectType)
        {
            var nonce = Nonce(16);
            body["nonce"] = nonce;
            var r = await Call(path, body, expectType).ConfigureAwait(false);
            if (Json.Str(r, "nonce") != nonce) throw new LicenseException("replay", path.Substring(1) + " reply does not carry our nonce");
            if (Json.Str(r, "status") != "ok") throw new LicenseException(Json.Str(r, "reason") ?? "refused");
            return r;
        }

        static string Nonce(int n)
        {
            var b = new byte[n];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return Convert.ToBase64String(b);
        }

        /// <summary>Full login: init (one-time challenge) then license. Throws LicenseException if refused.</summary>
        public Task<License> ActivateAsync(string key, string machineId) => ActivateReplacingAsync(key, machineId, null);

        /// <summary>ActivateAsync for a computer that already has an old activation of this key, such as a
        /// Lemon Squeezy instance id: this machine takes over that activation's seat.</summary>
        public async Task<License> ActivateReplacingAsync(string key, string machineId, string replaces)
        {
            try { return await LoginAsync(key, machineId, replaces).ConfigureAwait(false); }
            catch (LicenseException e) when (e.Reason == "bad_session") { } // that login was lost, not the key: one fresh try
            return await LoginAsync(key, machineId, replaces).ConfigureAwait(false);
        }

        async Task<License> LoginAsync(string key, string machineId, string replaces)
        {
            var nonce = Nonce(32);
            var init = await Call("/init", new Dictionary<string, string> { ["nonce"] = nonce }, "init").ConfigureAwait(false);
            if (Json.Str(init, "nonce") != nonce) throw new LicenseException("replay", "init reply does not carry our nonce");
            var challenge = Json.Str(init, "challenge");
            var body = new Dictionary<string, string>
            {
                ["key"] = key, ["hwid"] = machineId, ["sessionid"] = Json.Str(init, "sessionid"), ["challenge"] = challenge,
            };
            if (!string.IsNullOrEmpty(replaces)) body["replaces"] = replaces;
            var lic = await Call("/license", body, "license").ConfigureAwait(false);
            var ok = Json.Str(lic, "status") == "ok";
            if (Json.Str(lic, "challenge") != challenge || (ok && Json.Str(lic, "nonce") != nonce))
                throw new LicenseException("replay", "license reply does not match this login");
            if (!ok) throw new LicenseException(Json.Str(lic, "reason") ?? "refused");
            if (Json.Str(lic, "hwid") != machineId) throw new LicenseException("replay", "license reply is for another machine");
            var l = License.From(lic);
            l.Key = key; l.EnvData = (string)lic["__data"]; l.EnvSig = (string)lic["__sig"];
            return l;
        }

        /// <summary>Short fingerprint of a license key, as the server puts it in signed heartbeat replies.
        /// The server trims the key first.</summary>
        internal static string KeyId(string key)
        {
            using (var sha = SHA256.Create())
            {
                var h = sha.ComputeHash(Encoding.UTF8.GetBytes((key ?? "").Trim()));
                var sb = new StringBuilder(32);
                for (int i = 0; i < 16; i++) sb.Append(h[i].ToString("x2"));
                return sb.ToString();
            }
        }

        /// <summary>One re-check while the app runs.</summary>
        public async Task<License> HeartbeatAsync(string key, string machineId)
        {
            var hb = await CallWithNonce("/heartbeat", new Dictionary<string, string> { ["key"] = key, ["hwid"] = machineId }, "heartbeat").ConfigureAwait(false);
            // The signed reply names the machine and key it approved; it must be ours. (Servers from
            // before this check don't send the fields, so their absence is allowed.)
            if (hb.ContainsKey("hwid") && Json.Str(hb, "hwid") != machineId) throw new LicenseException("replay", "heartbeat reply is for another machine");
            if (hb.ContainsKey("kid") && Json.Str(hb, "kid") != KeyId(key)) throw new LicenseException("replay", "heartbeat reply is for another license");
            var l = License.From(hb); l.Key = key;
            return l;
        }

        /// <summary>Give this machine's seat back.</summary>
        public async Task DeactivateAsync(string key, string machineId) =>
            await CallWithNonce("/deactivate", new Dictionary<string, string> { ["key"] = key, ["hwid"] = machineId }, "deactivate").ConfigureAwait(false);

        /// <summary>Start (or resume) this machine's free trial. Returns the trial key.</summary>
        public async Task<string> StartTrialAsync(string machineId)
        {
            var r = await CallWithNonce("/trial", new Dictionary<string, string> { ["hwid"] = machineId }, "trial").ConfigureAwait(false);
            var key = Json.Str(r, "key");
            if (Json.Str(r, "hwid") != machineId || string.IsNullOrEmpty(key))
                throw new LicenseException("replay", "trial reply is for another machine");
            return key;
        }
    }

    public class Options
    {
        public string Server, Product, PublicKey;
        /// <summary>Names the cache folder. Defaults to Product.</summary>
        public string AppName;
        /// <summary>How long a cached license works with no internet. 0 turns caching off.</summary>
        public double OfflineGraceDays = 7;
        /// <summary>Defaults to the per-user app data folder for AppName.</summary>
        public string CacheDir;
        /// <summary>Defaults to <see cref="Machine.Id"/>. Unity's IL2CPP can't read the
        /// computer's own id, so pass SystemInfo.deviceUniqueIdentifier there (see LicenseGate.cs).</summary>
        public string MachineId;
        /// <summary>Re-check in the background every heartbeat interval.</summary>
        public bool Heartbeat = true;
        public TimeSpan? Timeout;
    }

    /// <summary>
    /// The easy way: remembers the key, works offline for a grace period, re-checks in the
    /// background and raises <see cref="Revoked"/> when the license goes away.
    /// </summary>
    public class KeystampClient : IDisposable
    {
        public LicenseClient Client { get; }
        public string MachineId { get; }
        public string CacheFile { get; }
        public License License { get; private set; }
        /// <summary>The license was refused mid-session, or the offline grace ran out. Quit or lock features.</summary>
        public event Action<LicenseException> Revoked;
        /// <summary>Plan or features changed, or the app came back online.</summary>
        public event Action<License> Changed;

        readonly Options _o;
        readonly long _graceSec;
        readonly string _dir;
        readonly SynchronizationContext _ctx;
        Timer _timer;
        // Changes on every Stop/sign-out/new schedule. A background check that started under an older
        // value drops its result instead of saving it, reinstating the license or rescheduling.
        readonly object _lock = new object();
        int _gen;
        const long Day = 86400;
        const int MaxMissed = 3; // lost beats in a row a running session survives when it has no offline cache

        // One activate, check, trial or full re-check waiting on the server. Guarded by _lock, like all below.
        sealed class Login { public string Key; public bool Dropped, SignedOut; }
        readonly List<Login> _pending = new List<Login>(); // oldest first
        string _inUse;   // the key whose seat this app is using
        long _lastFull;  // when the last full login succeeded
        bool _cached;    // that login's reply is on disk and still describes the license
        string _reLogin; // the heartbeat values that last caused a full login
        int _missed;

        public KeystampClient(Options o)
        {
            _o = o ?? throw new ArgumentNullException(nameof(o));
            Client = new LicenseClient(o.Server, o.Product, o.PublicKey, o.Timeout);
            _graceSec = (long)(Math.Max(0, o.OfflineGraceDays) * Day);
            _dir = o.CacheDir ?? Machine.DefaultCacheDir(o.AppName ?? o.Product);
            CacheFile = Path.Combine(_dir, "keystamp-" + Regex.Replace(o.Product, @"[^\w.-]", "_") + ".json");
            MachineId = o.MachineId ?? Machine.Id(o.Product, _dir);
            _ctx = SynchronizationContext.Current; // events are raised on the creating thread (UI / Unity main thread)
        }

        /// <summary>The key saved by the last successful activation, or null.</summary>
        public string SavedKey => Load().key;

        /// <summary>Check a key online and remember it (first run, or the user typed a new key). If Stop,
        /// CloseAsync or DeactivateAsync is called while it waits, it throws not_activated.</summary>
        public Task<License> ActivateAsync(string key) => ActivateReplacingAsync(key, null);

        /// <summary>ActivateAsync for a customer who moves from Lemon Squeezy: this computer takes over the
        /// seat of its old activation. `replaces` is the instance id the old version of your app saved; it
        /// is sent with this call only. Keep the old saved data until this succeeds.</summary>
        public async Task<License> ActivateReplacingAsync(string key, string replaces)
        {
            key = (key ?? "").Trim();
            if (key.Length == 0) throw new LicenseException("no_key");
            var l = Begin(key);
            try { return await LoginAsync(l, false, replaces).ConfigureAwait(false); } finally { End(l); }
        }

        /// <summary>Re-check the saved key. Offline, the signed cache is accepted for OfflineGraceDays.</summary>
        public async Task<License> CheckAsync()
        {
            var key = SavedKey;
            if (string.IsNullOrEmpty(key)) throw new LicenseException("no_key");
            var l = Begin(key);
            try { return await LoginAsync(l, true).ConfigureAwait(false); } finally { End(l); }
        }

        /// <summary>Start (or resume) this machine's free trial and activate it.</summary>
        public async Task<License> StartTrialAsync()
        {
            var l = Begin(null);
            try
            {
                var key = await Client.StartTrialAsync(MachineId).ConfigureAwait(false);
                lock (_lock)
                {
                    l.Key = key;
                    if (l.Dropped) throw new LicenseException("not_activated");
                }
                return await LoginAsync(l, false).ConfigureAwait(false);
            }
            finally { End(l); }
        }

        /// <summary>Sign out: give this machine's seat back and forget the key. If the seat could not be
        /// handed back (no connection, release_limit, offline_active) this throws and the key stays saved,
        /// so calling it again later can still free the seat. The license ends either way.</summary>
        public async Task DeactivateAsync()
        {
            var key = SavedKey;
            lock (_lock)
            {
                foreach (var l in _pending) l.SignedOut = true;
                Stop();
                _inUse = null;
            }
            bool forget = false;
            try
            {
                if (!string.IsNullOrEmpty(key)) await Client.DeactivateAsync(key, MachineId).ConfigureAwait(false);
                forget = true;
            }
            catch (LicenseException e)
            {
                // After these the server still counts this machine, so the key must be kept.
                forget = e.IsRefusal && e.Reason != "release_limit" && e.Reason != "offline_active" && e.Reason != "bad_signature" && e.Reason != "replay";
                throw;
            }
            finally
            {
                lock (_lock)
                {
                    if (_inUse == null) // else a new activation finished while we waited: leave it alone
                    {
                        if (forget) SaveOver(key, null, null, null); // not a key another copy switched to
                        License = null;
                    }
                }
            }
        }

        /// <summary>Call on exit. Floating licenses give their "running now" slot back.</summary>
        public async Task CloseAsync()
        {
            License lic;
            lock (_lock) { Stop(); _inUse = null; lic = License; }
            if (lic != null && lic.Concurrent > 0 && !lic.Offline)
                try { await Client.DeactivateAsync(lic.Key, MachineId).ConfigureAwait(false); } catch (LicenseException) { }
        }

        /// <summary>Stop the background re-checks. An activation or check still waiting on the server
        /// throws not_activated instead of saving its result.</summary>
        public void Stop()
        {
            lock (_lock)
            {
                foreach (var l in _pending) l.Dropped = true;
                CancelTimer();
            }
        }
        public void Dispose() => Stop();

        // ---- internals -------------------------------------------------------------------------
        void CancelTimer() { lock (_lock) { _gen++; _timer?.Dispose(); _timer = null; } }

        Login Begin(string key)
        {
            var l = new Login { Key = key };
            lock (_lock) _pending.Add(l);
            return l;
        }

        void End(Login l) { lock (_lock) _pending.Remove(l); }

        async Task<License> LoginAsync(Login l, bool offlineOk, string replaces = null)
        {
            License lic;
            try { lic = await Client.ActivateReplacingAsync(l.Key, MachineId, replaces).ConfigureAwait(false); }
            catch (LicenseException e)
            {
                lock (_lock)
                {
                    if (e.IsRefusal)
                    {
                        SaveOver(l.Key, l.Key, null, null); // no offline grace for a refused key
                        throw;
                    }
                    if (l.Dropped) throw new LicenseException("not_activated");
                    if (!offlineOk) throw;
                    return Use(FromCache(l.Key));
                }
            }
            if (!await Finish(l, lic, () => { SaveLogin(lic, !offlineOk); Use(lic); }).ConfigureAwait(false)) throw new LicenseException("not_activated");
            return lic;
        }

        // Ends a successful login: calls `then` with the lock held, or returns false if the login was
        // dropped while it waited. A dropped login's seat is given back when nothing here uses it: always
        // after a sign-out, otherwise only a floating slot (releasing a node-locked seat counts against
        // the customer's limited moves).
        async Task<bool> Finish(Login l, License lic, Action then)
        {
            lock (_lock)
            {
                foreach (var p in _pending)
                {
                    if (p == l || l.Dropped) break;
                    if (p.Key != l.Key) p.Dropped = true; // an older login for another key lost the race
                }
                _pending.Remove(l);
                if (!l.Dropped) { then(); return true; }
                if (_inUse == l.Key || _pending.Any(p => !p.Dropped && p.Key == l.Key)) return false;
                if (!l.SignedOut && lic.Concurrent <= 0) return false;
            }
            try { await Client.DeactivateAsync(l.Key, MachineId).ConfigureAwait(false); } catch (LicenseException) { }
            return false;
        }

        // `entered`: a key the user just typed, or a new trial. A re-check must not undo what another copy
        // of the app did meanwhile: switch to a new key, or sign out.
        void SaveLogin(License lic, bool entered)
        {
            _lastFull = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            _cached = (entered ? Save(lic.Key, lic.EnvData, lic.EnvSig) : SaveOver(lic.Key, lic.Key, lic.EnvData, lic.EnvSig)) && _graceSec > 0;
        }

        // Needs the lock held.
        License Use(License lic)
        {
            License = lic;
            _inUse = lic.Key;
            _missed = 0;
            _reLogin = null;
            if (_o.Heartbeat) Schedule();
            return lic;
        }

        void Schedule()
        {
            lock (_lock)
            {
                CancelTimer();
                var lic = License;
                if (lic == null) return;
                var sec = lic.Offline ? Math.Min(lic.HeartbeatSec, 60) : lic.HeartbeatSec;
                var gen = _gen;
                _timer = new Timer(_ => { var _t = SafeTick(gen); }, null, TimeSpan.FromSeconds(sec), Timeout.InfiniteTimeSpan);
            }
        }

        // Tick handles its own errors. If something unexpected still escapes, keep checking rather
        // than leaving the current license in place with no further checks.
        async Task SafeTick(int gen)
        {
            try { await Tick(gen).ConfigureAwait(false); }
            catch (Exception) { lock (_lock) { if (gen == _gen) Schedule(); } }
        }

        // What a renewal, upgrade or downgrade changes.
        static string SignedValues(License l) =>
            (l.Expires?.ToUnixTimeSeconds() ?? 0) + "\n" + l.Plan + "\n" + l.Kind + "\n" + string.Join("\n", l.Features);

        void Raise(Action a) { if (_ctx != null) _ctx.Post(_ => a(), null); else a(); }

        async Task Tick(int gen)
        {
            License cur;
            bool full;
            string reLogin;
            lock (_lock)
            {
                cur = License;
                if (cur == null || gen != _gen) return;
                // Offline start, or the last full login is a day old: do one, so the cache stays fresh.
                long age = DateTimeOffset.UtcNow.ToUnixTimeSeconds() - _lastFull;
                full = cur.Offline || age > Day || age < -Day;
                reLogin = _reLogin;
            }
            LicenseException fail = null;
            License next = null;
            bool loginMissed = false;
            try
            {
                if (!full)
                {
                    var hb = await Client.HeartbeatAsync(cur.Key, MachineId).ConfigureAwait(false);
                    next = new License
                    {
                        Key = cur.Key, Plan = hb.Plan, Kind = hb.Kind, Features = hb.Features, Expires = hb.Expires, Secret = hb.Secret,
                        Epoch = hb.Epoch, Seats = cur.Seats, SeatsUsed = cur.SeatsUsed, Concurrent = cur.Concurrent, HeartbeatSec = cur.HeartbeatSec,
                    };
                    // Renewed, upgraded or downgraded: the cached reply is out of date, so replace it now.
                    var v = SignedValues(next);
                    if (v != SignedValues(cur) && v != reLogin) { full = true; reLogin = v; }
                }
                if (full)
                {
                    var l = Begin(cur.Key);
                    try
                    {
                        var lic = await Client.ActivateAsync(cur.Key, MachineId).ConfigureAwait(false);
                        if (!await Finish(l, lic, () => { if (gen == _gen) SaveLogin(lic, false); }).ConfigureAwait(false)) return;
                        next = lic;
                    }
                    catch (LicenseException e) when (next != null && !e.IsRefusal) { loginMissed = true; }
                    finally { End(l); }
                }
            }
            catch (LicenseException e) { fail = e; }
            catch (Exception e) { fail = new LicenseException("bad_response", e.Message); } // a reply we couldn't read = couldn't reach the server
            lock (_lock)
            {
                if (gen != _gen) return; // stopped, signed out or given a new key while we waited on the server
                if (fail == null)
                {
                    // The heartbeat got through but the login didn't: the cache is out of date, retry next beat.
                    if (loginMissed) { _lastFull = 0; _cached = false; }
                    License = next;
                    _missed = 0;
                    _reLogin = reLogin;
                    Schedule();
                }
                else
                {
                    if (fail.IsRefusal)
                    {
                        SaveOver(cur.Key, cur.Key, null, null);
                    }
                    else
                    {
                        // With no up-to-date approval on disk (grace off, unwritable folder, terms just
                        // changed), a brief outage is still tolerated.
                        if (!cur.Offline && !_cached && ++_missed <= MaxMissed) { Schedule(); return; }
                        try
                        {
                            var cached = FromCache(cur.Key);
                            if (!cur.Offline) License = cached;
                            Schedule();
                            return;
                        }
                        catch (LicenseException ge) { fail = ge; }
                    }
                    License = null;
                    _inUse = null;
                    CancelTimer();
                }
            }
            // Outside the lock, and last: a handler may call back into this object, or throw.
            if (fail != null) Raise(() => Revoked?.Invoke(fail));
            else if (cur.Offline || next.Plan != cur.Plan || !next.Features.SequenceEqual(cur.Features)) Raise(() => Changed?.Invoke(next));
        }

        License FromCache(string key)
        {
            var c = Load();
            if (c.data == null || c.key != key || _graceSec == 0 || !Client.VerifySig(c.data, c.sig)) throw new LicenseException("offline");
            var d = Json.Parse(c.data) as Dictionary<string, object>;
            if (d == null || Json.Str(d, "t") != "license" || Json.Str(d, "product") != Client.Product ||
                Json.Str(d, "status") != "ok" || Json.Str(d, "hwid") != MachineId) throw new LicenseException("offline");
            long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds(), ts = Json.Long(d, "ts"), exp = Json.Long(d, "expires");
            if (ts > now + Day) throw new LicenseException("clock");
            if (exp != 0 && exp < now) throw new LicenseException("expired");
            long until = ts + _graceSec;
            if (exp != 0 && exp < until) until = exp;
            if (until < now) throw new LicenseException("grace_expired");
            var lic = License.From(d);
            lic.Key = key; lic.Offline = true; lic.OfflineUntil = DateTimeOffset.FromUnixTimeSeconds(until);
            return lic;
        }

        (string key, string data, string sig) Load()
        {
            for (int tries = 0; ; tries++)
            {
                try
                {
                    if (Json.Parse(File.ReadAllText(CacheFile)) is Dictionary<string, object> j)
                    {
                        var env = j.TryGetValue("envelope", out var e) ? e as Dictionary<string, object> : null;
                        return (Json.Str(j, "key"), env != null ? Json.Str(env, "data") : null, env != null ? Json.Str(env, "sig") : null);
                    }
                    return (null, null, null);
                }
                // Windows locks the file for a moment while another copy of the app replaces it, and
                // File.Replace (see MoveOver) can leave it missing for an instant.
                catch (Exception e) when (Machine.IsWindows && !(e is DirectoryNotFoundException) && tries < (e is FileNotFoundException ? 1 : 4)) { Thread.Sleep(20); }
                catch (Exception) { return (null, null, null); }
            }
        }

        bool Save(string key, string data, string sig) => Locked(() => Write(key, data, sig));

        // Saves only while `over` is still the saved key. Look and write are one step: a copy of the app
        // that saves another key meanwhile waits for the lock file, or we do.
        bool SaveOver(string over, string key, string data, string sig) => Locked(() => SavedKey == over && Write(key, data, sig));

        // shortcut: two copies clearing the same crashed lock at the same instant can both get in; use a system file lock if that ever matters
        bool Locked(Func<bool> save)
        {
            var file = CacheFile + ".lock";
            bool mine = false;
            for (int waits = 0, odd = 0; !mine && waits < 50 && odd < 5; waits++) // at most a second, then without it
            {
                try
                {
                    Directory.CreateDirectory(_dir);
                    new FileStream(file, FileMode.CreateNew, FileAccess.Write).Dispose();
                    mine = true;
                }
                catch (Exception)
                {
                    try
                    {
                        if (!File.Exists(file)) odd++; // just released, or this folder takes no new files
                        else
                        {
                            odd = 0;
                            if ((DateTime.UtcNow - File.GetLastWriteTimeUtc(file)).Duration() > TimeSpan.FromSeconds(5)) File.Delete(file); // left by a crash
                        }
                    }
                    catch (Exception) { odd++; }
                    Thread.Sleep(20);
                }
            }
            try { return save(); }
            finally { if (mine) try { File.Delete(file); } catch (Exception) { } }
        }

        // Writes a new file and moves it over the old one, so a full disk or a crash halfway can't lose
        // the saved key, and another copy of the app never reads half a file. Whether it is on disk now.
        bool Write(string key, string data, string sig)
        {
            var sb = new StringBuilder("{");
            if (key != null) sb.Append("\"key\":").Append(Json.Quote(key));
            bool approval = data != null && _graceSec > 0;
            if (approval)
                sb.Append(",\"envelope\":{\"data\":").Append(Json.Quote(data)).Append(",\"sig\":").Append(Json.Quote(sig)).Append('}');
            var bytes = Encoding.UTF8.GetBytes(sb.Append('}').ToString());
            var tmp = CacheFile + ".tmp" + Guid.NewGuid().ToString("N");
            try
            {
#if NET7_0_OR_GREATER
                if (!OperatingSystem.IsWindows()) Directory.CreateDirectory(_dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
#endif
                Directory.CreateDirectory(_dir);
                WriteOwnerOnly(tmp, FileMode.CreateNew, bytes);
                MoveOver(tmp, CacheFile);
                return true;
            }
            catch (Exception e)
            {
                try { File.Delete(tmp); } catch (Exception) { }
                // The file is held open (Windows), or only the file is writable, not its folder: overwrite
                // it in place. Removing an approval or a key must also work when the disk is full.
                bool busy = e is UnauthorizedAccessException || e.HResult == SharingViolation || e.HResult == CantReplace;
                if (approval && !busy) return false;
                try { WriteOwnerOnly(CacheFile, FileMode.Open, bytes); return true; } catch (Exception) { return false; }
            }
        }

        const int SharingViolation = unchecked((int)0x80070020), CantReplace = unchecked((int)0x80070497);

        static void MoveOver(string from, string to)
        {
            for (int tries = 0; ; tries++)
            {
                try
                {
#if NET7_0_OR_GREATER
                    File.Move(from, to, true);
#else
                    if (File.Exists(to)) File.Replace(from, to, null); else File.Move(from, to);
#endif
                    return;
                }
                // Windows refuses while another program has the file open, usually only for a moment.
                catch (Exception e) when (Machine.IsWindows && tries < 4 && (e is IOException || e is UnauthorizedAccessException)) { Thread.Sleep(20); }
            }
        }

        // The cache holds the license key: owner-only on macOS and Linux. (The Windows app-data folder is
        // already private to the user.)
        static void WriteOwnerOnly(string path, FileMode mode, byte[] bytes)
        {
#if NET7_0_OR_GREATER
            const UnixFileMode rw = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            var fo = new FileStreamOptions { Mode = mode, Access = FileAccess.Write };
            if (!OperatingSystem.IsWindows() && mode == FileMode.CreateNew) fo.UnixCreateMode = rw;
            using (var fs = new FileStream(path, fo))
            {
                if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(fs.SafeFileHandle, rw);
#else
            using (var fs = new FileStream(path, mode, FileAccess.Write))
            {
                if (!Machine.IsWindows) try { chmod(path, 0x180); } catch (Exception) { } // 0600
#endif
                fs.Write(bytes, 0, bytes.Length);
                fs.SetLength(bytes.Length);
                fs.Flush();
                try { fs.Flush(true); } catch (IOException) { }
            }
        }

#if !NET7_0_OR_GREATER
        [System.Runtime.InteropServices.DllImport("libc")]
        static extern int chmod(string path, uint mode);
#endif
    }

    /// <summary>Machine id and cache folder helpers. The id matches the JS, Python and Go SDKs.</summary>
    public static class Machine
    {
        /// <summary>%LOCALAPPDATA%\app, ~/Library/Application Support/app, or $XDG_CONFIG_HOME/app.</summary>
        public static string DefaultCacheDir(string app)
        {
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string b;
            if (IsWindows) b = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            else if (IsMac) b = Path.Combine(home, "Library", "Application Support");
            else b = Environment.GetEnvironmentVariable("XDG_CONFIG_HOME") is string x && x.Length > 0 ? x : Path.Combine(home, ".config");
            return Path.Combine(b, app);
        }

        internal static bool IsWindows => Path.DirectorySeparatorChar == '\\';
        static bool IsMac => !IsWindows && Directory.Exists("/System/Library/CoreServices") && File.Exists("/usr/sbin/ioreg");

        static string Run(string file, string args)
        {
            try
            {
                var p = Process.Start(new ProcessStartInfo(file, args) { RedirectStandardOutput = true, UseShellExecute = false, CreateNoWindow = true });
                var s = p.StandardOutput.ReadToEnd(); p.WaitForExit(5000);
                return s;
            }
            catch (Exception) { return ""; }
        }

        /// <summary>The OS's own install id, or null.</summary>
        public static string Raw()
        {
            if (IsWindows)
            {
                // Full path: a bare "reg" could run a reg.exe lying in the current folder.
                var m = Regex.Match(Run(Path.Combine(Environment.SystemDirectory, "reg.exe"), @"query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid /reg:64"), @"MachineGuid\s+REG_SZ\s+(\S+)", RegexOptions.IgnoreCase);
                return m.Success ? m.Groups[1].Value : null;
            }
            if (IsMac)
            {
                var m = Regex.Match(Run("/usr/sbin/ioreg", "-rd1 -c IOPlatformExpertDevice"), "\"IOPlatformUUID\"\\s*=\\s*\"([^\"]+)\"");
                return m.Success ? m.Groups[1].Value : null;
            }
            foreach (var f in new[] { "/etc/machine-id", "/var/lib/dbus/machine-id" })
                try { var v = File.ReadAllText(f).Trim(); if (v.Length > 0) return v; } catch (Exception) { }
            return null;
        }

        /// <summary>hex(SHA-256("keystamp:" + product + ":" + raw))[0:32]. Falls back to a random id kept in fallbackDir.</summary>
        public static string Id(string product, string fallbackDir = null)
        {
            var raw = Raw();
            if (string.IsNullOrEmpty(raw))
            {
                var dir = fallbackDir ?? DefaultCacheDir(product);
                var f = Path.Combine(dir, "machine-id");
                try { raw = File.ReadAllText(f).Trim(); } catch (Exception) { }
                if (string.IsNullOrEmpty(raw))
                {
                    raw = Guid.NewGuid().ToString("N");
                    try { Directory.CreateDirectory(dir); File.WriteAllText(f, raw); } catch (Exception) { }
                }
            }
            using (var sha = SHA256.Create())
            {
                var h = sha.ComputeHash(Encoding.UTF8.GetBytes("keystamp:" + product + ":" + raw));
                return BitConverter.ToString(h).Replace("-", "").ToLowerInvariant().Substring(0, 32);
            }
        }
    }

    /// <summary>Ed25519 signature verification (RFC 8032), on System.Numerics.BigInteger.</summary>
    public static class Ed25519
    {
        static readonly BigInteger P = BigInteger.Pow(2, 255) - 19;
        static readonly BigInteger L = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493");
        static readonly BigInteger D = Mod(-121665 * Inv(121666));
        static readonly BigInteger SqrtM1 = BigInteger.ModPow(2, (P - 1) / 4, P);
        static readonly BigInteger[] G;

        static Ed25519()
        {
            var gy = Mod(4 * Inv(5));
            var gx = RecoverX(gy, 0).Value;
            G = new[] { gx, gy, BigInteger.One, Mod(gx * gy) };
        }

        static BigInteger Mod(BigInteger a) { var r = a % P; return r.Sign < 0 ? r + P : r; }
        static BigInteger Inv(BigInteger a) => BigInteger.ModPow(Mod(a), P - 2, P);

        static BigInteger? RecoverX(BigInteger y, int sign)
        {
            if (y >= P) return null;
            var x2 = Mod((y * y - 1) * Inv(D * y * y + 1));
            if (x2.IsZero) return sign == 1 ? (BigInteger?)null : BigInteger.Zero;
            var x = BigInteger.ModPow(x2, (P + 3) / 8, P);
            if (!Mod(x * x - x2).IsZero) x = Mod(x * SqrtM1);
            if (!Mod(x * x - x2).IsZero) return null;
            if ((int)(x & 1) != sign) x = P - x;
            return x;
        }

        static BigInteger FromLE(byte[] b, int off, int len)
        {
            var t = new byte[len + 1];
            Array.Copy(b, off, t, 0, len);
            return new BigInteger(t); // trailing 0 byte keeps it positive
        }

        static BigInteger[] Decompress(byte[] s, int off)
        {
            var b = new byte[32];
            Array.Copy(s, off, b, 0, 32);
            int sign = b[31] >> 7;
            b[31] &= 0x7f;
            var y = FromLE(b, 0, 32);
            var x = RecoverX(y, sign);
            if (x == null) return null;
            return new[] { x.Value, y, BigInteger.One, Mod(x.Value * y) };
        }

        static BigInteger[] Add(BigInteger[] p, BigInteger[] q)
        {
            var a = Mod((p[1] - p[0]) * (q[1] - q[0]));
            var b = Mod((p[1] + p[0]) * (q[1] + q[0]));
            var c = Mod(2 * p[3] * q[3] * D);
            var d = Mod(2 * p[2] * q[2]);
            BigInteger e = b - a, f = d - c, g = d + c, h = b + a;
            return new[] { Mod(e * f), Mod(g * h), Mod(f * g), Mod(e * h) };
        }

        static BigInteger[] Mul(BigInteger s, BigInteger[] p)
        {
            var q = new[] { BigInteger.Zero, BigInteger.One, BigInteger.One, BigInteger.Zero };
            while (s > 0)
            {
                if (!s.IsEven) q = Add(q, p);
                p = Add(p, p);
                s >>= 1;
            }
            return q;
        }

        static bool Equal(BigInteger[] p, BigInteger[] q) =>
            Mod(p[0] * q[2] - q[0] * p[2]).IsZero && Mod(p[1] * q[2] - q[1] * p[2]).IsZero;

        public static bool Verify(byte[] publicKey, byte[] message, byte[] signature)
        {
            if (publicKey == null || publicKey.Length != 32 || signature == null || signature.Length != 64) return false;
            var a = Decompress(publicKey, 0);
            if (a == null) return false;
            var r = Decompress(signature, 0);
            if (r == null) return false;
            var s = FromLE(signature, 32, 32);
            if (s >= L) return false;
            byte[] h;
            using (var sha = SHA512.Create())
            {
                var buf = new byte[64 + message.Length];
                Array.Copy(signature, 0, buf, 0, 32);
                Array.Copy(publicKey, 0, buf, 32, 32);
                Array.Copy(message, 0, buf, 64, message.Length);
                h = sha.ComputeHash(buf);
            }
            var k = FromLE(h, 0, 64) % L;
            return Equal(Mul(s, G), Add(r, Mul(k, a)));
        }
    }

    /// <summary>Just enough JSON for the license protocol.</summary>
    public static class Json
    {
        public static object Parse(string s)
        {
            if (s == null) throw new FormatException("null");
            int i = 0;
            var v = Value(s, ref i, 0);
            Ws(s, ref i);
            if (i != s.Length) throw new FormatException("trailing data");
            return v;
        }

        public static string Str(Dictionary<string, object> d, string k) => d.TryGetValue(k, out var v) ? v as string : null;
        public static long Long(Dictionary<string, object> d, string k) => d.TryGetValue(k, out var v) && v is double x ? (long)x : 0;

        public static string Quote(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (var c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            return sb.Append('"').ToString();
        }

        public static string Object(Dictionary<string, string> d) =>
            "{" + string.Join(",", d.Where(kv => kv.Value != null).Select(kv => Quote(kv.Key) + ":" + Quote(kv.Value))) + "}";

        static void Ws(string s, ref int i) { while (i < s.Length && char.IsWhiteSpace(s[i])) i++; }

        // Replies are parsed before their signature is checked, so nesting is capped: a deeply nested
        // reply must fail as bad JSON, not exhaust the stack and kill the app.
        const int MaxDepth = 32;

        static object Value(string s, ref int i, int depth)
        {
            if (depth > MaxDepth) throw new FormatException("JSON nested too deeply");
            Ws(s, ref i);
            if (i >= s.Length) throw new FormatException("unexpected end");
            char c = s[i];
            if (c == '{')
            {
                var d = new Dictionary<string, object>();
                i++; Ws(s, ref i);
                if (i < s.Length && s[i] == '}') { i++; return d; }
                while (true)
                {
                    Ws(s, ref i);
                    if (i >= s.Length || s[i] != '"') throw new FormatException("expected key");
                    var k = String(s, ref i);
                    Ws(s, ref i);
                    if (i >= s.Length || s[i] != ':') throw new FormatException("expected :");
                    i++;
                    d[k] = Value(s, ref i, depth + 1);
                    Ws(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == '}') { i++; return d; }
                    throw new FormatException("expected , or }");
                }
            }
            if (c == '[')
            {
                var l = new List<object>();
                i++; Ws(s, ref i);
                if (i < s.Length && s[i] == ']') { i++; return l; }
                while (true)
                {
                    l.Add(Value(s, ref i, depth + 1));
                    Ws(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == ']') { i++; return l; }
                    throw new FormatException("expected , or ]");
                }
            }
            if (c == '"') return String(s, ref i);
            if (string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
            if (string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
            if (string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
            int st = i;
            while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
            if (st == i) throw new FormatException("unexpected character");
            return double.Parse(s.Substring(st, i - st), NumberStyles.Float, CultureInfo.InvariantCulture);
        }

        static string String(string s, ref int i)
        {
            var sb = new StringBuilder();
            i++; // opening quote
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= s.Length) break;
                char e = s[i++];
                switch (e)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new FormatException("bad \\u escape");
                        sb.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        i += 4; break;
                    default: throw new FormatException("bad escape");
                }
            }
            throw new FormatException("unterminated string");
        }
    }
}
