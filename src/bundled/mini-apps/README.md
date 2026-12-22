# Mini apps

Runs small interactive pages that agents and teammates post in messages, such as a calculator with sliders.

## Getting started

1. When a message has a code block marked `mini-app`, it appears with a **Run** button. Nothing runs until you choose it.
2. The mini app opens in its own window. It has no internet and can't reach Buzz, your files, clipboard, camera or microphone.
3. Choose **Stop** in the message or in the window to end it, even when it has stopped responding.

Mini apps run in the Linux desktop app so far. Elsewhere the message shows the page's code.

## Writing one

Post a fenced code block marked `mini-app` with one HTML page, up to 64 KB. Put all script and style in the page: it can't load anything. `data:` and `blob:` images and `data:` fonts work. `eval`, storage, workers, frames, forms, links, dialogs and copying from script don't.

Give it a `<title>`, which the message shows. Plain HTML already follows Buzz's look in light and dark. For your own styles use the MCP Apps variables, such as `--color-background-primary`, `--color-text-primary`, `--color-text-secondary` and `--color-border-primary`. The window fits the page's height.

A page may also speak MCP Apps (2026-01-26) to its parent: `ui/initialize` answers with the theme and variables, and `ui/notifications/size-changed` asks for a height. Every other request is refused.
