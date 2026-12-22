# Mini apps

Runs small interactive pages that agents and teammates post in messages, such as a calculator with sliders.

## Getting started

1. A code block marked `mini-app` is a mini app. When one of your own agents posted it, it starts by itself a moment after it comes into view. Anyone else's appears as a cover with the page's title and a **Run** button, and nothing runs until you choose it.
2. The mini app runs in the message. It has no internet and can't reach Buzz, your files, clipboard, camera or microphone. Below it are **View code**, **Stop** and **Open in a window**.
3. **Open in a window** moves the running app to a floating window, and **Put back** or **Bring back** returns it. The bar at the top of that window is Buzz's and says who the app is from. Whatever is below the bar comes from the app, even if it looks like Buzz.
4. **Stop**, or closing the window, ends it, even when it has stopped responding.

A mini app also ends when its message is deleted or edited, you leave the channel, you turn this plugin off or Buzz closes. One runs at a time, with at most 768 MB of memory and one processor core.

An app that started by itself makes room for the next one once it is out of view, keeps its last picture, and starts again when you come back. One that you clicked, typed or scrolled in, or that is in a window, keeps running until you stop it or run another, and until then other apps show **Run**. They also do when the computer has less than 1 GB of memory to spare. After **Stop**, closing its window or a crash, an app starts again only with **Run**.

Press Shift+Escape to move the keyboard out of an app.

Mini apps run in the Linux desktop app so far, on systems with systemd and Bubblewrap. Buzz checks the box each time. Elsewhere, and where the box can't be closed, the message shows the page's code and nothing runs.

## Writing one

Post a fenced code block marked `mini-app` with one HTML page, up to 64 KB. Put all script and style in the page: it can't load anything. `data:` and `blob:` images and `data:` fonts work. `eval`, storage, workers, frames, forms, links, dialogs, tooltips, dragging, date and color pickers and copying from script don't. A `<select>` can have up to 200 choices.

Give it a `<title>`, which the message shows. Plain HTML already follows Buzz's look in light and dark. For your own styles use the MCP Apps variables, such as `--color-background-primary`, `--color-text-primary`, `--color-text-secondary` and `--color-border-primary`. The page gets the message's width, from 320 to 690 pixels, and its own height between 160 and 640 pixels; a longer page scrolls.

A page may also speak MCP Apps (2026-01-26) to its parent: `ui/initialize` answers with the theme and variables, and `ui/notifications/size-changed` asks for a height. When Buzz's look changes it sends `ui/notifications/host-context-changed`. Every other request is refused.

## How it is built

The page runs in a sandbox of its own (`src-tauri/src/mini_app`), never in Buzz's page. It draws into shared memory, and Buzz's page copies those pictures onto a canvas. Pointer, keys and pastes go back as short lines of text that Buzz checks. Security limits and the reasons for them are in the comments there; the attack pages are in `tests/fixtures/mini-apps`.
