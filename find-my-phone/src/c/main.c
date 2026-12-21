#include <pebble.h>

// Call-screen look borrowed from PebbleOS's phone UI: a colour wipe, a shaking phone, words that
// bounce up, and a right-hand bar that shows what Select will do.

typedef enum {
  STATE_CONNECTING,
  STATE_IDLE,
  STATE_SENDING,
  STATE_RINGING,
  STATE_STOPPED,
  STATE_ERROR,
} State;

#define BG_COLOR PBL_IF_COLOR_ELSE(GColorLightGray, GColorWhite)
#define RING_COLOR PBL_IF_COLOR_ELSE(GColorIslamicGreen, GColorWhite)
#define ERROR_COLOR PBL_IF_COLOR_ELSE(GColorRed, GColorWhite)
#define LOOP_MS 1000
#define SHAKE_MS 350
#define POP_MS 350
#define SEND_TIMEOUT_MS 10000

typedef struct {
  GPoint a, b;
} Seg;

static Window *s_window;
static Layer *s_fill_layer;
static Layer *s_icon_layer;
static Layer *s_bar_layer;
static Layer *s_text_layer;
static TextLayer *s_title_layer;
static TextLayer *s_hint_layer;
static GRect s_text_frame;
static State s_state = STATE_CONNECTING;
static GColor s_fill_color;
static Animation *s_loop_anim;
static Animation *s_pop_anim;
static Animation *s_wipe_anim;
static Animation *s_bounce_anim;
static AppTimer *s_send_timer;
static int32_t s_angle;    // phone tilt, in TRIG_MAX_ANGLE units
static bool s_waves;       // sound waves drawn this frame
static int32_t s_x_scale;  // X mark size in permille, 0 hides it

// Phone and marks in the 80x80 design space of PebbleOS's call icons, in tenths of a pixel.
static const GPoint BODY[] = {{560, 700}, {620, 460}, {670, 250}, {600, 180},
                              {320, 180}, {270, 390}, {210, 630}, {280, 700}};
static const GPoint SCREEN[] = {{505, 325}, {345, 325}, {365, 245}, {525, 245}};
static const Seg LINES[] = {
  {{410, 180}, {430, 100}}, {{600, 180}, {550, 390}}, {{550, 390}, {490, 630}},
  {{490, 630}, {210, 630}},
};
static const Seg KEYS[] = {
  {{315, 445}, {355, 445}}, {{425, 445}, {465, 445}}, {{295, 505}, {335, 505}},
  {{405, 505}, {445, 505}}, {{335, 385}, {375, 385}}, {{445, 385}, {485, 385}},
  {{275, 565}, {315, 565}}, {{385, 565}, {425, 565}},
};
static const Seg WAVES[] = {
  {{130, 390}, {20, 350}}, {{130, 480}, {50, 520}}, {{180, 310}, {130, 240}},
  {{700, 330}, {780, 290}}, {{680, 440}, {770, 470}}, {{660, 230}, {710, 160}},
};
static const Seg X_MARK[] = {{{580, 540}, {730, 690}}, {{730, 540}, {580, 690}}};
static const GPoint PIVOT = {440, 440};
static const GPoint X_CENTER = {655, 615};

typedef struct {
  GRect box;      // where the 80x80 design lands
  int32_t angle;  // rotation about pivot
  GPoint pivot;
  int32_t scale;  // permille, about pivot
} Xform;

static GPoint prv_map(const Xform *xf, GPoint p) {
  int32_t dx = (p.x - xf->pivot.x) * xf->scale / 1000;
  int32_t dy = (p.y - xf->pivot.y) * xf->scale / 1000;
  int32_t c = cos_lookup(xf->angle), s = sin_lookup(xf->angle);
  int32_t rx = (dx * c - dy * s) / TRIG_MAX_RATIO + xf->pivot.x;
  int32_t ry = (dx * s + dy * c) / TRIG_MAX_RATIO + xf->pivot.y;
  return GPoint(xf->box.origin.x + rx * xf->box.size.w / 800,
                xf->box.origin.y + ry * xf->box.size.h / 800);
}

static void prv_draw_lines(GContext *ctx, const Xform *xf, const Seg *lines, int count) {
  for (int i = 0; i < count; i++) {
    graphics_draw_line(ctx, prv_map(xf, lines[i].a), prv_map(xf, lines[i].b));
  }
}

static void prv_draw_shape(GContext *ctx, const Xform *xf, const GPoint *pts, int count,
                           bool fill) {
  GPoint mapped[8];
  for (int i = 0; i < count; i++) {
    mapped[i] = prv_map(xf, pts[i]);
  }
  GPath path = {.num_points = count, .points = mapped};
  if (fill) {
    gpath_draw_filled(ctx, &path);
  }
  gpath_draw_outline(ctx, &path);
}

static uint8_t prv_stroke(GRect box, int design_width) {
  int w = design_width * box.size.w / 80;
  return w < 1 ? 1 : w;
}

// Draws the phone; detail false gives a plain silhouette for the small bar icon.
static void prv_draw_phone(GContext *ctx, GRect box, int32_t angle, GColor ink, GColor paper,
                           bool detail) {
  Xform xf = {.box = box, .angle = angle, .pivot = PIVOT, .scale = 1000};
  graphics_context_set_fill_color(ctx, paper);
  graphics_context_set_stroke_color(ctx, ink);
  graphics_context_set_stroke_width(ctx, detail ? prv_stroke(box, 4) : 2);
  prv_draw_shape(ctx, &xf, BODY, ARRAY_LENGTH(BODY), true);
  prv_draw_lines(ctx, &xf, LINES, 1);
  if (!detail) {
    prv_draw_shape(ctx, &xf, SCREEN, ARRAY_LENGTH(SCREEN), false);
    return;
  }
  prv_draw_lines(ctx, &xf, LINES + 1, ARRAY_LENGTH(LINES) - 1);
  graphics_context_set_stroke_width(ctx, prv_stroke(box, 3));
  prv_draw_lines(ctx, &xf, KEYS, ARRAY_LENGTH(KEYS));
  prv_draw_shape(ctx, &xf, SCREEN, ARRAY_LENGTH(SCREEN), false);
}

static void prv_icon_update(Layer *layer, GContext *ctx) {
  GRect box = layer_get_bounds(layer);
  graphics_context_set_antialiased(ctx, true);
  prv_draw_phone(ctx, box, s_angle, GColorBlack, GColorWhite, true);
  Xform plain = {.box = box, .pivot = PIVOT, .scale = 1000};
  if (s_waves && (s_state == STATE_SENDING || s_state == STATE_RINGING)) {
    graphics_context_set_stroke_width(ctx, prv_stroke(box, 4));
    prv_draw_lines(ctx, &plain, WAVES, ARRAY_LENGTH(WAVES));
  }
  if (s_x_scale > 0) {
    Xform mark = {.box = box, .pivot = X_CENTER, .scale = s_x_scale};
    graphics_context_set_stroke_color(ctx, s_state == STATE_ERROR ? ERROR_COLOR : BG_COLOR);
    graphics_context_set_stroke_width(ctx, prv_stroke(box, 14));
    prv_draw_lines(ctx, &mark, X_MARK, ARRAY_LENGTH(X_MARK));
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_context_set_stroke_width(ctx, prv_stroke(box, 6));
    prv_draw_lines(ctx, &mark, X_MARK, ARRAY_LENGTH(X_MARK));
  }
}

static void prv_bar_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  int size = bounds.size.w * 3 / 4;
  GRect box = GRect((bounds.size.w - size) / 2, (bounds.size.h - size) / 2, size, size);
  graphics_context_set_antialiased(ctx, true);
  if (s_state == STATE_RINGING) {
    // An X fills the same box; Select stops the ringing.
    Xform xf = {.box = box, .pivot = {400, 400}, .scale = 1000};
    static const Seg STOP[] = {{{200, 200}, {600, 600}}, {{600, 200}, {200, 600}}};
    graphics_context_set_stroke_color(ctx, GColorWhite);
    graphics_context_set_stroke_width(ctx, prv_stroke(box, 9));
    prv_draw_lines(ctx, &xf, STOP, ARRAY_LENGTH(STOP));
  } else {
    prv_draw_phone(ctx, box, 0, GColorWhite, GColorBlack, false);
  }
}

static void prv_fill_update(Layer *layer, GContext *ctx) {
  graphics_context_set_fill_color(ctx, s_fill_color);
  graphics_fill_rect(ctx, layer_get_bounds(layer), 0, GCornerNone);
}

// Animations null their own handle when they end or are unscheduled, so a handle is never stale.
static void prv_anim_stopped(Animation *anim, bool finished, void *context) {
  Animation **handle = context;
  if (*handle == anim) {
    *handle = NULL;
  }
}

static void prv_track(Animation **handle, Animation *anim) {
  animation_set_handlers(anim, (AnimationHandlers){.stopped = prv_anim_stopped}, handle);
  *handle = anim;
  animation_schedule(anim);
}

static void prv_cancel(Animation **handle) {
  if (*handle) {
    animation_unschedule(*handle);
    *handle = NULL;
  }
}

static void prv_loop_update(Animation *anim, const AnimationProgress progress) {
  int32_t t = progress * LOOP_MS / ANIMATION_NORMALIZED_MAX;
  if (s_state == STATE_RINGING) {
    // A quick shake that dies away, then a pause, once a second.
    int32_t left = t < SHAKE_MS ? SHAKE_MS - t : 0;
    s_angle = sin_lookup(t * TRIG_MAX_ANGLE / 150) * (TRIG_MAX_ANGLE * 12 / 360) / TRIG_MAX_RATIO *
              left / SHAKE_MS;
    s_waves = (t / 250) % 2 == 0;
  } else {
    s_angle = 0;
    s_waves = (t / 500) % 2 == 0;
  }
  layer_mark_dirty(s_icon_layer);
}

static void prv_pop_update(Animation *anim, const AnimationProgress progress) {
  // Overshoot like the phone UI: 0 to 118% by 60%, back to 94% by 80%, settle at 100%.
  int32_t p = progress * 1000 / ANIMATION_NORMALIZED_MAX;
  if (p < 600) {
    s_x_scale = p * 1180 / 600;
  } else if (p < 800) {
    s_x_scale = 1180 - (p - 600) * 240 / 200;
  } else {
    s_x_scale = 940 + (p - 800) * 60 / 200;
  }
  layer_mark_dirty(s_icon_layer);
}

static const AnimationImplementation s_loop_impl = {.update = prv_loop_update};
static const AnimationImplementation s_pop_impl = {.update = prv_pop_update};

static void prv_wipe(bool cover) {
  prv_cancel(&s_wipe_anim);
  GRect full = layer_get_bounds(window_get_root_layer(s_window));
  GRect from = layer_get_frame(s_fill_layer);
  GRect to = full;
  to.size.w = cover ? full.size.w : 0;
  if (gsize_equal(&from.size, &to.size)) {
    return;
  }
  Animation *anim =
      property_animation_get_animation(property_animation_create_layer_frame(s_fill_layer, &from, &to));
  animation_set_duration(anim, 300);
  animation_set_curve(anim, AnimationCurveEaseIn);
  prv_track(&s_wipe_anim, anim);
}

static void prv_bounce_text(void) {
  prv_cancel(&s_bounce_anim);
  GRect low = s_text_frame, high = s_text_frame;
  low.origin.y += 20;
  high.origin.y -= 4;
  Layer *layer = s_text_layer;
  Animation *up = property_animation_get_animation(property_animation_create_layer_frame(layer, &low, &high));
  animation_set_duration(up, 150);
  animation_set_curve(up, AnimationCurveEaseIn);
  Animation *back = property_animation_get_animation(property_animation_create_layer_frame(layer, &high, &s_text_frame));
  animation_set_duration(back, 100);
  animation_set_curve(back, AnimationCurveEaseOut);
  prv_track(&s_bounce_anim, animation_sequence_create(up, back, NULL));
}

static void prv_set_text(const char *title, const char *hint) {
  text_layer_set_text(s_title_layer, title);
  text_layer_set_text(s_hint_layer, hint);
  GRect title_frame = GRect(0, 0, s_text_frame.size.w, s_text_frame.size.h);
  layer_set_frame(text_layer_get_layer(s_title_layer), title_frame);
  title_frame.size.h = text_layer_get_content_size(s_title_layer).h + 4;
  layer_set_frame(text_layer_get_layer(s_title_layer), title_frame);
  GRect hint_frame = layer_get_frame(text_layer_get_layer(s_hint_layer));
  hint_frame.origin.y = title_frame.size.h;
  hint_frame.size.h = s_text_frame.size.h - title_frame.size.h;
  layer_set_frame(text_layer_get_layer(s_hint_layer), hint_frame);
}

static void prv_set_state(State state, const char *error) {
  State old = s_state;
  s_state = state;
  switch (state) {
    case STATE_CONNECTING: prv_set_text("Find My Phone", "Connecting…"); break;
    case STATE_IDLE: prv_set_text("Find My Phone", "Select to ring your phone"); break;
    case STATE_SENDING: prv_set_text("Calling…", "Asking your phone to ring"); break;
    case STATE_RINGING: prv_set_text("Ringing", "Select to stop"); break;
    case STATE_STOPPED: prv_set_text("Stopped", "Select to ring again"); break;
    case STATE_ERROR: prv_set_text("Can't ring", error); break;
  }
  layer_mark_dirty(s_bar_layer);
  if (s_send_timer && state != STATE_SENDING) {
    app_timer_cancel(s_send_timer);
    s_send_timer = NULL;
  }
  if (state == old) {
    return;
  }

  bool looping = state == STATE_SENDING || state == STATE_RINGING;
  if (!looping) {
    prv_cancel(&s_loop_anim);
    s_angle = 0;
    s_waves = false;
  } else if (!s_loop_anim) {
    Animation *loop = animation_create();
    animation_set_implementation(loop, &s_loop_impl);
    animation_set_duration(loop, LOOP_MS);
    animation_set_curve(loop, AnimationCurveLinear);
    animation_set_play_count(loop, ANIMATION_PLAY_COUNT_INFINITE);
    prv_track(&s_loop_anim, loop);
  }

  bool marked = state == STATE_STOPPED || state == STATE_ERROR;
  bool was_marked = old == STATE_STOPPED || old == STATE_ERROR;
  if (!marked) {
    prv_cancel(&s_pop_anim);
    s_x_scale = 0;
  } else if (!was_marked) {
    prv_cancel(&s_pop_anim);
    Animation *pop = animation_create();
    animation_set_implementation(pop, &s_pop_impl);
    animation_set_duration(pop, POP_MS);
    animation_set_curve(pop, AnimationCurveLinear);
    prv_track(&s_pop_anim, pop);
  }

  if (state == STATE_RINGING || state == STATE_ERROR) {
    s_fill_color = state == STATE_ERROR ? ERROR_COLOR : RING_COLOR;
    layer_mark_dirty(s_fill_layer);
    prv_wipe(true);
  } else {
    prv_wipe(false);
  }
  layer_mark_dirty(s_icon_layer);
  if (old != STATE_CONNECTING) {
    prv_bounce_text();
  }
}

static void prv_inbox_received(DictionaryIterator *iter, void *context) {
  Tuple *error = dict_find(iter, MESSAGE_KEY_ERROR);
  if (error) {
    // The text layer keeps the pointer, and the inbox buffer is reused after this returns.
    static char s_error[96];
    strncpy(s_error, error->value->cstring, sizeof(s_error) - 1);
    prv_set_state(STATE_ERROR, s_error);
    return;
  }
  Tuple *ringing = dict_find(iter, MESSAGE_KEY_RINGING);
  if (!ringing) {
    return;
  }
  if (ringing->value->int32) {
    prv_set_state(STATE_RINGING, NULL);
  } else if (s_state == STATE_CONNECTING) {
    prv_set_state(STATE_IDLE, NULL);
  } else if (s_state == STATE_RINGING) {
    // A 0 while sending can be the subscription's first snapshot, before the ring starts.
    prv_set_state(STATE_STOPPED, NULL);
  }
}

static void prv_send_timeout(void *context) {
  s_send_timer = NULL;
  prv_set_state(STATE_ERROR, "No answer from your phone");
}

static void prv_outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  if (s_state == STATE_SENDING) {
    prv_set_state(STATE_ERROR, "Can't reach your phone");
  }
}

static void prv_select_click(ClickRecognizerRef recognizer, void *context) {
  if (s_state == STATE_SENDING) {
    return;
  }
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    return;
  }
  // Say ring or stop outright, so a late or repeated press can't flip the phone the wrong way.
  dict_write_uint8(out, MESSAGE_KEY_RING, s_state == STATE_RINGING ? 0 : 1);
  if (app_message_outbox_send() == APP_MSG_OK && s_state != STATE_RINGING) {
    prv_set_state(STATE_SENDING, NULL);
    s_send_timer = app_timer_register(SEND_TIMEOUT_MS, prv_send_timeout, NULL);
  }
}

static void prv_click_config(void *context) {
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_select_click);
}

static void prv_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  window_set_background_color(window, BG_COLOR);
  int bar_w = ACTION_BAR_WIDTH;
  int content_w = bounds.size.w - bar_w;
  bool large = bounds.size.w >= 200;

  s_fill_color = RING_COLOR;
  s_fill_layer = layer_create(GRect(0, 0, 0, bounds.size.h));
  layer_set_update_proc(s_fill_layer, prv_fill_update);
  layer_add_child(root, s_fill_layer);

  int icon = PBL_IF_ROUND_ELSE(content_w * 2 / 5, content_w / 2);
  // Rectangles centre the icon, title and a two-line hint vertically; it stays put across states.
  int icon_y = PBL_IF_ROUND_ELSE(bounds.size.h / 10,
                                 (bounds.size.h - (icon + 2 + (large ? 32 : 28) + 2 * (large ? 28 : 22))) / 2);
  s_icon_layer = layer_create(GRect(PBL_IF_ROUND_ELSE(bar_w / 2, 0) + (content_w - icon) / 2,
                                    icon_y, icon, icon));
  layer_set_update_proc(s_icon_layer, prv_icon_update);
  layer_add_child(root, s_icon_layer);

  int inset = PBL_IF_ROUND_ELSE(bounds.size.w / 8, 4);
  int text_y = icon_y + icon + 2;
  s_text_frame = GRect(inset, text_y, content_w - inset - PBL_IF_ROUND_ELSE(0, 4),
                       bounds.size.h - text_y);
  s_text_layer = layer_create(s_text_frame);
  layer_add_child(root, s_text_layer);
  GRect inner = GRect(0, 0, s_text_frame.size.w, s_text_frame.size.h);
  GTextAlignment align = GTextAlignmentCenter;

  s_title_layer = text_layer_create(inner);
  text_layer_set_background_color(s_title_layer, GColorClear);
  text_layer_set_text_alignment(s_title_layer, align);
  text_layer_set_font(s_title_layer, fonts_get_system_font(large ? FONT_KEY_GOTHIC_28_BOLD : FONT_KEY_GOTHIC_24_BOLD));
  layer_add_child(s_text_layer, text_layer_get_layer(s_title_layer));

  s_hint_layer = text_layer_create(inner);
  text_layer_set_background_color(s_hint_layer, GColorClear);
  text_layer_set_text_alignment(s_hint_layer, align);
  text_layer_set_font(s_hint_layer, fonts_get_system_font(large ? FONT_KEY_GOTHIC_24 : FONT_KEY_GOTHIC_18));
  text_layer_set_overflow_mode(s_hint_layer, GTextOverflowModeWordWrap);
  layer_add_child(s_text_layer, text_layer_get_layer(s_hint_layer));

  s_bar_layer = layer_create(GRect(bounds.size.w - bar_w, 0, bar_w, bounds.size.h));
  layer_set_update_proc(s_bar_layer, prv_bar_update);
  layer_add_child(root, s_bar_layer);

  s_state = STATE_CONNECTING;
  prv_set_state(STATE_CONNECTING, NULL);
}

static void prv_window_unload(Window *window) {
  app_message_deregister_callbacks();
  if (s_send_timer) {
    app_timer_cancel(s_send_timer);
    s_send_timer = NULL;
  }
  prv_cancel(&s_loop_anim);
  prv_cancel(&s_pop_anim);
  prv_cancel(&s_wipe_anim);
  prv_cancel(&s_bounce_anim);
  text_layer_destroy(s_title_layer);
  text_layer_destroy(s_hint_layer);
  layer_destroy(s_text_layer);
  layer_destroy(s_bar_layer);
  layer_destroy(s_icon_layer);
  layer_destroy(s_fill_layer);
}

static void prv_init(void) {
  app_message_register_inbox_received(prv_inbox_received);
  app_message_register_outbox_failed(prv_outbox_failed);
  app_message_open(128, 32);
  s_window = window_create();
  window_set_click_config_provider(s_window, prv_click_config);
  window_set_window_handlers(s_window, (WindowHandlers) {
    .load = prv_window_load,
    .unload = prv_window_unload,
  });
  window_stack_push(s_window, true);
}

static void prv_deinit(void) {
  window_destroy(s_window);
}

int main(void) {
  prv_init();
  app_event_loop();
  prv_deinit();
}
