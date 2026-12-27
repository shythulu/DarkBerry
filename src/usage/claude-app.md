This themes Claude Code sessions in the Claude app. For Claude Code in a terminal, use the
[Claude Code](../claude-code) port instead: the app does not draw terminal themes, and the
terminal does not draw this one.

In the desktop app:

1. Click **+** next to the prompt box, then **Plugins** > **Add marketplace**, and enter
   `shythulu/DarkBerry`.
2. Choose **Add plugin** and pick a flavour, such as `darkberry-mire`.

Or from a terminal session of Claude Code:

```
/plugin install darkberry-mire --marketplace shythulu/DarkBerry
```

There are three mods per edition: Fen, Mire and Blackwater. Each carries Wisp, the light
flavour, as its light half, so the app shows Wisp in light mode and the flavour you picked
in dark mode. The tints install the same way, as `cloudberry-mire` and so on. Keep one
installed at a time; with two, the last to load wins.

Checked with Claude Code 2.1.358. A mod runs code in your session: this one sets the theme
when a session starts and does nothing else, and each flavour's `hooks/register.js` is all of
it.

The app keeps the hue of each accent and sets its lightness itself, so accents can differ
slightly from the palette. Permission prompts keep the app's own look.
