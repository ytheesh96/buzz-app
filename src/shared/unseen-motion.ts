import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Stops what moves while nobody can see the window: muted videos (animated
 * avatars, previews and backdrops) here, and CSS animations in globals.css.
 * All of it goes on once the window is seen again, except a video its owner
 * paused or gave another source meanwhile.
 *
 * WebKit reports a hidden page by `visibilitychange`, but on Linux not when
 * the screen is off or the window is on another workspace; the app sends
 * `window-unseen` then (src-tauri/src/window_unseen.rs). A video with sound
 * plays on: someone may be listening.
 *
 * Returns a stop function.
 */
export function stopMotionWhileUnseen(
  subscribe = (listener: (unseen: boolean) => void) =>
    listen<boolean>("window-unseen", ({ payload }) => listener(payload)),
  native = isTauri(),
): () => void {
  let away = false;
  let unseen = false;
  const stopped = new Set<HTMLVideoElement>();
  const forget = (video: HTMLVideoElement) => {
    if (stopped.delete(video)) Reflect.deleteProperty(video, "pause");
  };
  const pause = (video: HTMLVideoElement) => {
    if (video.paused || !(video.muted || video.volume === 0)) return;
    video.pause();
    stopped.add(video);
    // Pausing a paused video sends no event, so hear its owner's call itself.
    video.pause = () => {
      forget(video);
      video.pause();
    };
  };
  const update = () => {
    const now = away || document.visibilityState === "hidden";
    if (now === unseen) return;
    unseen = now;
    document.documentElement.toggleAttribute("data-window-unseen", unseen);
    if (unseen) {
      for (const video of document.querySelectorAll("video")) pause(video);
      return;
    }
    for (const video of [...stopped]) {
      forget(video);
      if (video.isConnected) void video.play()?.catch(() => {});
    }
  };
  // One that starts meanwhile, such as an avatar in a new message.
  const started = ({ target }: Event) => {
    if (unseen && target instanceof HTMLVideoElement) pause(target);
  };
  const emptied = ({ target }: Event) => {
    if (target instanceof HTMLVideoElement) forget(target);
  };
  document.addEventListener("visibilitychange", update);
  document.addEventListener("emptied", emptied, true);
  document.addEventListener("play", started, true);
  const listening = native
    ? subscribe((value) => {
        away = value;
        update();
      }).catch(() => undefined)
    : undefined;
  update();
  return () => {
    void listening?.then((stop) => stop?.());
    document.removeEventListener("visibilitychange", update);
    document.removeEventListener("play", started, true);
    document.removeEventListener("emptied", emptied, true);
    for (const video of [...stopped]) forget(video);
    unseen = false;
    document.documentElement.removeAttribute("data-window-unseen");
  };
}
