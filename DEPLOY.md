# Deploying Keystamp

The license server is a small Node.js app with a SQLite database. Anything that runs Node 20+
works: a Raspberry Pi at home, a $5 VPS, or a container. This guide uses a Linux box with
systemd, and shows two ways to put it on the internet over HTTPS **without opening router ports**:
Tailscale Funnel (no domain needed) or Cloudflare Tunnel (your own domain).

The app only needs to be reachable over HTTPS. The URL gets built into your app, so its looks
don't matter much.

---

## 1. Install

```bash
# Node 24. Node 20 is the oldest that works, but there npm install has to compile the database package
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs

git clone <your copy of this repo> ~/keystamp     # or copy the folder over with scp
cd ~/keystamp
npm install          # downloads better-sqlite3 for this machine, or builds it
npm test             # uses a throwaway database; should report 0 failed
```

## 2. Create your product(s) and keys

```bash
npm run admin -- product create myapp --name "My App"
```

This creates `keys/myapp/` with the product's **private signing key** and **secret**, and prints
the **public key** to build into your app.

**Back up `keys/` and `data/` somewhere off the machine.** If you lose a product's keys, every
copy of that app you shipped stops being able to verify the server. If you lose `data/`, you lose
every license.

> Already have keys from a dev machine? Copy the whole `keys/` folder over (scp, never email) and
> do **not** run `product create` again for the same app: new keys would not match the app you
> already built.

## 3. Run it as a service

Copy `deploy/keystamp.service` to `/etc/systemd/system/keystamp.service` and set `User=` and
`WorkingDirectory=` for your machine. The important line is `Environment=HOST=127.0.0.1`: the
server then listens on localhost only, and the tunnel below is the only way in. The unit also sets
`KEYSTAMP_TRUST_PROXY=1`, so the server sees each visitor's real address (which the tunnel passes
along) instead of treating everyone as 127.0.0.1 and sharing one rate limit between them.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now keystamp
curl http://127.0.0.1:8787/healthz       # -> ok
```

## 4a. Put it online with Tailscale Funnel (no domain needed)

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

In the Tailscale admin console: **DNS** → enable MagicDNS and HTTPS Certificates, and make sure
Funnel is allowed in **Access controls** (the first `tailscale funnel` run prints a link that does
this for you).

```bash
sudo tailscale funnel --bg 8787
tailscale funnel status          # shows https://<machine>.<tailnet>.ts.net/
```

Test from another network: `curl https://<machine>.<tailnet>.ts.net/healthz` → `ok`.
`tailscale funnel reset` takes it offline instantly.

## 4b. Or with Cloudflare Tunnel (your own domain)

```bash
ARCH=$(dpkg --print-architecture)      # arm64 on a 64-bit Pi, amd64 on most VPSes
curl -fL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$ARCH -o cloudflared
chmod +x cloudflared && sudo mv cloudflared /usr/local/bin/
cloudflared tunnel login
cloudflared tunnel create keystamp
cloudflared tunnel route dns keystamp licenses.YOURDOMAIN.com
```

Copy `deploy/cloudflared-config.example.yml` to `~/.cloudflared/config.yml` and fill in the tunnel ID
(printed by `tunnel create`), your hostname and your home folder. Then:

```bash
sudo cloudflared --config "$HOME/.cloudflared/config.yml" service install   # sudo looks in /root without --config
sudo systemctl enable --now cloudflared
```

## 5. Point your app at it

Use the public HTTPS URL plus your product id and public key. With the JavaScript SDK:

```js
new LicenseClient({ server: 'https://licenses.example.com', product: 'myapp', publicKey: '...' })
```

Other languages: see `docs/PROTOCOL.md`. The signature check is what makes the connection
trustworthy, so certificate pinning is optional extra protection, not a requirement.

## 6. Day-to-day

```bash
npm run admin -- mint --product myapp --plan pro --days 30 --seats 2
npm run admin -- list --product myapp
npm run admin -- ban <key>                 # takes effect at the app's next heartbeat
npm run admin -- machines <key>            # which machines use this key
npm run admin -- release <key> <hwid>      # a customer replaced a PC
npm run admin -- logs --n 100
```

### Rotating a product's secret

`npm run admin -- rotate-secret --product myapp` makes a new secret K and bumps the product's
epoch. Re-seal any blob your app ships (`admin seal`), release a new build, and restart the
server. Older builds stop unlocking sealed content.

### Optional: Windows integrity proof

Only for a Windows `.exe`/`.dll` whose own client code sends the heartbeat proof (see `docs/PROTOCOL.md`).
**None of the Keystamp SDKs can send it**, so measuring an app built with them cuts off all its customers
at their next heartbeat. That is why the command needs `--custom-client`. Run it on every release you ship:

```bash
npm run admin -- measure <your-build.exe> --custom-client --product myapp
npm run admin -- measure --off --product myapp      # turn it off again, no restart needed
```

Heartbeats without a correct proof for that build then fail with `tampered`. If `KEYSTAMP_TEXT_HASH` (or the
old `UNITY_TEXT_HASH`) is set for a single-app install, it overrides `--off`: unset it and restart the server.

This is a speed bump, not proof. The client measures itself and reports the result, so a cracker
who has a valid key and studies the client can make a modified build send the original hash. Use it
to catch casual patching and corrupted installs; don't rely on it to stop a determined attacker.

### Customer portal, Stripe, Polar and key emails (Keystamp Pro)

These come with the Pro add-on (see Keystamp Pro below). The customer portal is served at `https://<your server>/portal` (turn it off with
`KEYSTAMP_PORTAL=0`). To sell with Stripe or Polar, set `KEYSTAMP_STRIPE_WEBHOOK_SECRET` or
`KEYSTAMP_POLAR_WEBHOOK_SECRET` and follow `docs/BILLING.md`, which also explains key emails
(`KEYSTAMP_EMAIL_*`). They go through the same public tunnel as the license API.

### Settings

All settings are environment variables (see `src/config.js`), for example `KEYSTAMP_DB`,
`KEYSTAMP_KEYS`, `KEYSTAMP_HB_INTERVAL`, `KEYSTAMP_RATE_MAX`. `KEYSTAMP_TRUST_PROXY=1` (set in the
service files) makes the server believe `X-Forwarded-For` from tunnels on the same machine
(Tailscale Funnel/Serve in HTTPS mode, cloudflared); direct connections always use their own
address. Don't use it with `tailscale funnel --tcp`, which passes the header through unchanged.

IP addresses in the event log are erased after 30 days (the events themselves stay).
Change that with `KEYSTAMP_IP_RETENTION_DAYS`, or set it to `0` to keep them.

Routine check-ins (heartbeats) are deleted from the event log after 90 days; logins, refusals, bans and
admin actions stay. Change that with `KEYSTAMP_HEARTBEAT_RETENTION_DAYS`, or set it to `0` to keep them.

One internet address can start at most 3 new free trials per app in 24 hours, so nobody can take
endless trials by faking machine IDs. Change it with `KEYSTAMP_TRIALS_PER_IP_PER_DAY` (`0` turns it off).
The cap only works when the server can see real addresses, so it needs `KEYSTAMP_TRUST_PROXY=1` behind a tunnel.

---

## Web admin panel

```bash
npm run web          # 127.0.0.1:8788; first visit asks for keys/admin_token.txt, then you set a password (2FA optional in Settings)
```

The panel binds to **localhost only. Never put it on a public tunnel.** Reach it privately:

- over your tailnet: `tailscale serve --bg 8788` (only your own devices can see it), or
- an SSH tunnel: `ssh -L 8788:localhost:8788 you@server`, then open `http://localhost:8788`.

To keep it running, install `deploy/keystamp-web.service` the same way as the server.

**Lockdown** (Settings > Server) refuses every login and heartbeat on the server at once.
`npm run admin -- product lock <id>` does the same for one product.

## HTTP admin API (optional)

Set `KEYSTAMP_ADMIN_API=1` on the server to let your store or backend mint and manage keys over
HTTPS with the admin token. It is reachable wherever the license server is, so keep the token
secret and rotate it from the web panel if it leaks. Endpoints are listed in [docs/ADMIN.md](docs/ADMIN.md).

## Hardening checklist

- Keep the OS updated (`sudo apt update && sudo apt full-upgrade`).
- Back up `keys/` and `data/` on a schedule.
- The per-IP rate limit needs `KEYSTAMP_TRUST_PROXY=1` behind a tunnel (see Settings); correctness still comes from signatures and
  one-time challenges, not the limiter.

## Keystamp Pro

Stripe and Polar billing (payments turn into keys), key emails, the customer portal, the
Customers page, the Sales page and alerts are part of Keystamp Pro. Their code is not in
this download: Pro buyers get a separate **Pro add-on** folder together with a signed license line
(`KSPRO1.…`).

1. Put the add-on folder at `pro/` inside your Keystamp folder (or set `KEYSTAMP_PRO_DIR` to
   where it is), then restart the license server and the web admin.
2. Paste the license into **Settings > Keystamp Pro**, or save it to a file that
   `KEYSTAMP_PRO_LICENSE` points to.

The license is checked on your own server with a public key built into Keystamp; nothing is sent
anywhere. Pro doesn't switch off. Your license covers every Pro version released during its year of
updates, and those keep working for good. Later versions need a renewal, so if you don't renew, stay
on the version you have. Settings > Keystamp Pro shows whether the
add-on is installed.
