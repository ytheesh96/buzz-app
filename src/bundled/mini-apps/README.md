# Mini apps

Runs small interactive pages that agents and teammates post in messages, such as a calculator with sliders.

## Getting started

1. When a message has a code block marked `mini-app`, it appears with a **Run** button. Nothing runs until you choose it.
2. The mini app opens in its own window. It has no internet and can't reach Buzz, your files, clipboard, camera or microphone.
3. Choose **Stop** in the message or in the window to end it, even when it has stopped responding.

A mini app also ends when its message is deleted, you leave the channel, you turn this plugin off or Buzz closes. One runs at a time, with at most 768 MB of memory and one processor core.

Mini apps run in the Linux desktop app so far, on Wayland desktops with systemd and Bubblewrap. Buzz checks the box each time. Elsewhere, and where the box can't be closed, the message shows the page's code and no **Run**.

## Writing one

Post a fenced code block marked `mini-app` with one HTML page, up to 64 KB. Put all script and style in the page: it can't load anything. `data:` and `blob:` images and `data:` fonts work. `eval`, storage, workers, frames, forms, links, dialogs, tooltips, dragging, date and color pickers and copying from script don't. A `<select>` can have up to 200 choices.

Give it a `<title>`, which the message shows. Plain HTML already follows Buzz's look in light and dark. For your own styles use the MCP Apps variables, such as `--color-background-primary`, `--color-text-primary`, `--color-text-secondary` and `--color-border-primary`. The window fits the page's height.

A page may also speak MCP Apps (2026-01-26) to its parent: `ui/initialize` answers with the theme and variables, and `ui/notifications/size-changed` asks for a height. Every other request is refused.
