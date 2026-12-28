<!--
The hand-written part of the next release: what is new, why it matters, and
what an upgrade needs. It is placed above the list of commits in the GitHub
release and in CHANGELOG.md.

Write below this comment. Use "###" for headings -- "##" is the level of the
version itself. A release with nothing written here is refused. A beta from
dev keeps the text; the stable release from main empties this file again.

Nothing inside an HTML comment is published.
-->

### Notifications outlast an outage

A notification was given up after three attempts, some six seconds in: a broker or a webhook
that was just restarting cost it for good. It is now tried until the shutdown is there, a
cancellation for 24 hours, or until a newer event takes its place. A target that takes a
notification but answers too late may get it twice, with the same `event.id`.

This covers a target that answers "404 Not Found" while it starts up, as Home Assistant does until
all integrations are loaded. A wrong URL is therefore tried again as well: look for
`Notification failed, trying again` in the log, or check it with `--test`.

When the container stops, what is undelivered gets one last attempt. Set
`stop_grace_period: 30s` in your compose file to leave time for it.

### The message given to `shutdown` is readable

`event.wallMessage` carried the text the way systemd escapes it, such as
`Back\x20at\x209`. It is now the text that was typed, umlauts and quotes included.

### Retained messages do not outlive the shutdown

With `SHUTDOWN_MQTT_RETAIN=true` the broker kept saying "Shutdown scheduled" after the host had
long been back. The notifier now removes the message when it starts and nothing is scheduled.
With a topic per event it also removes a schedule that has changed while the broker was away.
**Subscribers to that topic receive an empty message then**, and a topic shared with other
senders should not be used with retain.

### Redirects and TLS

**Check your webhook URL if it redirects.** A redirect is now an error instead of being followed.
With 301 and 302 the notification arrived empty and was still logged as sent; 307 and 308 did
work and need the final URL now. `--test` shows where the target redirects to.

`mqtts://` now sends the host name, which brokers and proxies with several certificates need.

### A current base, and no root

The image runs on Node 26 on Debian 13. The previous base was stuck at Node 22.22.0 and
received no security updates any more.

**Before you upgrade:** the container no longer runs as root. A template you mount over
`/config/template.json` has to be readable for everyone (`chmod 644`), or the notifier does not
start. The same goes for a CA file named in `NODE_EXTRA_CA_CERTS`: without it `mqtts://` fails. `compose.yaml` shows how to run it read-only and without capabilities.

### Releases

Releases are now produced by the release workflow all stefgo projects share. A version can be
tried as a beta from `dev` before it is released, and every release is described here by hand,
above the list of commits.
