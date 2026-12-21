'use strict';
// The address a request really came from, for rate limits, lockouts and the event log.
//
// Tunnels that run on the same machine (Tailscale Serve and Funnel in their normal HTTPS mode,
// cloudflared) connect to us from loopback and put the visitor's address in X-Forwarded-For.
// Tailscale overwrites that header and Cloudflare appends to it, so the RIGHT-most entry is the
// one the tunnel wrote. Anything to its left came from the visitor and can be made up.
//
// The header is only believed when the connection itself comes from this machine (a tunnel).
// A direct connection from anywhere else always uses its own socket address, so with
// KEYSTAMP_TRUST_PROXY=1 nobody on the network can claim a fake address by sending the header.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function clientIp(req, trustProxy) {
  const peer = (req.socket && req.socket.remoteAddress) || '';
  if (trustProxy && LOOPBACK.has(peer)) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff.at(-1);
  }
  return peer;
}

module.exports = { clientIp, LOOPBACK };
