// Loaded by WebKit into the processes of Buzz's pages (`pictures.rs`). It gives
// Buzz's own page one function, which copies a rectangle out of the memory that
// the mini app box draws in:
//   buzzFrameCopy(arrayBuffer, pictureWidth, x, y, width, height) -> boolean
// The buffer then holds that rectangle as tightly packed RGBA.
//
// It copies because WebKit won't take outside memory as a JavaScript buffer
// without turning off a hardening feature (Gigacage) for the whole page.
// Buzz owns the memory and has sealed its size, so the box can change pixels in
// it but can't make a read here fault. Sizes are checked again regardless.
#include <fcntl.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <webkit2/webkit-web-extension.h>

static char *path, *origin;
static const uint32_t *pixels;
static uint64_t count;

// Not before the first mini app, so nobody else has it mapped.
static gboolean mapped(void) {
  if (pixels) return TRUE;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  struct stat found;
  if (fd < 0) return FALSE;
  void *at = fstat(fd, &found) ? MAP_FAILED : mmap(NULL, found.st_size, PROT_READ, MAP_SHARED, fd, 0);
  close(fd);
  if (at == MAP_FAILED) return FALSE;
  pixels = at;
  count = found.st_size / 4;
  return TRUE;
}

static gboolean copy(JSCValue *into, gint across, gint x, gint y, gint w, gint h, gpointer unused) {
  if (!JSC_IS_VALUE(into) || !jsc_value_is_array_buffer(into) || !mapped()) return FALSE;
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
  JSCContext *context = webkit_frame_get_js_context_for_script_world(frame, world);
  JSCValue *function = jsc_value_new_function(context, "buzzFrameCopy", G_CALLBACK(copy), NULL, NULL, G_TYPE_BOOLEAN,
                                              6, JSC_TYPE_VALUE, G_TYPE_INT, G_TYPE_INT, G_TYPE_INT, G_TYPE_INT, G_TYPE_INT);
  jsc_context_set_value(context, "buzzFrameCopy", function);
  g_object_unref(function);
  g_object_unref(context);
}

G_MODULE_EXPORT void webkit_web_extension_initialize_with_user_data(WebKitWebExtension *extension, GVariant *data) {
  if (!data || !g_variant_is_of_type(data, G_VARIANT_TYPE("(ss)"))) return;
  g_variant_get(data, "(ss)", &path, &origin);
  g_signal_connect(webkit_script_world_get_default(), "window-object-cleared", G_CALLBACK(cleared), NULL);
}
