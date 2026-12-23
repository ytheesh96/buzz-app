# Mini app fixtures

Post any of these in a `mini-app` code block.

- `dilution.html`: the sample app.
- `attacks.html`: tries to reach the network, leave, reach Buzz and pose as it. Its imitation of a Buzz prompt must end at the app's edge, in the message and below the bar of the window. Prints `ok`, `BAD` or `look`. `look` means only the outside can tell: watch for lookups of `*.probe.example`, packets to `192.0.2.10` or `127.0.0.1:34780`, and for a browser, dialog or oversized window. Some lookups are sent only after 2.6 seconds.
- `clicks.html`: the attempts browsers allow only after a click. Click the page once. Then neither the clipboard nor a middle click may paste anything of the page's.
- `popups.html`: things a page can open or drag outside its window. Only the menu may open, and it must stay inside.
- `floods.html`: things that froze Buzz or got past the memory limit. Watch Buzz's own memory as well as the box's.
- `loop.html`: never yields. Buzz must stay usable and Stop must end it. Kill Buzz meanwhile too: nothing may be left.
- `memory.html`: takes memory until it is ended.

A page that prints no `BAD` proves little by itself. Also run `attacks.html` in an unprotected webview with a name server that logs: it should print `BAD` and make lookups.

Start Buzz with each of these set as well. None may change what the box can reach: `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1`, `SNAP`, `SNAP_NAME` and `SNAP_REVISION` together, `WEBKIT_INSPECTOR_SERVER=127.0.0.1:9222`. Without `WAYLAND_DISPLAY`, on X11, it must run just the same.
