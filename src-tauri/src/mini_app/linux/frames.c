// Loaded by WebKit into the processes of Buzz's pages (`pictures.rs`). It gives
// Buzz's own page two functions. One copies a rectangle out of the memory that
// app `id` draws in, the other lets go of that memory:
//   buzzFrameCopy(id, arrayBuffer, pictureWidth, x, y, width, height) -> boolean
//   buzzFrameFree(id)
// The buffer then holds that rectangle as tightly packed RGBA.
//
// Each app has memory of its own, found by the app's number, which Buzz never
// gives out twice. So a late picture of an app that ended finds nothing, and
// never the memory of the app that took its place.
//
// It copies because WebKit won't take outside memory as a JavaScript buffer
// without turning off a hardening feature (Gigacage) for the whole page.
// Buzz owns the memory and has sealed its size, so the box can change pixels in
// it but can't make a read here fault. Sizes are checked again regardless.
#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <webkit2/webkit-web-extension.h>

// As many as run at once (`MOST` in `linux.rs`), and one that is ending.
#define MOST 4

static char *files, *origin;
static struct {
  guint id;
  const uint32_t *pixels;
  size_t size;
  uint64_t used;
} maps[MOST];
static uint64_t uses;

static void drop(int at) {
  if (maps[at].pixels) munmap((void *)maps[at].pixels, maps[at].size);
  maps[at].pixels = NULL;
}

// The file among those Buzz has open whose name holds this number.
static int memory(guint id) {
  char name[64], link[PATH_MAX];
  snprintf(name, sizeof name, "/memfd:mini-app-%u (deleted)", id);
  DIR *all = opendir(files);
  if (!all) return -1;
  int fd = -1;
  for (struct dirent *one; fd < 0 && (one = readdir(all));) {
    ssize_t length = readlinkat(dirfd(all), one->d_name, link, sizeof link - 1);
    if (length < 0) continue;
    link[length] = 0;
    if (!strcmp(link, name)) fd = openat(dirfd(all), one->d_name, O_RDONLY | O_CLOEXEC);
  }
  closedir(all);
  return fd;
}

// Where app `id` is mapped, or -1. Not before its first picture.
static int mapped(guint id) {
  int at = 0;
  for (int i = 0; i < MOST; i++) {
    if (maps[i].pixels && maps[i].id == id) {
      maps[i].used = ++uses;
      return i;
    }
    // Otherwise an empty one, or the one longest unused.
    if (maps[at].pixels && (!maps[i].pixels || maps[i].used < maps[at].used)) at = i;
  }
  int fd = memory(id);
  struct stat found;
  if (fd < 0) return -1;
  void *pixels = fstat(fd, &found) ? MAP_FAILED : mmap(NULL, found.st_size, PROT_READ, MAP_SHARED, fd, 0);
  close(fd);
  if (pixels == MAP_FAILED) return -1;
  drop(at);
  maps[at].id = id;
  maps[at].pixels = pixels;
  maps[at].size = found.st_size;
  maps[at].used = ++uses;
  return at;
}

static void let_go(guint id, gpointer unused) {
  for (int i = 0; i < MOST; i++)
    if (maps[i].id == id) drop(i);
}

static gboolean copy(guint id, JSCValue *into, gint across, gint x, gint y, gint w, gint h, gpointer unused) {
  int at;
  if (!JSC_IS_VALUE(into) || !jsc_value_is_array_buffer(into) || (at = mapped(id)) < 0) return FALSE;
  const uint32_t *pixels = maps[at].pixels;
  uint64_t count = maps[at].size / 4;
  gsize room = 0;
  uint32_t *out = jsc_value_array_buffer_get_data(into, &room);
  if (!out || x < 0 || y < 0 || w <= 0 || h <= 0 || across <= 0 || across > 16384 || h > 16384 || y > 16384 ||
      x > across - w || (uint64_t)w * h * 4 > room || (uint64_t)(y + h) * across > count)
    return FALSE;
  for (gint row = 0; row < h; row++) {
    const uint32_t *in = pixels + (uint64_t)(y + row) * across + x;
    // From the BGRA that cairo draws to the RGBA a canvas takes, and opaque.
    for (gint i = 0; i < w; i++) {
      uint32_t p = in[i];
      out[i] = 0xff000000u | (p & 0xff00) | (p >> 16 & 0xff) | (p & 0xff) << 16;
    }
    out += w;
  }
  return TRUE;
}

static void cleared(WebKitScriptWorld *world, WebKitWebPage *page, WebKitFrame *frame, gpointer unused) {
  const char *uri = webkit_web_page_get_uri(page);
  if (!webkit_frame_is_main_frame(frame) || !uri || !g_str_has_prefix(uri, origin)) return;
  // A new document: what the one before showed is over.
  for (int i = 0; i < MOST; i++) drop(i);
  JSCContext *context = webkit_frame_get_js_context_for_script_world(frame, world);
  JSCValue *function = jsc_value_new_function(context, "buzzFrameCopy", G_CALLBACK(copy), NULL, NULL, G_TYPE_BOOLEAN,
                                              7, G_TYPE_UINT, JSC_TYPE_VALUE, G_TYPE_INT, G_TYPE_INT, G_TYPE_INT,
                                              G_TYPE_INT, G_TYPE_INT);
  jsc_context_set_value(context, "buzzFrameCopy", function);
  g_object_unref(function);
  function = jsc_value_new_function(context, "buzzFrameFree", G_CALLBACK(let_go), NULL, NULL, G_TYPE_NONE, 1, G_TYPE_UINT);
  jsc_context_set_value(context, "buzzFrameFree", function);
  g_object_unref(function);
  g_object_unref(context);
}

G_MODULE_EXPORT void webkit_web_extension_initialize_with_user_data(WebKitWebExtension *extension, GVariant *data) {
  if (!data || !g_variant_is_of_type(data, G_VARIANT_TYPE("(ss)"))) return;
  g_variant_get(data, "(ss)", &files, &origin);
  g_signal_connect(webkit_script_world_get_default(), "window-object-cleared", G_CALLBACK(cleared), NULL);
}
