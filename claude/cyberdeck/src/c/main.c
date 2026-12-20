// Claude and Claude Code for PebbleOS. The companion owns account access.
#include <limits.h>
#include <pebble.h>

enum { OP_LIST = 1, OP_HISTORY, OP_SEND, OP_READ, OP_WAKE };
enum { PAGE_SIZE = 8, CURSOR_SIZE = 193, DRAFT_SIZE = 701, TIMEOUT_MS = 35000, REFRESH_MS = 10000 };
typedef enum { HOME, LIST, HISTORY, READER, ACTIONS, REVIEW, WAITING, ERROR } Screen;
typedef enum { WRITE, REVIEW_DRAFT, REFRESH, OLDER, LATEST } Action;

typedef struct {
  char title[121];
  char state[65];
  char turn[20];
  union {
    char id[137];
    char text[901];
  } value;
} Row;

static Window *s_window;
static Layer *s_header, *s_body, *s_composer, *s_footer;
static GRect s_full_body, s_history_body;
static DictationSession *s_voice;
static AppTimer *s_timer, *s_refresh_timer;
static Screen s_screen;
static Row s_rows[PAGE_SIZE], s_refresh_rows[PAGE_SIZE];
static int s_kind, s_choice, s_list_choice, s_count, s_expected, s_received;
static int s_pending, s_last_op, s_scroll, s_max_scroll, s_deferred_op;
static uint32_t s_request;
static int s_turn;
static bool s_warming, s_open_after_wake, s_refreshing;
static char s_reader[901], s_reader_cursor[20], s_reader_next[20], s_reader_prev[20];
static bool s_voice_open, s_check_send, s_readable, s_messaging, s_sent, s_reader_at_bottom;
static char s_id[137], s_title[121], s_status[65], s_draft[DRAFT_SIZE], s_notice[280];
static char s_refresh_next[CURSOR_SIZE];
static char s_next[CURSOR_SIZE], s_list_cursor[CURSOR_SIZE], s_history_cursor[CURSOR_SIZE];

static void redraw(void) {
  layer_mark_dirty(s_header);
  layer_mark_dirty(s_body);
  layer_mark_dirty(s_footer);
}

static void show(Screen screen) {
  s_screen = screen;
  s_choice = 0;
  layer_set_frame(s_body, screen == HISTORY ? s_history_body : s_full_body);
  layer_set_hidden(s_composer, screen != HISTORY);
  layer_mark_dirty(s_composer);
  redraw();
}

static const char *kind_name(void) {
  return s_kind ? "Claude Code" : "Claude chats";
}

static void clear_pending(void) {
  if (s_timer) app_timer_cancel(s_timer);
  s_timer = NULL;
  s_pending = 0;
  s_refreshing = false;
}

static void request(int op);

static void run_deferred_request(void) {
  const int op = s_deferred_op;
  s_deferred_op = 0;
  if (op) request(op);
}

static void fail(const char *reason) {
  const bool refresh = s_refreshing;
  clear_pending();
  if (refresh) {
    run_deferred_request();
    return;
  }
  snprintf(s_notice, sizeof(s_notice), "%s%s",
           s_last_op == OP_SEND ? "Check the conversation before sending again. " : "", reason);
  s_scroll = 0;
  show(ERROR);
}

static void timeout(void *unused) {
  s_timer = NULL;
  fail("The companion did not reply in time.");
}

static void send_request(int op, bool refresh) {
  if (s_pending) {
    if (s_refreshing && !refresh && !s_deferred_op) {
      s_deferred_op = op;
      // Freeze the draft and navigation until this foreground request starts.
      show(WAITING);
    }
    return;
  }
  s_refreshing = refresh;
  s_last_op = op;
  if (!s_messaging) {
    fail("Messaging is unavailable. Reopen Claude on the watch.");
    return;
  }
  s_request = (s_request + 1) & 0x7fffffff;
  if (!s_request) ++s_request;
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    fail("Could not open a request. Check the companion connection.");
    return;
  }
  const char *cursor = op == OP_READ ? s_reader_cursor : op == OP_LIST ? s_list_cursor : s_history_cursor;
  bool ok = dict_write_uint32(out, MESSAGE_KEY_Req, s_request) == DICT_OK &&
            dict_write_uint8(out, MESSAGE_KEY_Op, op) == DICT_OK &&
            dict_write_uint8(out, MESSAGE_KEY_Kind, s_kind) == DICT_OK;
  if (ok && op != OP_LIST) ok = dict_write_cstring(out, MESSAGE_KEY_Id, op == OP_READ ? s_rows[s_turn].turn : s_id) == DICT_OK;
  if (ok && op != OP_SEND && *cursor) ok = dict_write_cstring(out, MESSAGE_KEY_Cursor, cursor) == DICT_OK;
  if (ok && op == OP_SEND) ok = dict_write_cstring(out, MESSAGE_KEY_Text, s_draft) == DICT_OK;
  if (!ok || app_message_outbox_send() != APP_MSG_OK) {
    fail("Could not send the request to the companion.");
    return;
  }
  s_pending = op;
  if (op == OP_SEND) s_check_send = true;
  s_expected = -1;
  s_received = 0;
  if (op != OP_READ && !refresh) s_next[0] = 0;
  s_timer = app_timer_register(refresh ? REFRESH_MS : TIMEOUT_MS, timeout, NULL);
  if (!s_timer) {
    fail("Could not start the response timer.");
    return;
  }
  if (!refresh) show(WAITING);
}

static void request(int op) {
  send_request(op, false);
}

static void refresh_latest(void *unused) {
  s_refresh_timer = app_timer_register(REFRESH_MS, refresh_latest, NULL);
  if (s_screen == HISTORY && !s_pending && !s_voice_open && !s_check_send && !*s_draft &&
      !*s_history_cursor && s_choice == (s_count > 0 ? s_count - 1 : 0)) {
    send_request(OP_HISTORY, true);
  }
}

static void warm_companion(void) {
  DictionaryIterator *out;
  if (!s_messaging || app_message_outbox_begin(&out) != APP_MSG_OK) return;
  if (!s_request) ++s_request;
  if (dict_write_uint32(out, MESSAGE_KEY_Req, s_request) != DICT_OK ||
      dict_write_uint8(out, MESSAGE_KEY_Op, OP_WAKE) != DICT_OK) return;
  s_warming = app_message_outbox_send() == APP_MSG_OK;
  layer_mark_dirty(s_footer);
}

static void refresh_sent_conversation(void *unused) {
  s_timer = NULL;
  request(OP_HISTORY);
}

static int number(DictionaryIterator *in, uint32_t key, int missing) {
  Tuple *t = dict_find(in, key);
  if (!t || (t->type != TUPLE_UINT && t->type != TUPLE_INT)) return missing;
  switch (t->length) {
    case 1: return t->value->uint8;
    case 2: return t->value->uint16;
    case 4: return (int)t->value->uint32;
    default: return missing;
  }
}

static const char *string(DictionaryIterator *in, uint32_t key) {
  Tuple *t = dict_find(in, key);
  if (!t || t->type != TUPLE_CSTRING || !t->length) return "";
  const char *text = (const char *)t->value;
  return memchr(text, '\0', t->length) ? text : "";
}

static bool copy_exact(char *dest, size_t size, const char *src) {
  if (strlen(src) >= size) return false;
  strcpy(dest, src);
  return true;
}

static void inbox(DictionaryIterator *in, void *unused) {
  if (!s_pending || (uint32_t)number(in, MESSAGE_KEY_Req, -1) != s_request) return;
  int op = number(in, MESSAGE_KEY_Op, -1);
  if (op == 0) {
    // A phone restart or cache eviction can invalidate an opaque page token.
    if (s_pending == OP_LIST) s_list_cursor[0] = 0;
    if (s_pending == OP_HISTORY && !s_refreshing) s_history_cursor[0] = 0;
    const char *message = string(in, MESSAGE_KEY_Text);
    if (s_pending == OP_SEND && *message) {
      // The companion already warns about uncertain delivery.
      snprintf(s_notice, sizeof(s_notice), "%s", message);
      clear_pending();
      s_scroll = 0;
      show(ERROR);
    } else {
      fail(*message ? message : "The companion reported an error.");
    }
    return;
  }
  if (op != s_pending) return;
  int total = number(in, MESSAGE_KEY_Total, -1);
  if (total < 0 || total > PAGE_SIZE || (s_expected >= 0 && total != s_expected)) {
    fail("Unsupported response size.");
    return;
  }
  s_expected = total;
  if (op == OP_READ) {
    if (total != 0 || !copy_exact(s_reader, sizeof(s_reader), string(in, MESSAGE_KEY_Text)) ||
        !copy_exact(s_reader_next, sizeof(s_reader_next), string(in, MESSAGE_KEY_Next)) ||
        !copy_exact(s_reader_prev, sizeof(s_reader_prev), string(in, MESSAGE_KEY_Prev))) {
      fail("Unsupported message from the companion.");
      return;
    }
    clear_pending();
    s_scroll = s_reader_at_bottom ? INT_MAX : 0;
    s_reader_at_bottom = false;
    show(READER);
    return;
  }
  if (op == OP_SEND) {
    if (total != 0 || !*string(in, MESSAGE_KEY_Text)) {
      fail("Missing send receipt.");
      return;
    }
    clear_pending();
    s_check_send = false;
    s_draft[0] = 0;
    s_sent = true;
    s_history_cursor[0] = 0;
    // Let the companion finish acknowledging the send before the next request.
    s_last_op = OP_HISTORY;
    s_timer = app_timer_register(750, refresh_sent_conversation, NULL);
    if (s_timer) {
      show(WAITING);
    } else {
      fail("Reply sent. Select to refresh the conversation.");
    }
    return;
  }
  const char *next = string(in, MESSAGE_KEY_Next);
  char *next_cursor = s_refreshing ? s_refresh_next : s_next;
  if (!copy_exact(next_cursor, CURSOR_SIZE, next)) {
    fail("Unsupported page cursor.");
    return;
  }
  if (total > 0) {
    int index = number(in, MESSAGE_KEY_Index, -1);
    if (index < 0 || index >= total) {
      fail("Invalid row from the phone.");
      return;
    }
    Row *row = &(s_refreshing ? s_refresh_rows : s_rows)[index];
    const char *title = string(in, MESSAGE_KEY_Title);
    const char *id = string(in, MESSAGE_KEY_Id);
    if (op == OP_HISTORY) snprintf(row->turn, sizeof(row->turn), "%s", id);
    const char *body = string(in, MESSAGE_KEY_Text);
    if (!copy_exact(row->title, sizeof(row->title), title) ||
        !copy_exact(row->state, sizeof(row->state), string(in, MESSAGE_KEY_State)) ||
        !(op == OP_LIST ? (*id && copy_exact(row->value.id, sizeof(row->value.id), id))
                        : copy_exact(row->value.text, sizeof(row->value.text), body))) {
      fail("Unsupported conversation row.");
      return;
    }
    s_received |= 1 << index;
    if (s_received != (1 << total) - 1) return;
  }
  const bool refresh = s_refreshing;
  if (refresh && (s_deferred_op || s_screen != HISTORY)) {
    clear_pending();
    run_deferred_request();
    return;
  }
  const int offset = s_count > 0 ? s_count - 1 - s_choice : 0;
  if (refresh) {
    memcpy(s_rows, s_refresh_rows, sizeof(Row) * total);
    strcpy(s_next, s_refresh_next);
  }
  clear_pending();
  s_count = total;
  if (op == OP_LIST) {
    show(LIST);
    s_choice = s_list_choice < total ? s_list_choice : 0;
  } else {
    const char *status = total ? s_rows[0].state : string(in, MESSAGE_KEY_State);
    snprintf(s_status, sizeof(s_status), "%s", status);
    s_readable = true;
    s_check_send = false;
    if (refresh) {
      const int preserved = s_count - 1 - offset;
      s_choice = preserved > 0 ? preserved : 0;
      redraw();
    } else {
      show(HISTORY);
      s_choice = s_count ? s_count - 1 : 0;
    }
  }
}

static void finish_wake(DictionaryIterator *out) {
  if (!s_warming || !out || number(out, MESSAGE_KEY_Op, -1) != OP_WAKE) return;
  s_warming = false;
  if (s_open_after_wake) {
    s_open_after_wake = false;
    request(OP_LIST);
  } else {
    layer_mark_dirty(s_footer);
  }
}

static void outbox_sent(DictionaryIterator *out, void *unused) {
  finish_wake(out);
}

static void outbox_failed(DictionaryIterator *out, AppMessageResult reason, void *unused) {
  if (s_warming) {
    finish_wake(out);
  } else if (s_pending && out && (uint32_t)number(out, MESSAGE_KEY_Req, -1) == s_request) {
    fail("The companion could not receive the request.");
  }
}

static int actions(Action *items) {
  int n = 0;
  if (*s_draft && !s_check_send) items[n++] = REVIEW_DRAFT;
  if (!s_check_send) items[n++] = WRITE;
  items[n++] = REFRESH;
  if (*s_next) items[n++] = OLDER;
  if (*s_history_cursor) items[n++] = LATEST;
  return n;
}

static int item_count(void) {
  Action items[5];
  if (s_screen == HOME) return 2;
  if (s_screen == LIST) return s_count + (*s_next != 0) + 1;
  if (s_screen == ACTIONS) return actions(items);
  return 0;
}

static const char *action_title(Action action) {
  switch (action) {
    case WRITE: return *s_draft ? "Dictate again" : "Dictate reply";
    case REVIEW_DRAFT: return "Review draft";
    case REFRESH: return "Refresh conversation";
    case OLDER: return "Older messages";
    case LATEST: return "Latest messages";
  }
  return "";
}

static GFont normal(void) { return fonts_get_system_font(FONT_KEY_GOTHIC_18); }
static GFont bold(void) { return fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD); }
static GFont label_font(void) { return fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD); }
static GFont title_font(void) { return fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD); }

static void line(GContext *ctx, const char *text, GFont font, GRect box) {
  graphics_draw_text(ctx, text, font, box, GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static void draw_header(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_context_set_stroke_color(ctx, GColorBlack);
  const bool thread = s_screen == HISTORY || s_screen == READER || s_screen == REVIEW || s_screen == ACTIONS ||
                      ((s_screen == WAITING || s_screen == ERROR) && s_last_op != OP_LIST);
  const char *title = s_screen == HOME ? "Claude" : thread ? s_title : kind_name();
  if (s_screen == REVIEW) title = "Review reply";
  if (s_screen == ACTIONS) title = "Conversation actions";
  // The experimental K230 system overlay occupies the top-right corner.
  line(ctx, title, bold(), GRect(10, 0, bounds.size.w - 144, 22));
  graphics_draw_line(ctx, GPoint(8, bounds.size.h - 1), GPoint(bounds.size.w - 9, bounds.size.h - 1));
}

static int paragraph(GContext *ctx, int y, int width, const char *text, GFont font, bool draw, int height) {
  GRect box = GRect(16, y - s_scroll, width - 32, 12000);
  GSize size = graphics_text_layout_get_content_size(text, font, GRect(0, 0, box.size.w, 12000),
                                                      GTextOverflowModeWordWrap, GTextAlignmentLeft);
  box.size.h = size.h + 3;
  if (draw && box.origin.y < height && box.origin.y + box.size.h > 0)
    graphics_draw_text(ctx, text, font, box, GTextOverflowModeWordWrap, GTextAlignmentLeft, NULL);
  return y + box.size.h;
}

static void show_history(void) {
  show(HISTORY);
  s_choice = s_turn < s_count ? s_turn : s_count > 0 ? s_count - 1 : 0;
}

static int document(GContext *ctx, GSize size, bool draw) {
  int y = 7;
  const char *text = s_screen == REVIEW ? s_draft : s_screen == READER ? s_reader : s_notice;
  y = paragraph(ctx, y, size.w, text, normal(), draw, size.h);
  return y + 6;
}

static void draw_body(Layer *layer, GContext *ctx) {
  GSize size = layer_get_bounds(layer).size;
  graphics_context_set_text_color(ctx, GColorBlack);
  if (s_screen == WAITING) {
    line(ctx, s_pending == OP_SEND ? "Sending reply..." : "Loading conversation...", normal(),
         GRect(7, 4, size.w - 14, 25));
    return;
  }
  if (s_screen == READER || s_screen == REVIEW || s_screen == ERROR) {
    int height = document(ctx, size, false);
    s_max_scroll = height > size.h ? height - size.h : 0;
    if (s_scroll > s_max_scroll) s_scroll = s_max_scroll;
    document(ctx, size, true);
    return;
  }
  if (s_screen == HISTORY) {
    const int row_height = 48;
    const int visible = size.h / row_height > 0 ? size.h / row_height : 1;
    const int first = s_choice >= visible ? s_choice - visible + 1 : 0;
    if (!s_count) {
      line(ctx, "No messages yet", title_font(), GRect(12, 9, size.w - 24, 32));
    }
    for (int i = first, y = 0; i < s_count && y + row_height <= size.h; ++i, y += row_height) {
      const bool selected = i == s_choice;
      const Row *row = &s_rows[i];
      const bool from_user = strcmp(row->title, "You") == 0;
      const bool from_claude = strcmp(row->title, "Claude") == 0;
      if (selected) {
        graphics_context_set_fill_color(ctx, GColorBlack);
        graphics_fill_rect(ctx, GRect(4, y + 2, size.w - 8, row_height - 4), 4, GCornersAll);
      }
      graphics_context_set_text_color(ctx, selected ? GColorWhite : GColorBlack);
      if (from_claude) {
        graphics_context_set_fill_color(ctx, selected ? GColorWhite : GColorBlack);
        graphics_fill_circle(ctx, GPoint(14, y + 13), 3);
      } else {
        line(ctx, from_user ? ">" : "-", bold(), GRect(9, y + 1, 14, 22));
      }
      line(ctx, row->value.text, from_user ? bold() : normal(), GRect(24, y + 1, size.w - 36, 39));
    }
    return;
  }
  int first = 0, y = 0;
  const int row_height = s_screen == LIST || s_screen == HOME ? 46 : 32;
  if (s_screen == LIST && s_count == 0) {
    line(ctx, "No conversations", normal(), GRect(7, 0, size.w - 14, 24));
    y = 24;
  }
  int visible = (size.h - y) / row_height;
  if (visible < 1) visible = 1;
  if (s_choice >= visible) first = s_choice - visible + 1;
  Action items[5];
  if (s_screen == ACTIONS) actions(items);
  for (int i = first; i < item_count() && y < size.h; ++i, y += row_height) {
    const bool selected = i == s_choice;
    if (selected) {
      graphics_context_set_fill_color(ctx, GColorBlack);
      graphics_fill_rect(ctx, GRect(10, y + 2, size.w - 20, row_height - 4), 4, GCornersAll);
    }
    graphics_context_set_text_color(ctx, selected ? GColorWhite : GColorBlack);
    const char *label;
    if (s_screen == HOME) label = i == 0 ? "Chats" : "Claude Code";
    else if (s_screen == ACTIONS) label = action_title(items[i]);
    else if (i < s_count) label = s_rows[i].title;
    else label = i == s_count && *s_next ? "More conversations" : "Refresh list";
    line(ctx, label, s_screen == HOME ? title_font() : bold(), GRect(20, y + 3, size.w - 40, 30));
    if (s_screen == LIST && i < s_count)
      line(ctx, s_rows[i].state, normal(), GRect(20, y + 22, size.w - 40, 19));
  }
}

static bool draft_has_text(void) {
  return s_draft[strspn(s_draft, " \t\r\n")] != 0;
}

static bool utf8_continuation(char byte) {
  return ((unsigned char)byte & 0xc0) == 0x80;
}

static int composer_text_width(const char *text) {
  return graphics_text_layout_get_content_size(text, normal(), GRect(0, 0, 4096, 24),
                                               GTextOverflowModeWordWrap, GTextAlignmentLeft).w;
}

static void draw_composer(Layer *layer, GContext *ctx) {
  const int right = layer_get_bounds(layer).size.w - 9;
  const int send_x = right - 47;
  const int text_width = send_x - 31;
  const bool can_send = !s_check_send && draft_has_text();
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_round_rect(ctx, GRect(8, 2, right - 7, 30), 5);
  graphics_draw_line(ctx, GPoint(send_x, 7), GPoint(send_x, 26));
  if (can_send) {
    graphics_context_set_fill_color(ctx, GColorBlack);
    graphics_fill_rect(ctx, GRect(send_x + 3, 5, 42, 24), 3, GCornersAll);
    graphics_context_set_text_color(ctx, GColorWhite);
  }
  graphics_draw_text(ctx, "Enter", label_font(), GRect(send_x + 1, 8, 46, 19),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  graphics_context_set_text_color(ctx, GColorBlack);

  if (s_check_send) {
    line(ctx, "Check history before retrying", normal(), GRect(19, 6, text_width, 22));
    return;
  }
  if (!*s_draft) {
    line(ctx, "Type a reply…", normal(), GRect(19, 6, text_width, 22));
    return;
  }

  const char *last_line = strrchr(s_draft, '\n');
  last_line = last_line ? last_line + 1 : s_draft;
  const char *tail = last_line;
  const size_t length = strlen(tail);
  if (length > 96) tail += length - 96;
  while (utf8_continuation(*tail)) ++tail;
  int width = composer_text_width(tail);
  while (*tail && width > text_width - 19) {
    do { ++tail; } while (utf8_continuation(*tail));
    width = composer_text_width(tail);
  }
  int x = 19;
  if (tail != last_line) {
    line(ctx, "…", normal(), GRect(x, 6, 16, 22));
    x += 16;
  }
  line(ctx, tail, normal(), GRect(x, 6, text_width - (x - 19), 22));
  graphics_draw_line(ctx, GPoint(x + width + 1, 9), GPoint(x + width + 1, 24));
}

static void keyboard_input(uint32_t codepoint) {
  if ((s_screen != HISTORY && s_screen != REVIEW) || s_voice_open || s_check_send) return;
  if (codepoint == '\r') {
    if (draft_has_text()) request(OP_SEND);
    return;
  }

  size_t length = strlen(s_draft);
  if (codepoint == '\b') {
    if (!length) return;
    do { --length; } while (length && utf8_continuation(s_draft[length]));
    s_draft[length] = 0;
  } else {
    if ((codepoint < 32 && codepoint != '\n') || codepoint == 127 ||
        (codepoint >= 0xd800 && codepoint <= 0xdfff) || codepoint > 0x10ffff) return;
    const size_t bytes = codepoint < 0x80 ? 1 : codepoint < 0x800 ? 2 : codepoint < 0x10000 ? 3 : 4;
    if (length + bytes >= sizeof(s_draft)) return;
    char *at = s_draft + length;
    for (size_t i = bytes - 1; i > 0; --i) {
      at[i] = 0x80 | (codepoint & 0x3f);
      codepoint >>= 6;
    }
    static const unsigned char prefix[] = { 0, 0xc0, 0xe0, 0xf0 };
    at[0] = prefix[bytes - 1] | codepoint;
    at[bytes] = 0;
  }
  s_sent = false;
  if (s_screen == REVIEW) {
    s_scroll = INT_MAX;
    layer_mark_dirty(s_body);
  }
  layer_mark_dirty(s_composer);
  layer_mark_dirty(s_footer);
}

static void draw_footer(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_draw_line(ctx, GPoint(14, 0), GPoint(bounds.size.w - 15, 0));
  graphics_context_set_text_color(ctx, GColorBlack);
  const char *hint = s_screen == HISTORY ? (s_sent ? "Sent  ·  Select open  ·  Hold actions" :
                                           *s_draft ? "Shift+Enter  ·  New line" : "Select open  ·  Hold actions") :
                     s_screen == READER ? "Up/down read  ·  Back to conversation" :
                     s_screen == REVIEW ? "Select send    Back actions" :
                     s_screen == WAITING ? "Back cancel view" :
                     s_screen == ERROR ? (s_last_op == OP_SEND ? "Select check history" : "Select retry") :
                     s_warming ? "Connecting  ·  Select open" : "Up/down choose    Select open";
  const char *tag = s_screen == HISTORY ? s_status : s_screen == READER ? s_rows[s_turn].title : "";
  const int tag_width = *tag ? 94 : 0;
  line(ctx, hint, label_font(), GRect(10, 4, bounds.size.w - 20 - tag_width, bounds.size.h - 4));
  if (tag_width) {
    graphics_draw_text(ctx, tag, label_font(), GRect(bounds.size.w - tag_width - 10, 4, tag_width, 18),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
  }
}

static void dictate_done(DictationSession *session, DictationSessionStatus status, char *text, void *unused) {
  s_voice_open = false;
  if (status == DictationSessionStatusSuccess && text && *text) {
    if (!copy_exact(s_draft, sizeof(s_draft), text)) {
      snprintf(s_notice, sizeof(s_notice), "Reply too long. Dictate a shorter message.");
      s_last_op = OP_HISTORY;
      show(ERROR);
      return;
    }
    s_scroll = 0;
    show(REVIEW);
  } else if (status == DictationSessionStatusFailureTranscriptionRejected ||
             status == DictationSessionStatusFailureTranscriptionRejectedWithError) {
    show(ACTIONS);
  } else {
    snprintf(s_notice, sizeof(s_notice), "Dictation unavailable (%d). Check the paired phone.", (int)status);
    s_last_op = OP_HISTORY;
    s_scroll = 0;
    show(ERROR);
  }
}

static void dictate(void) {
  if (!s_voice) s_voice = dictation_session_create(DRAFT_SIZE, dictate_done, NULL);
  if (!s_voice || dictation_session_start(s_voice) != DictationSessionStatusSuccess) {
    s_last_op = OP_HISTORY;
    fail("Dictation could not start. Check the phone connection.");
    return;
  }
  s_voice_open = true;
  s_sent = false;
}

static void select_click(ClickRecognizerRef recognizer, void *unused) {
  if (s_voice_open) return;
  switch (s_screen) {
    case HOME:
      s_kind = s_choice;
      s_list_cursor[0] = 0;
      s_list_choice = 0;
      if (s_warming) s_open_after_wake = true;
      else request(OP_LIST);
      break;
    case LIST:
      if (s_choice >= s_count) {
        if (s_choice == s_count && *s_next) strcpy(s_list_cursor, s_next);
        else s_list_cursor[0] = 0;
        s_list_choice = 0;
        request(OP_LIST);
      } else {
        s_list_choice = s_choice;
        Row *row = &s_rows[s_choice];
        if (strcmp(row->value.id, s_id)) s_draft[0] = 0;
        strcpy(s_id, row->value.id);
        strcpy(s_title, row->title);
        s_history_cursor[0] = s_status[0] = 0;
        s_readable = false;
        s_sent = false;
        request(OP_HISTORY);
      }
      break;
    case HISTORY:
      if (s_choice >= s_count) {
        s_turn = s_choice;
        show(ACTIONS);
      } else {
        s_turn = s_choice;
        s_reader_cursor[0] = 0;
        s_reader_at_bottom = false;
        if (*s_rows[s_turn].turn) request(OP_READ);
        else {
          snprintf(s_reader, sizeof(s_reader), "%s", s_rows[s_turn].value.text);
          s_reader_next[0] = s_reader_prev[0] = 0;
          s_scroll = 0;
          show(READER);
        }
      }
      break;
    case READER:
      if (*s_reader_next) {
        s_reader_at_bottom = false;
        strcpy(s_reader_cursor, s_reader_next);
        request(OP_READ);
      }
      break;
    case ACTIONS: {
      Action items[5];
      actions(items);
      switch (items[s_choice]) {
        case WRITE: dictate(); break;
        case REVIEW_DRAFT: s_scroll = 0; show(REVIEW); break;
        case OLDER: strcpy(s_history_cursor, s_next); request(OP_HISTORY); break;
        case LATEST: s_history_cursor[0] = 0; request(OP_HISTORY); break;
        case REFRESH: request(OP_HISTORY); break;
      }
      break;
    }
    case REVIEW:
      if (draft_has_text() && !s_check_send) request(OP_SEND);
      break;
    case ERROR:
      if (s_last_op == OP_SEND) s_history_cursor[0] = 0;
      request(s_last_op == OP_READ ? OP_READ : s_last_op == OP_LIST ? OP_LIST : OP_HISTORY);
      break;
    case WAITING: break;
  }
}

static void back_click(ClickRecognizerRef recognizer, void *unused) {
  if (s_voice_open) return;
  switch (s_screen) {
    case HOME: window_stack_pop(true); break;
    case LIST: show(HOME); break;
    case HISTORY:
      // Starting a fresh conversation may have invalidated list page tokens.
      s_list_cursor[0] = 0;
      s_list_choice = 0;
      request(OP_LIST);
      break;
    case REVIEW: show(ACTIONS); break;
    case READER:
    case ACTIONS: show_history(); break;
    case ERROR:
    case WAITING: {
      if (s_deferred_op) {
        // Background reads only start on the latest page. Cancel any queued move to older history.
        s_history_cursor[0] = 0;
        s_deferred_op = 0;
        clear_pending();
        show_history();
        break;
      }
      int op = s_last_op;
      clear_pending();
      if (op == OP_LIST) show(HOME);
      else if (op == OP_READ) show_history();
      else if (op == OP_SEND && s_readable) {
        show_history();
      } else {
        s_list_cursor[0] = 0;
        s_list_choice = 0;
        request(OP_LIST);
      }
      break;
    }
  }
}

static void move_click(ClickRecognizerRef recognizer, void *context) {
  int delta = click_recognizer_get_button_id(recognizer) == BUTTON_ID_UP ? -1 : 1;
  if (s_screen == HISTORY && delta < 0 && s_choice == 0 && *s_next) {
    strcpy(s_history_cursor, s_next);
    request(OP_HISTORY);
    return;
  }
  if (s_screen == READER) {
    const char *page = delta < 0 && s_scroll == 0 ? s_reader_prev :
                       delta > 0 && s_scroll == s_max_scroll ? s_reader_next : "";
    if (*page) {
      strcpy(s_reader_cursor, page);
      s_reader_at_bottom = delta < 0;
      request(OP_READ);
      return;
    }
  }
  if (s_screen == READER || s_screen == REVIEW || s_screen == ERROR) {
    const int current = s_scroll > s_max_scroll ? s_max_scroll : s_scroll;
    int offset = current + 48 * delta;
    s_scroll = offset < 0 ? 0 : offset > s_max_scroll ? s_max_scroll : offset;
  } else {
    int next = s_choice + delta;
    if (next >= 0 && next < (s_screen == HISTORY ? s_count : item_count())) s_choice = next;
  }
  redraw();
}

static void select_hold(ClickRecognizerRef recognizer, void *unused) {
  if (s_screen == HISTORY) {
    s_turn = s_choice;
    show(ACTIONS);
  } else if (s_screen == READER && *s_reader_prev) {
    strcpy(s_reader_cursor, s_reader_prev);
    s_reader_at_bottom = true;
    request(OP_READ);
  }
}

static void clicks(void *unused) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 130, move_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 130, move_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_single_click_subscribe(BUTTON_ID_BACK, back_click);
  window_long_click_subscribe(BUTTON_ID_SELECT, 650, select_hold, NULL);
}

int main(void) {
  s_request = (uint32_t)time(NULL) & 0x7fffffff;
  s_window = window_create();
  if (!s_window) return 1;
  Layer *root = window_get_root_layer(s_window);
  GSize bounds = layer_get_bounds(root).size;
  const int head = 23, foot = 24, compose = 36;
  s_full_body = GRect(0, head, bounds.w, bounds.h - head - foot);
  s_history_body = s_full_body;
  s_history_body.size.h -= compose;
  s_header = layer_create(GRect(0, 0, bounds.w, head));
  s_body = layer_create(s_full_body);
  s_composer = layer_create(GRect(0, bounds.h - foot - compose, bounds.w, compose));
  s_footer = layer_create(GRect(0, bounds.h - foot, bounds.w, foot));
  if (!s_header || !s_body || !s_composer || !s_footer) return 1;
  layer_set_update_proc(s_header, draw_header);
  layer_set_update_proc(s_body, draw_body);
  layer_set_update_proc(s_composer, draw_composer);
  layer_set_update_proc(s_footer, draw_footer);
  layer_set_hidden(s_composer, true);
  layer_add_child(root, s_header);
  layer_add_child(root, s_body);
  layer_add_child(root, s_composer);
  layer_add_child(root, s_footer);
  window_set_click_config_provider(s_window, clicks);
  app_message_register_inbox_received(inbox);
  app_message_register_outbox_failed(outbox_failed);
  app_message_register_outbox_sent(outbox_sent);
  s_messaging = app_message_open(1600, 1300) == APP_MSG_OK;
  window_stack_push(s_window, true);
  keyboard_input_subscribe(keyboard_input);
  warm_companion();
  s_refresh_timer = app_timer_register(REFRESH_MS, refresh_latest, NULL);
  app_event_loop();
  if (s_refresh_timer) app_timer_cancel(s_refresh_timer);
  keyboard_input_subscribe(NULL);
  clear_pending();
  app_message_deregister_callbacks();
  if (s_voice) dictation_session_destroy(s_voice);
  layer_destroy(s_footer);
  layer_destroy(s_composer);
  layer_destroy(s_body);
  layer_destroy(s_header);
  window_destroy(s_window);
  return 0;
}
