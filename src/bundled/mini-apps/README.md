# Mini apps

Runs small interactive pages that agents and teammates post in messages, such as a calculator with sliders.

## Getting started

1. A code block marked `mini-app` is a mini app. When one of your own agents posted it, it starts by itself a moment after any of it comes into view. Anyone else's appears as a cover with the page's title and a **Run** button, and nothing runs until you choose it.
2. The mini app runs in the message. It has no internet and can't reach Buzz, your files, clipboard, camera or microphone.
3. Point at it, touch it or press Tab, and **Open large**, **Stop** and **…** appear on its lower edge.
4. **Open large** shows the running app over Buzz. Close it with X, Escape or a click beside it, and it goes on in the message where it was. If it ends by itself meanwhile, the view stays and says why until you close it.
5. **…** has **Open in separate window** and **View code**. **Put back** in that window, or **Bring back** in the message, returns the app. In a message the code opens over Buzz, and the app goes on.
6. **Stop**, or closing the separate window, ends it, even when it has stopped responding.

Everything inside the frame in a message, and everything below the bar in the large view and in the window, comes from the app, even if it looks like Buzz. The buttons on the frame's lower edge and the bar are Buzz's. The bar says who the app is from.

A mini app also ends when its message is deleted or edited, you leave the channel, you turn this plugin off or Buzz closes. Up to three run at once, each sealed off from the others too, with at most 768 MB of memory and one processor core each.

Buzz also ends an app that you never used after two minutes out of view, and when another app needs room, the one that has been out of view longest. It keeps its last picture, and one from your own agent starts again from the beginning when you come back. An app that you clicked, typed in or started with **Run** goes last, and only after ten minutes out of view. An app that you can see, or that is open large or in a window, never makes room. If none can, the next app shows **Run**, which works once you stop one.

When two or more apps are in view, each draws at most about 15 times a second and gets at most half a processor core. So does one out of view. The one you point at or type in runs at full speed.

Fewer apps run when the computer has little memory to spare: 768 MB for the first one and up to 256 MB for each one more, so about 1.3 GB for three. An app that hasn't started after 20 seconds shows **Run**. After **Stop**, closing its window or a crash, an app starts again only with **Run**, also when its message was edited meanwhile.

Press Shift+Escape to move the keyboard out of an app in a message. In the large view, Escape closes it, so an app there never gets that key.

Mini apps run in the Linux desktop app so far, on systems with systemd and Bubblewrap. Buzz checks the box each time. Elsewhere, and where the box can't be closed, the message says so in a line and nothing runs. The code is under **…**.

## Writing one

Post a fenced code block marked `mini-app` with one HTML page, up to 64 KB. Put all script and style in the page: it can't load anything. `data:` and `blob:` images and `data:` fonts work. `eval`, storage, workers, frames, forms, links, dialogs, tooltips, dragging, date and color pickers and copying from script don't. A `<select>` can have up to 200 choices.

Give it a `<title>`, which the message shows. Plain HTML already follows Buzz's look in light and dark. For your own styles use the MCP Apps variables, such as `--color-background-primary`, `--color-text-primary`, `--color-text-secondary` and `--color-border-primary`. In a message the page gets the message's width, usually 240 to 704 pixels and more with wide or compact messages, and its own height between 160 and 640 pixels; a longer page scrolls. Open large it gets up to 1520 by 920 pixels, so let the layout grow, or center it. Keep the bottom right corner free of controls: Buzz's own buttons cover its lowest 26 pixels.

A page may also speak MCP Apps (2026-01-26) to its parent: `ui/initialize` answers with the theme and variables, and `ui/notifications/size-changed` asks for a height. When Buzz's look changes it sends `ui/notifications/host-context-changed`. Every other request is refused.

## How it is built

The page runs in a sandbox of its own (`src-tauri/src/mini_app`), never in Buzz's page. It draws into memory that it shares with Buzz and with no other app, and Buzz's page copies those pictures onto a canvas. Pointer, keys and pastes go back as short lines of text that Buzz checks. Security limits and the reasons for them are in the comments there; the attack pages are in `tests/fixtures/mini-apps`.
