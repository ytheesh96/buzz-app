# Bench: mini apps inside their message

A stand-in for Buzz: a message list in WebKit, with mini apps in it that run in
Buzz's real box (`src-tauri/src/mini_app/linux*`, linked in). Not part of the app.

```sh
cargo build --release
gcc -O3 -shared -fPIC -o frames/libframes.so ext/frames.c \
  $(pkg-config --cflags --libs webkit2gtk-web-extension-4.1)   # its own folder
EXT=$PWD/frames PAGE=$PWD/page SAMPLES=$PWD/page/samples \
  RUN='app=chart&w=640&h=480' <target>/release/bench
```

`RUN` takes `test=speed|idle|scroll|hostile|evil|plain`, or `app=<sample>`.
`hands` sends real pointer and key events to a wlroots desktop: use it only on a
nested headless one. `spike` and `raf` are the two small experiments behind the
choice of shared memory and the half-speed animations.
