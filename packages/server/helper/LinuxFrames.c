#define _GNU_SOURCE
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/Xatom.h>
#include <X11/XKBlib.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/XRes.h>
#include <arpa/inet.h>
#include <limits.h>
#include <locale.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wchar.h>
#include <jpeglib.h>
#include <json-c/json.h>

typedef struct json_object Json;
#define get json_object_object_get
#define put json_object_object_add
#define number json_object_new_int64
#define string json_object_new_string
#define object json_object_new_object
#define str(o, k) json_object_get_string(get(o, k))

static Display *display;
static Atom wmPid, wmName, stacking, utf8;
static pid_t pid;
static char procStat[64], procExe[64], executable[PATH_MAX];
static const char *startTime;
static Window current, pinned, pressed, redirected;
static int fps, edge, xerror;
static char *session, *inventory;
static const char *stalled;

static void packet(int kind, const void *data, size_t size, int width, int height) {
    uint32_t length = htonl(size + (kind == 1 ? 5 : 1));
    fwrite(&length, 4, 1, stdout);
    fputc(kind, stdout);
    if (kind == 1) {
        uint16_t dims[] = {htons(width), htons(height)};
        fwrite(dims, 4, 1, stdout);
    }
    fwrite(data, size, 1, stdout);
    fflush(stdout);
}

static void notice(Json *value) {
    const char *text = json_object_to_json_string_ext(value, JSON_C_TO_STRING_PLAIN);
    packet(2, text, strlen(text), 0, 0);
    json_object_put(value);
}

static void message(const char *key, const char *text) {
    Json *value = object();
    put(value, key, text ? string(text) : NULL);
    notice(value);
}

static void stall(const char *why) {
    if (why != stalled)
        message("stalled", why);
    stalled = why;
}

static bool alive(void) {
    char actual[PATH_MAX], stat[8192];
    if (!realpath(procExe, actual) || strcmp(actual, executable))
        return false;
    FILE *file = fopen(procStat, "r");
    if (!file)
        return false;
    size_t n = fread(stat, 1, sizeof(stat) - 1, file);
    fclose(file);
    stat[n] = 0;
    // Linux proc_pid_stat(5): comm can contain spaces and closing parentheses. starttime is field 22.
    char *end = strrchr(stat, ')');
    if (!end)
        return false;
    char *field = strtok(end + 1, " ");
    for (int i = 3; field && i < 22; i++)
        field = strtok(NULL, " ");
    return field && !strcmp(field, startTime);
}

static int onError(Display *d, XErrorEvent *event) {
    (void)d;
    xerror = event->error_code;
    return 0;
}

static unsigned char *property(Window w, Atom name, Atom type, int format, long limit, unsigned long *count) {
    Atom actual;
    int bits;
    unsigned long remaining;
    unsigned char *data = NULL;
    if (XGetWindowProperty(display, w, name, 0, limit, False, type, &actual, &bits, count, &remaining, &data) ==
            Success &&
        actual == type && bits == format && *count)
        return data;
    XFree(data);
    *count = 0;
    return NULL;
}

static bool clientOwned(Window w) {
    // _NET_WM_PID is client-supplied. XRes 1.2 identifies the local client that allocated the XID.
    XResClientIdSpec spec = {w, XRES_CLIENT_ID_PID_MASK};
    long n = 0;
    XResClientIdValue *ids = NULL;
    XResQueryClientIds(display, 1, &spec, &n, &ids);
    bool owned = ids && n == 1 && XResGetClientPid(ids) == pid;
    if (ids)
        XResClientIdsDestroy(n, ids);
    return owned;
}

static bool owned(Window w, XWindowAttributes *a) {
    if (!w)
        return false;
    unsigned long n;
    unsigned long *value = (unsigned long *)property(w, wmPid, XA_CARDINAL, 32, 1, &n);
    bool match = value && *value == (unsigned long)pid;
    XFree(value);
    return match && clientOwned(w) && XGetWindowAttributes(display, w, a) && a->map_state == IsViewable &&
           a->class == InputOutput;
}

static bool ownedChildren(Window w, int depth) {
    Window root, parent, *children;
    unsigned int n;
    if (!depth || !XQueryTree(display, w, &root, &parent, &children, &n))
        return false;
    bool ok = true;
    for (unsigned i = 0; i < n && ok; i++) {
        XWindowAttributes a;
        ok = XGetWindowAttributes(display, children[i], &a) &&
             (a.map_state != IsViewable || (clientOwned(children[i]) && ownedChildren(children[i], depth - 1)));
    }
    XFree(children);
    return ok;
}

static Json *describe(Window w, XWindowAttributes *a) {
    unsigned long n;
    unsigned char *title = property(w, wmName, utf8, 8, 128, &n);
    if (!title)
        title = property(w, XA_WM_NAME, XA_STRING, 8, 128, &n);
    Json *item = object(), *frame = object();
    put(item, "id", number(w));
    put(item, "title", string(title ? (char *)title : ""));
    XFree(title);
    put(frame, "x", number(0));
    put(frame, "y", number(0));
    put(frame, "width", number(a->width));
    put(frame, "height", number(a->height));
    put(item, "frame", frame);
    return item;
}

static void release(void);

static bool selectWindow(Window requested) {
    Window root = DefaultRootWindow(display), unused;
    unsigned long count;
    Window *windows = (Window *)property(root, stacking, XA_WINDOW, 32, 4096, &count);
    if (!windows) {
        unsigned n;
        if (!XQueryTree(display, root, &unused, &unused, &windows, &n))
            return false;
        count = n;
    }
    Json *list = json_object_new_array(), *selected = NULL;
    Window next = None;
    while (count) {
        Window w = windows[--count];
        XWindowAttributes a;
        if (!owned(w, &a))
            continue;
        Json *item = describe(w, &a);
        json_object_array_add(list, item);
        if (!next || requested == w) {
            next = w;
            selected = item;
        }
    }
    XFree(windows);
    if (requested && requested != next && requested != pinned) {
        json_object_put(list);
        return false;
    }
    if (current != next) {
        release();
        if (redirected)
            XCompositeUnredirectWindow(display, redirected, CompositeRedirectAutomatic);
        redirected = None;
        current = next;
    }
    pinned = requested == next ? next : None;
    Json *info = object(), *event = object();
    put(info, "current", json_object_get(selected));
    put(info, "windows", list);
    put(info, "pinned", json_object_new_boolean(pinned != None));
    put(event, "macosWindows", info);
    const char *text = json_object_to_json_string_ext(event, JSON_C_TO_STRING_PLAIN);
    if (!inventory || strcmp(inventory, text)) {
        free(inventory);
        inventory = strdup(text);
        packet(2, text, strlen(text), 0, 0);
    }
    json_object_put(event);
    return true;
}

static void jpeg(XImage *image, Visual *visual) {
    int w = image->width, h = image->height, longest = w > h ? w : h;
    double scale = longest > edge ? (double)edge / longest : 1;
    int width = (int)(w * scale + 0.5), height = (int)(h * scale + 0.5);
    if (!width)
        width = 1;
    if (!height)
        height = 1;
    unsigned char *bytes = NULL, *row = malloc(width * 3);
    unsigned long size = 0;
    struct jpeg_compress_struct c;
    struct jpeg_error_mgr error;
    c.err = jpeg_std_error(&error);
    jpeg_create_compress(&c);
    jpeg_mem_dest(&c, &bytes, &size);
    c.image_width = width;
    c.image_height = height;
    c.input_components = 3;
    c.in_color_space = JCS_RGB;
    jpeg_set_defaults(&c);
    jpeg_set_quality(&c, 85, TRUE);
    jpeg_start_compress(&c, TRUE);
    unsigned long masks[] = {visual->red_mask, visual->green_mask, visual->blue_mask};
    while (c.next_scanline < c.image_height) {
        int y = c.next_scanline * h / height;
        for (int x = 0; x < width; x++) {
            unsigned long pixel = XGetPixel(image, x * w / width, y);
            for (int i = 0; i < 3; i++)
                row[3 * x + i] = ((pixel & masks[i]) * 255ULL) / masks[i];
        }
        jpeg_write_scanlines(&c, &row, 1);
    }
    jpeg_finish_compress(&c);
    jpeg_destroy_compress(&c);
    stall(NULL);
    packet(1, bytes, size, width, height);
    free(row);
    free(bytes);
}

static void capture(void) {
    if (!selectWindow(pinned) || !current) {
        stall("Show an owned X11 window on Stim's DISPLAY. Native Wayland windows need an XWayland backend.");
        return;
    }
    if (!fps)
        return;
    XWindowAttributes a;
    XImage *image = NULL;
    // X11 can recycle an XID between the ownership query and the pixmap request.
    XGrabServer(display);
    if (owned(current, &a) && a.visual->class == TrueColor && (long)a.width * a.height <= 33554432 &&
        ownedChildren(current, 32) && alive()) {
        if (!redirected) {
            XCompositeRedirectWindow(display, current, CompositeRedirectAutomatic);
            redirected = current;
            // XComposite exposes obscured areas on first redirect. Let the owner repaint before reading.
            XUngrabServer(display);
            XFlush(display);
            return;
        }
        Pixmap pixmap = XCompositeNameWindowPixmap(display, current);
        image = XGetImage(display, pixmap, 0, 0, a.width, a.height, AllPlanes, ZPixmap);
        XFreePixmap(display, pixmap);
    }
    XUngrabServer(display);
    XFlush(display);
    if (image) {
        if (alive())
            jpeg(image, a.visual);
        XDestroyImage(image);
    } else
        stall("Cannot read this app window. Check X11 Composite, window size and ownership.");
}

static bool sendEvent(XEvent *event) {
    XWindowAttributes a;
    if (!owned(current, &a) || !alive())
        return false;
    // XSendEvent with NoEventMask delivers only to the creating client, independent of desktop focus.
    event->xany.display = display;
    event->xany.window = current;
    xerror = 0;
    int sent = XSendEvent(display, current, False, NoEventMask, event);
    XSync(display, False);
    return sent && !xerror;
}

static XButtonEvent last;
static unsigned pressedButton = Button1;

static unsigned buttonMask(unsigned button) {
    return button == Button3 ? Button3Mask : button == Button2 ? Button2Mask : Button1Mask;
}

static unsigned mouseButton(Json *input) {
    const char *name = str(input, "mouseButton");
    if (!name || !strcmp(name, "left"))
        return Button1;
    if (!strcmp(name, "middle"))
        return Button2;
    if (!strcmp(name, "right"))
        return Button3;
    return 0;
}

static void release(void) {
    if (!pressed)
        return;
    XEvent up = {.xbutton = last};
    up.type = ButtonRelease;
    up.xbutton.button = pressedButton;
    up.xbutton.state = buttonMask(pressedButton);
    XGrabServer(display);
    if (pressed == current)
        sendEvent(&up);
    XUngrabServer(display);
    XFlush(display);
    pressed = None;
    pressedButton = Button1;
}

static bool wheel(XEvent event, double delta, unsigned positive, unsigned negative) {
    if (!delta)
        return true;
    event.xbutton.button = delta > 0 ? positive : negative;
    event.type = ButtonPress;
    if (!sendEvent(&event))
        return false;
    event.type = ButtonRelease;
    return sendEvent(&event);
}

static bool pointer(Json *input, XWindowAttributes *a, bool scroll) {
    int x = json_object_get_double(get(input, "x")) * (a->width - 1);
    int y = json_object_get_double(get(input, "y")) * (a->height - 1);
    Window child;
    int rx, ry;
    if (!XTranslateCoordinates(display, current, a->root, x, y, &rx, &ry, &child))
        return false;
    XEvent e = {.xbutton = {.root = a->root,
                            .same_screen = True,
                            .x = x,
                            .y = y,
                            .x_root = rx,
                            .y_root = ry,
                            .button = pressed ? pressedButton : Button1,
                            .state = pressed ? buttonMask(pressedButton) : 0}};
    if (scroll)
        return wheel(e, json_object_get_double(get(input, "deltaY")), 4, 5) &&
               wheel(e, json_object_get_double(get(input, "deltaX")), 6, 7);
    const char *phase = str(input, "phase");
    if (!phase)
        return false;
    unsigned button = mouseButton(input);
    if (!button)
        return false;
    if (!strcmp(phase, "move")) {
        e.type = MotionNotify;
        e.xmotion.is_hint = NotifyNormal;
        last = e.xbutton;
    } else if (!strcmp(phase, "down")) {
        e.type = ButtonPress;
        e.xbutton.button = button;
        pressed = current;
        pressedButton = button;
        last = e.xbutton;
    } else {
        if (!pressed)
            return false;
        e.type = ButtonRelease;
        e.xbutton.button = pressedButton;
        last = e.xbutton;
        pressed = None;
        pressedButton = Button1;
    }
    return sendEvent(&e);
}

static bool key(KeySym sym, unsigned state) {
    KeyCode code = XKeysymToKeycode(display, sym);
    if (!code)
        return false;
    if (XkbKeycodeToKeysym(display, code, 0, 0) != sym) {
        if (XkbKeycodeToKeysym(display, code, 0, 1) != sym)
            return false;
        state |= ShiftMask;
    }
    XEvent e = {.xkey = {.type = KeyPress,
                         .root = DefaultRootWindow(display),
                         .same_screen = True,
                         .keycode = code,
                         .state = state}};
    if (!sendEvent(&e))
        return false;
    e.type = KeyRelease;
    return sendEvent(&e);
}

static bool keyboard(Json *input) {
    const char *text = str(input, "text");
    if (text) {
        mbstate_t state = {0};
        while (*text) {
            wchar_t ch;
            size_t len = mbrtowc(&ch, text, MB_CUR_MAX, &state);
            if (len > MB_CUR_MAX || !len)
                return false;
            text += len;
            KeySym sym = ch == '\n'   ? XK_Return
                         : ch == '\t' ? XK_Tab
                         : ch == '\b' ? XK_BackSpace
                         : ch < 256   ? ch
                                      : 0x01000000 | ch;
            if (!key(sym, 0))
                return false;
        }
        return true;
    }
    const char *name = str(input, "key");
    if (!name)
        return false;
    Json *mods = get(input, "modifiers");
    unsigned state = 0;
    for (size_t i = 0; mods && i < json_object_array_length(mods); i++) {
        const char *mod = json_object_get_string(json_object_array_get_idx(mods, i));
        state |= !strcmp(mod, "shift") ? ShiftMask : !strcmp(mod, "option") ? Mod1Mask : ControlMask;
    }
    static const struct {
        const char *name;
        KeySym symbol;
    } keys[] = {{"escape", XK_Escape}, {"tab", XK_Tab},     {"return", XK_Return}, {"backspace", XK_BackSpace},
                {"left", XK_Left},     {"right", XK_Right}, {"up", XK_Up},         {"down", XK_Down}};
    for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); i++)
        if (!strcmp(name, keys[i].name))
            return key(keys[i].symbol, state);
    return strlen(name) == 1 && key(name[0], state);
}

static const char *apply(Json *input) {
    const char *token = str(input, "controlSession"), *kind = str(input, "input");
    if (!session || !token || strcmp(token, session) || !kind)
        return "The Linux control session ended.";
    if (!strcmp(kind, "window")) {
        Window requested = json_object_get_int64(get(input, "window"));
        if (!selectWindow(requested))
            return "Select a visible window of the owned Linux app.";
        return NULL;
    }
    XWindowAttributes a;
    XGrabServer(display);
    bool ok = owned(current, &a) && alive();
    if (ok) {
        if (!strcmp(kind, "touch") || !strcmp(kind, "scroll"))
            ok = pointer(input, &a, !strcmp(kind, "scroll"));
        else
            ok = keyboard(input);
    }
    XUngrabServer(display);
    XFlush(display);
    return ok ? NULL : "Check the selected Linux window and the X11 keyboard layout.";
}

static void command(Json *input) {
    Json *control = get(input, "control"), *id = get(input, "id");
    if (get(input, "fps")) {
        fps = json_object_get_int(get(input, "fps"));
        edge = json_object_get_int(get(input, "maxEdge"));
    } else if (control) {
        release();
        pinned = None;
        free(session);
        session = json_object_get_boolean(get(control, "enabled")) ? strdup(str(control, "session")) : NULL;
        selectWindow(None);
    } else if (get(input, "input")) {
        const char *error = apply(input);
        Json *event = object();
        if (id) {
            Json *reply = object();
            put(reply, "id", json_object_get(id));
            if (error)
                put(reply, "error", string(error));
            put(event, "inputReply", reply);
        } else if (error) {
            put(event, "inputError", string(error));
            put(event, "controlSession", json_object_get(get(input, "controlSession")));
        }
        if (id || error)
            notice(event);
        else
            json_object_put(event);
    }
}

static long millis(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000L + t.tv_nsec / 1000000;
}

int main(int argc, char **argv) {
    alarm(5);
    if (argc != 5 || strcmp(argv[1], "linux") || (pid = atoi(argv[2])) <= 0)
        return 1;
    startTime = argv[3];
    snprintf(procStat, sizeof(procStat), "/proc/%d/stat", pid);
    snprintf(procExe, sizeof(procExe), "/proc/%d/exe", pid);
    if (!realpath(argv[4], executable) || !alive()) {
        message("error", "The Linux app process or executable changed.");
        return 1;
    }
    setlocale(LC_CTYPE, "C.UTF-8");
    display = XOpenDisplay(NULL);
    if (!display) {
        message("error", "Run Stim and the app on the same X11 DISPLAY (Xvfb or XWayland). Native Wayland capture "
                         "is unavailable.");
        return 1;
    }
    int major, minor;
    if (!XCompositeQueryVersion(display, &major, &minor) || (!major && minor < 2) ||
        !XResQueryVersion(display, &major, &minor) || (major == 1 && minor < 2)) {
        message("error", "The Linux viewer needs X11 Composite and XRes 1.2. Try Xvfb.");
        return 1;
    }
    XSetErrorHandler(onError);
    wmPid = XInternAtom(display, "_NET_WM_PID", False);
    wmName = XInternAtom(display, "_NET_WM_NAME", False);
    stacking = XInternAtom(display, "_NET_CLIENT_LIST_STACKING", False);
    utf8 = XInternAtom(display, "UTF8_STRING", False);
    struct pollfd input = {.fd = STDIN_FILENO, .events = POLLIN};
    char line[8192];
    size_t used = 0;
    long next = 0;
    while (alive()) {
        alarm(5);
        if ((fps || session) && millis() >= next) {
            next = millis() + (fps ? 1000 / fps : 100);
            capture();
        }
        long wait = next - millis();
        if (poll(&input, 1, (!fps && !session) || wait > 200 ? 200 : wait > 0 ? wait : 0) <= 0)
            continue;
        ssize_t n = read(STDIN_FILENO, line + used, sizeof(line) - used);
        if (n <= 0)
            break;
        used += n;
        char *end;
        while ((end = memchr(line, '\n', used))) {
            *end = 0;
            Json *value = json_tokener_parse(line);
            if (value)
                command(value);
            json_object_put(value);
            used -= end - line + 1;
            memmove(line, end + 1, used);
        }
    }
    release();
    XCloseDisplay(display);
    return 0;
}
