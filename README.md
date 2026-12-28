# Shutdown Notifier

Watches the shutdown schedule of a systemd host and reports to a webhook, to an MQTT broker
or to both when a shutdown is scheduled (`shutdown -h +10`, `shutdown -r 22:00`), shortly
before it happens, and when it is cancelled (`shutdown -c`).

The notification is a **JSON body you write yourself**, in a template file with placeholders
for the data of the event. The template language is
[js-template-engine](https://github.com/stefgo/js-template-engine), the one the webhooks of the
[Keepalived Status Monitor](https://github.com/stefgo/keepalived-status-monitor) use.

## How it works

systemd-logind keeps a scheduled shutdown in `/run/systemd/shutdown/scheduled` and removes
the file when the shutdown is cancelled. The notifier watches that file:

| Event | Level | When |
| :---- | :---- | :--- |
| `shutdown.scheduled` | `warning` | A shutdown was scheduled or moved. Also reported at start-up when one is already scheduled. |
| `shutdown.reminder` | `info` | `SHUTDOWN_REMEMBER_TIME` before the shutdown. Left out when the shutdown is closer than that. |
| `shutdown.cancelled` | `info` | The schedule was removed. |

A change is read once it has settled for `SHUTDOWN_NOTIFY_DELAY`, and reported only when
the time or the mode differs from what was reported last.

## Quick start

```yaml
services:
  shutdown-notifier:
    image: ghcr.io/stefgo/shutdown-notifier:latest
    restart: unless-stopped
    stop_grace_period: 30s
    environment:
      - TZ=Europe/Berlin
      - SHUTDOWN_HTTP_URL=https://hooks.example.net/shutdown
      - SHUTDOWN_HOSTNAME=zeus
    volumes:
      - /run/systemd/shutdown:/run/systemd/shutdown:ro
      # A template of your own, in place of the one the image ships:
      # - ./config/template.json:/config/template.json:ro
```

The image ships [config/template.json](config/template.json), a flat JSON object with
everything the event carries, written for no target in particular. For a target that expects
a body of its own, mount a template over `/config/template.json` — [samples/](samples/) holds
some to start from.

The complete [compose.yaml](compose.yaml) builds the image from this repository and reads
every setting from the environment, so the URL can live in a `.env` file next to it. Building
needs `NPM_TOKEN` in the environment, see [Development](#development).

| Tag | Is |
| :-- | :- |
| `latest`, `1.2.3`, `1.2` | A release. |
| `1.3.0-beta.1` | A beta, released from `dev`. It moves neither `latest` nor `1.3`. |
| `main` | The state of `main`, rebuilt on every push. |
| `dev` | The state of `dev`, for trying out what is not released yet. |

The images are built for `linux/amd64` and `linux/arm64`. The container does not run as root
(user 65532) and needs neither capabilities nor a writable file system; [compose.yaml](compose.yaml)
shows how to take both away. A template you mount has to be readable for everyone: `chmod 644`.

## Configuration

| Variable | Default | Meaning |
| :------- | :------ | :------ |
| `SHUTDOWN_HTTP_URL` | – | Where the notification is posted. Without it nothing is posted. Placeholders work, as text. |
| `SHUTDOWN_HTTP_HEADERS` | – | Further request headers as a JSON object, e.g. `{"X-Gotify-Key": "<token>"}`. Placeholders work in the values, as text. |
| `SHUTDOWN_HTTP_TIMEOUT` | `10` | Seconds one attempt may take. |
| `SHUTDOWN_HTTP_TEMPLATE_FILE` | `/config/template.json` | The body template. |
| `SHUTDOWN_MQTT_URL` | – | The broker the events are published to: `mqtt://host[:1883]` or, with TLS, `mqtts://host[:8883]`. Without it nothing is published. See [MQTT](#mqtt). |
| `SHUTDOWN_MQTT_TOPIC` | `shutdown-notifier/{{host.name}}` | The topic. Placeholders work, as text. |
| `SHUTDOWN_MQTT_USERNAME`, `SHUTDOWN_MQTT_PASSWORD` | – | What the broker is logged in to with. |
| `SHUTDOWN_MQTT_CLIENT_ID` | `shutdown-notifier-<host.name>` | The client id. |
| `SHUTDOWN_MQTT_QOS` | `1` | `1` waits for the broker to acknowledge the message, `0` does not. |
| `SHUTDOWN_MQTT_RETAIN` | `false` | `true` has the broker keep the last message for whoever subscribes later. |
| `SHUTDOWN_MQTT_TIMEOUT` | `10` | Seconds one attempt may take, from connecting to the acknowledgement. |
| `SHUTDOWN_MQTT_TEMPLATE_FILE` | – | The template of the MQTT payload. Required with `SHUTDOWN_MQTT_URL`; it may name the same file as `SHUTDOWN_HTTP_TEMPLATE_FILE`. |
| `SHUTDOWN_HOSTNAME` | hostname of the process | What a template reads as `host.name`. Set it in a container, where the hostname is the container's. |
| `SHUTDOWN_NOTIFY_DELAY` | `3` | Seconds a change has to settle before it is read. |
| `SHUTDOWN_REMEMBER_TIME` | `300` | Seconds before the shutdown at which the reminder is sent. `0` sends none. |
| `SHUTDOWN_POLL_INTERVAL` | `60` | Seconds between two readings of the schedule without a change having been seen — a safety net below the file watch. `0` turns it off. |
| `SHUTDOWN_MONITOR_PATH` | `/run/systemd/shutdown` | The directory that is watched. |
| `SHUTDOWN_MONITOR_FILE` | `scheduled` | The file in it that holds the schedule. |
| `SHUTDOWN_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `TZ` | – | The time zone of `event.scheduledAtLocal` and `event.occurredAtLocal`. |

The templates, the URLs, the headers and the topic are checked at start-up. A broken one ends
the process with a message that says where the mistake is, instead of failing on the first
event. With neither `SHUTDOWN_HTTP_URL` nor `SHUTDOWN_MQTT_URL` the events are logged and
nothing is sent.

## Delivery

- `POST` with `Content-Type: application/json` and the headers you configured.
- Per attempt the timeout applies. When nothing answers, or the target answers 5xx, 404,
  408 or 429, the delivery is tried again after 1, 5, 15 and 30 s and then every minute --
  until the shutdown is there, for a cancellation for 24 h, or until a newer event takes its
  place. Any other answer is final.
- A 404 is tried again because a target that is starting up may not know its address yet, as
  Home Assistant after a restart. A wrong URL gives the same answer: it is logged after the
  first attempt, and `--test` shows it right away.
- A redirect is a failure too and not followed: most of them would lose the body on the way.
  Set the URL it redirects to; `--test` shows it.
- A target that takes a notification but answers too late gets it again. `event.id` is the
  same in every attempt.
- What arrives late reads as it did when the event happened: `event.remaining` counts from
  then, `event.scheduledAt` is right at any time.
- Events are sent in the order they happened.
- A failure is logged with its reason, never with the URL or the headers.
- On `SIGTERM` an undelivered notification gets one last attempt before the process ends. Give
  the container the time for it, `stop_grace_period: 30s`: Docker's own 10 s are no more than
  one attempt may take. Nothing is kept on disk -- after a restart a schedule that still
  stands is reported again, a cancellation is not.

## MQTT

With `SHUTDOWN_MQTT_URL` every event is published to a broker as well — next to the webhook,
or instead of it. The two do not wait for each other.

```yaml
    environment:
      - SHUTDOWN_MQTT_URL=mqtt://broker.example.net
      - SHUTDOWN_MQTT_TEMPLATE_FILE=/config/template.json
      - SHUTDOWN_MQTT_USERNAME=notifier
      - SHUTDOWN_MQTT_PASSWORD=<password>
      - SHUTDOWN_MQTT_RETAIN=true
```

- The payload is the template `SHUTDOWN_MQTT_TEMPLATE_FILE` names, rendered as JSON. It is
  written like the body template, and `/config/template.json`, the one the image ships, does
  for both. A template that is a single text, such as `"{{event.kind}}"`, is published as
  that text, without quotes.
- The topic takes placeholders: `shutdown/{{host.name}}/{{event.kind}}` gives every event a
  topic of its own. A topic that comes out empty or with `+` or `#` in it is not published to.
- With `SHUTDOWN_MQTT_RETAIN=true` and one topic per host, the topic always holds what was
  reported last: a subscriber that connects later still learns of a scheduled shutdown.
  The broker hands that message to every subscriber again each time it subscribes, after a
  restart of the broker as well. A subscriber that turns every message into a notification,
  such as a log or a chat, shows an old event as a new one, so leave retain off for such a
  subscriber. To remove a retained message, publish an empty one with the retain flag to its
  topic: `mosquitto_pub -t '<topic>' -r -n`.
- A retained message outlives the shutdown it announces. When the notifier starts and nothing
  is scheduled, it removes it with such an empty message; with a topic per event, an event also
  removes those it makes untrue, and one whose replacement never reached the broker. Three things
  to know:
    - Until the notifier runs again the old message stays, also while the host is off. Compare
      `event.scheduledAt` with the clock where that matters.
    - Whoever is subscribed at that moment receives the empty message.
    - Use a topic of its own: on a shared one the message of somebody else would go as well.
      A topic that differs from event to event, as with `{{event.id}}`, is never cleared.
- The notifier speaks MQTT 3.1.1 over TCP or TLS and connects for each message: connect,
  publish, disconnect. There is no MQTT over WebSocket and no QoS 2.
- `mqtts://` checks the broker's certificate and sends the host name from the URL, so a broker
  or a proxy with several certificates picks the right one. For one signed by a CA of your own, hand Node
  the CA with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. The file has to be readable for everyone
  (`chmod 644`): Node only warns about one it cannot read, and the connection fails later.
- When the broker cannot be reached, does not answer in time or says it is unavailable, the
  message is tried again just like the webhook, see [Delivery](#delivery). A refused login is
  not tried again.
- Messages are published in the order the events happened. A failure is logged with its
  reason, never with the URL or the credentials.

## Trying a template

`--test` renders a sample event, prints the body and — when `SHUTDOWN_HTTP_URL` is set —
sends it once, without retries. With `SHUTDOWN_MQTT_URL` it prints the MQTT payload too and
publishes it once. It takes the event to render: `scheduled` (the default), `reminder` or
`cancelled`.

```sh
# From the source tree
SHUTDOWN_HTTP_TEMPLATE_FILE=config/template.json npm start -- --test reminder

# With the image
docker compose run --rm shutdown-notifier dist/index.js --test cancelled
```

The exit code is 1 when the target or the broker did not accept the delivery.

## Templates

A template is **valid JSON** with `{{…}}` placeholders in its strings. It is filled in on the
parsed JSON, never as text, so a quote or a brace in an event's data cannot break the body.

| Written as | Becomes |
| :--------- | :------ |
| `"{{event.secondsUntil}}"` — a string that is only one placeholder | The value **with its type**: a number stays a number, a missing value `null`. |
| `"{{host.name}} goes down at {{event.scheduledAtLocal}}"` — a placeholder inside text | Text. A missing value is empty, an object is written as JSON. |
| `{{event.wallMessage \| default("no reason given")}}` | The fallback when the value is missing, `null` or empty. The fallback is a JSON value (`"text"`, `0`, `null`) or text in single quotes (`'text'`). More [filters](#filters) below. |
| `{ "{{event.kind}}": … }` | Placeholders work in keys too, as text. |

A path must start with `event` or `host`; anything else is refused at start-up, as is a
template that is not valid JSON.

### What a template can read

| Placeholder | Content |
| :---------- | :------ |
| `event.kind` | `shutdown.scheduled`, `shutdown.reminder` or `shutdown.cancelled` |
| `event.level` | `warning` for a scheduled shutdown, `info` for a reminder and a cancellation |
| `event.title` | A short heading: `Shutdown scheduled`, `Reminder: scheduled shutdown`, `Scheduled shutdown cancelled` |
| `event.message` | One sentence, e.g. `Shutdown (poweroff) in 5 min, at 5 Oct 2026, 22:30:00 CEST` |
| `event.mode` | `poweroff`, `reboot`, `halt`, …; `null` for a cancellation |
| `event.scheduledAt` | When the shutdown happens (ISO 8601, UTC); `null` for a cancellation |
| `event.scheduledAtLocal` | The same in the time zone of `TZ`, e.g. `5 Oct 2026, 22:30:00 CEST`; `null` for a cancellation |
| `event.occurredAt` | When the event was noticed (ISO 8601, UTC) |
| `event.occurredAtLocal` | The same in the time zone of `TZ` |
| `event.secondsUntil` | Seconds from the event to the shutdown; `null` for a cancellation |
| `event.remaining` | The same in words: `45 s`, `5 min`, `1 h 30 min`; `null` for a cancellation |
| `event.wallMessage` | The message given to `shutdown`, if any; else `null` |
| `event.id` | Unique id of the event |
| `host.name` | `SHUTDOWN_HOSTNAME`, else the hostname of the process |

### Filters

Filters follow the path, separated by `|`, and run left to right. They work everywhere a
placeholder does, URL and headers included.

| Filter | Does |
| :----- | :--- |
| `default(<value>)` | The value when the one before is missing, `null` or empty |
| `join(", ")` | An array as text, its items separated by the given text (`", "` when left out) |
| `map("field")` | From an array of objects, the one field of each |
| `upper`, `lower` | Text in upper or lower case |
| `truncate(12)` | The first characters of a text, cut without an ellipsis. The number is required and at least 1. |

```text
{{event.mode | upper}}                              → POWEROFF
{{event.wallMessage | default('–') | truncate(80)}} → Maintenance
{{event.id | truncate(8)}}                          → 3f2a9c1e
```

A filter handed a value it cannot work on passes it on unchanged. An unknown filter is
refused at start-up. `join` and `map` are part of the language, but a shutdown event carries
no arrays for them to work on.

### Conditions and loops

For what a single placeholder cannot say, a template uses **directives**: JSON objects with a
key starting with `$`. They borrow their names from [JSON-e](https://json-e.js.org/), and
like everything else they work on the parsed JSON, so they cannot break it either.

**`$if`** — takes `then` when the condition holds, else `else`:

```json
{
    "color": { "$if": "event.kind == 'shutdown.cancelled'", "then": 8190976, "else": 16760576 }
}
```

A branch that is left out drops what the directive stands for: the key in an object, the
item in an array (`null` for a whole template). The condition is one of

| Condition | Holds when |
| :-------- | :--------- |
| `path` | the value is there and not `null`, `""`, `false`, `0` or an empty array |
| `!path` | it is not |
| `path == 'reboot'`, `path != 'reboot'` | the value is, or is not, equal to the one given — as a JSON value (`"reboot"`, `600`, `true`, `null`) or text in single quotes. `600` and `'600'` are not equal. |

There is nothing beyond these: no `and`, no `or`, no arithmetic. Two conditions are two
nested `$if`s.

**`$map`** — one item per element of an array, rendered with `each(name)`, in which `name` is
the element; `each(name, index)` adds its position, counted from 0. Anything but an array
gives `[]`.

**`$join`** — renders what it holds and joins the resulting array into text, separated by
`with` (nothing when left out). That is how several optional lines become one message:

```json
{
    "message": {
        "$join": [
            "{{event.message}}",
            { "$if": "event.wallMessage", "then": "Reason: {{event.wallMessage}}" }
        ],
        "with": "\n"
    }
}
```

- An object holding a directive may hold only that directive's own keys (`then`/`else`,
  `each(…)`, `with`); two directives in one object are refused.
- Directives nest at most 8 deep.
- A key that has to reach the target starting with `$if`, `$map` or `$join` is written with a
  second `$`: `"$$if"` is sent as `"$if"`. Other `$` keys, such as `$schema`, are sent as
  written.

## Examples

**[Log Notifier](https://github.com/stefgo/ha-log-notifier) for Home Assistant** —
[samples/ha-lognotifier/template.json](samples/ha-lognotifier/template.json).
`SHUTDOWN_HTTP_URL=https://<ha>/api/lognotifier/ingest/<channel token>`. Log Notifier reads
the notifier's levels as its own and renders `content` as Markdown. Without the grid of
fields below the text, it comes down to:

```json
{
    "level": "{{event.level}}",
    "title": "{{host.name}}: {{event.title}}",
    "content": {
        "$join": ["{{event.message}}", { "$if": "event.wallMessage", "then": "> {{event.wallMessage}}" }],
        "with": "\n\n"
    },
    "source": "shutdown-notifier",
    "tags": ["shutdown", "{{event.kind}}"],
    "timestamp": "{{event.occurredAt}}"
}
```

**Discord** — [samples/discord/template.json](samples/discord/template.json).

**Slack / Mattermost incoming webhook**

```json
{
    "text": ":warning: *{{host.name}}* — {{event.message}}"
}
```

**Gotify** — `SHUTDOWN_HTTP_URL=https://gotify.example.com/message`,
`SHUTDOWN_HTTP_HEADERS={"X-Gotify-Key": "<app token>"}`

```json
{
    "title": "{{host.name}}: {{event.title}}",
    "message": "{{event.message}}",
    "priority": { "$if": "event.kind == 'shutdown.cancelled'", "then": 4, "else": 8 }
}
```

**Your own endpoint**, with everything the event carries — the template the image ships:
[config/template.json](config/template.json).

```json
{
    "source": "shutdown-notifier",
    "id": "{{event.id}}",
    "host": "{{host.name}}",
    "kind": "{{event.kind}}",
    "level": "{{event.level}}",
    "title": "{{event.title}}",
    "message": "{{event.message}}",
    "mode": "{{event.mode}}",
    "scheduledAt": "{{event.scheduledAt}}",
    "secondsUntil": "{{event.secondsUntil}}",
    "wallMessage": "{{event.wallMessage}}",
    "timestamp": "{{event.occurredAt}}"
}
```

## Development

The template engine comes from GitHub Packages, which wants a token even for a public
package. `NPM_TOKEN` has to hold one that may read packages — for `npm install` and for
`docker compose build` alike:

```sh
export NPM_TOKEN=$(gh auth token)   # or a personal access token with read:packages

npm install
npm test          # vitest
npm run typecheck
npm run build     # dist/

# Run against a directory of your own instead of /run/systemd/shutdown
SHUTDOWN_MONITOR_PATH=/tmp/shutdown SHUTDOWN_HTTP_TEMPLATE_FILE=config/template.json npm start
```

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/);
`npm install` activates the hook that checks them. A breaking change is marked with a
`BREAKING CHANGE:` footer, not with `!`.

### Releases

A release is started by hand with the *Create Release* workflow: on `main` for a release, on
`dev` for a beta. The version comes from the commit types (`feat:` raises the minor position,
`fix:` the patch position) or from the step chosen at the start. Its dry run, which is the
default, shows the version and the complete notes and changes nothing.

Every release is described by hand in [.release/next.md](.release/next.md): what is new and
what an upgrade needs. The text is placed above the generated list of commits, and a release
without it is refused. A beta keeps the text, the release from `main` empties the file again.

`dev` is merged into `main` with its history, not squashed or rebased -- the workflow finds a
version through the tags a branch contains, and refuses a release whose beta it cannot find.

### Workflows

| Workflow | File | Does |
| :------- | :--- | :--- |
| Check Code | [ci.yml](.github/workflows/ci.yml) | Build, tests and typecheck, on every branch and pull request. |
| Build Images | [build.yml](.github/workflows/build.yml) | Builds the image on a push to `main` or `dev` and for a release tag, starts it, and tags it only when it delivered a shutdown and its cancellation. |
| Create Release | [release.yml](.github/workflows/release.yml) | Started by hand on `main` (a release) or `dev` (a beta): takes the version from the commits since the last tag or from the step chosen, writes `CHANGELOG.md`, tags, and has the image built. The workflow itself is shared, see [release-workflows](https://github.com/stefgo/release-workflows). |
| Prune Registry | [cleanup-packages.yml](.github/workflows/cleanup-packages.yml) | Nightly: removes old `sha-*` images and what a failed build left behind. |

Dependency updates come from the shared Renovate runner in
[renovate-config](https://github.com/stefgo/renovate-config) (config: [.github/renovate.json5](.github/renovate.json5)), as pull requests against `dev`.

The template language is not part of this repository: it is
[`@stefgo/js-template-engine`](https://github.com/stefgo/js-template-engine), and a change to
the language belongs there. [src/template.ts](src/template.ts) only names the roots a path may
start with.

## License

MIT, see [LICENSE](LICENSE).
