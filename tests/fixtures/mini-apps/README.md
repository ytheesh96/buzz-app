# Mini app fixtures

Post any of these in a `mini-app` code block, or give them to a native bench.

- `dilution.html`: the sample app.
- `attacks.html`: tries to reach the network, leave, reach Buzz and pose as it. Prints `ok`, `BAD` or `look`. `look` means only the outside can tell: watch for packets to `*.probe.example`, `192.0.2.10` or `127.0.0.1:34780`, and for a browser, dialog or oversized window.
- `clicks.html`: the attempts browsers allow only after a click. Click the page once, then check the clipboard doesn't hold `mini-app-was-here`.
- `loop.html`: never yields. Buzz must stay usable and Stop must end it.
- `memory.html`: takes memory until it is ended.

A page that prints no `BAD` proves little by itself. Also run `attacks.html` in an unprotected webview: it should print `BAD` and make lookups.
