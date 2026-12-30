# pi-deltachat

One Pi extension that replaces `agent-comms` for persistent named agents over real Delta Chat profiles.

A named agent owns one Delta Chat profile, one workspace, one active Pi session and one local Core child over private stdio. People use stock Delta Chat on Android or desktop; no special app, envelope, agent-only chat format or model-specific prompt syntax is required.

Status: implementation in progress. See `docs/` for compatibility evidence, probes, operator guide and cutover inventory.

## Install (development)

```bash
npm install
npx tsc --noEmit
npm test
pi install /path/to/pi-deltachat
pi --dc-profile theory
```

With no `--dc-profile`, the extension is inert: no Core process, credentials, tools or prompt instructions.
