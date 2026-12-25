"""Teyrin's computer control on Linux.

One process per session, started and stopped by Teyrin. It reads one JSON
request a line on standard input and answers on standard output. It uses only
what desktops ship: the accessibility service (AT-SPI) to read and press
controls, and, for the pointer, keys and pictures of the screen, either the
desktop's own "allow remote control" portal (Wayland) or XTEST (X11).

It never writes a picture or typed text to disk and never tries to get round
a refusal. Losing standard input ends it, which releases everything.
"""

import base64
import json
import os
import re
import sys
import time

WAYLAND = bool(os.environ.get("WAYLAND_DISPLAY")) or (
    os.environ.get("XDG_SESSION_TYPE") == "wayland"
)
if not WAYLAND:
    os.environ["GDK_BACKEND"] = "x11"

try:
    import gi

    gi.require_version("Atspi", "2.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Atspi, Gdk, GdkPixbuf, Gio, GLib
except (ImportError, ValueError) as error:
    print(json.dumps({"event": "ready", "error": "MISSING_PARTS " + str(error)[:200]}), flush=True)
    sys.exit(0)

MAX_NAME = 160
# Never opened, clicked or typed in: they would be a shell on this computer.
TERMINALS = {
    "alacritty", "blackbox", "cool-retro-term", "deepin-terminal", "foot",
    "ghostty", "gnome-console", "gnome-terminal", "gnome-terminal-server",
    "guake", "hyper", "kgx", "kitty", "konsole", "lxterminal",
    "mate-terminal", "ptyxis", "qterminal", "rio", "sakura", "st", "tabby",
    "terminator", "terminology", "tilda", "tilix", "urxvt", "warp",
    "warp-terminal", "wezterm", "wezterm-gui", "xfce4-terminal", "xterm",
    "yakuake",
}
PRESSABLE = (
    "click", "press", "activate", "jump", "toggle", "open", "select",
    "expand or contract", "menu",
)
SKIP_ROLES = {
    Atspi.Role.FILLER, Atspi.Role.PANEL, Atspi.Role.SECTION,
    Atspi.Role.SCROLL_PANE, Atspi.Role.VIEWPORT, Atspi.Role.REDUNDANT_OBJECT,
    Atspi.Role.SEPARATOR, Atspi.Role.SPLIT_PANE, Atspi.Role.LAYERED_PANE,
    Atspi.Role.ROOT_PANE, Atspi.Role.GROUPING, Atspi.Role.UNKNOWN,
}
KEYS = {
    "Enter": 0xFF0D, "Tab": 0xFF09, "Escape": 0xFF1B, "Backspace": 0xFF08,
    "Delete": 0xFFFF, "Insert": 0xFF63, "Home": 0xFF50, "End": 0xFF57,
    "PageUp": 0xFF55, "PageDown": 0xFF56, "Up": 0xFF52, "Down": 0xFF54,
    "Left": 0xFF51, "Right": 0xFF53, "Space": 0x20, "PrintScreen": 0xFF61,
    "CapsLock": 0xFFE5,
}
MODIFIERS = {"Ctrl": 0xFFE3, "Shift": 0xFFE1, "Alt": 0xFFE9, "Win": 0xFFEB}
BUTTONS = {"left": 0x110, "right": 0x111, "middle": 0x112}

seen = []


class Refused(Exception):
    """A plain reason, sent back as it is."""


def spin(seconds):
    """Waits without holding up the desktop's own messages."""
    loop = GLib.MainContext.default()
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if not loop.iteration(False):
            time.sleep(0.004)


def wait_for(test, seconds, step=0.05):
    end = time.monotonic() + seconds
    while True:
        found = test()
        if found or time.monotonic() > end:
            return found
        spin(step)


# --- Which app is which ---------------------------------------------------


def read(path):
    try:
        with open(path, "rb") as file:
            return file.read(8192).decode("utf-8", "replace")
    except OSError:
        return ""


def parent_of(pid):
    found = re.search(r"\)\s+\S\s+(\d+)", read("/proc/%d/stat" % pid))
    return int(found.group(1)) if found else 0


def family(pid):
    """The process and everything it was started by."""
    out = []
    while pid > 1 and pid not in out and len(out) < 24:
        out.append(pid)
        pid = parent_of(pid)
    return out


TEYRIN = os.getppid()


def is_teyrin(pid):
    return TEYRIN > 1 and TEYRIN in family(pid)


def program(pid):
    command = read("/proc/%d/cmdline" % pid).split("\0")
    names = [os.path.basename(part) for part in command[:2] if part[:1] == "/" or part]
    try:
        names.insert(0, os.path.basename(os.readlink("/proc/%d/exe" % pid)))
    except OSError:
        pass
    names.append(read("/proc/%d/comm" % pid).strip())
    return [name for name in names if name]


def short_id(info):
    name = re.sub(r"\.desktop$", "", info.get_id() or "")
    name = re.sub(r"^snap\.|_\w+$", "", name)
    return name.split(".")[-1].lower()


def unit_of(pid):
    """The desktop entry a process was started from, as systemd records it."""
    group = read("/proc/%d/cgroup" % pid)
    if group == read("/proc/self/cgroup"):
        # An app opened from here is filed under Teyrin, which it is not.
        return ""
    found = re.search(r"/(?:app|snap)[.-]([^/\n]+?)(?:-\d+|@[^/\n]*|-[0-9a-f-]{36})?\.(?:scope|service)", group)
    unit = found.group(1).replace("\\x2d", "-").lower() if found else ""
    return "" if unit == "teyrin" else unit


def own_unit(_info, pid, info):
    """Files an app opened from here under its own name, as the desktop does.

    Otherwise it counts as part of Teyrin, and is taken for it later."""
    name = re.sub(r"\.desktop$", "", info.get_id() or "app")
    name = "".join(c if c.isalnum() or c in "_." else "\\x%02x" % ord(c) for c in name if ord(c) < 128)
    try:
        Gio.bus_get_sync(Gio.BusType.SESSION, None).call_sync(
            "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager", "StartTransientUnit",
            GLib.Variant("(ssa(sv)a(sa(sv)))", (
                "app-%s-%d.scope" % (name, pid), "fail",
                [("PIDs", GLib.Variant("au", [pid])), ("Slice", GLib.Variant("s", "app.slice")),
                 ("CollectMode", GLib.Variant("s", "inactive-or-failed"))], [])),
            None, Gio.DBusCallFlags.NONE, 1500, None)
    except GLib.Error:
        pass  # No systemd here: the program's own name is used instead.


_entries = {"at": 0.0, "all": []}


def entries():
    if time.monotonic() - _entries["at"] > 60:
        _entries.update(at=time.monotonic(), all=Gio.AppInfo.get_all())
    return _entries["all"]


def executable(info):
    name = os.path.basename(info.get_executable() or "")
    if name in ("env", "flatpak", "snap", "sh", "bash", "gapplication", "python3"):
        return ""
    return name


def owns(info, pid):
    """Whether a process belongs to a desktop entry."""
    unit = unit_of(pid)
    whole = re.sub(r"\.desktop$", "", info.get_id() or "").lower()
    if unit and whole and (unit == whole or unit.endswith("-" + whole) or unit.endswith(whole.replace("_", "."))):
        return True
    name = executable(info)
    names = program(pid)
    return bool(name) and any(
        name == other or other.startswith(name + ".") or other == name + "-bin"
        for other in names
    )


def entry_for(pid):
    for one in family(pid)[:6]:
        found = [info for info in entries() if info.get_id() and owns(info, one)]
        if found:
            unit = unit_of(one)
            # Settings has a hidden entry for every page; the app itself is meant.
            return min(found, key=lambda info: (
                not info.should_show(), unit not in (info.get_id() or "").lower()))
    return None


def is_terminal(pid, info=None):
    names = {name.lower() for name in program(pid)}
    if names & TERMINALS:
        return True
    info = info or entry_for(pid)
    categories = (info.get_categories() or "") if info and hasattr(info, "get_categories") else ""
    return "TerminalEmulator" in categories.split(";")


def label(pid):
    """A name the owner knows, with the program's own beside it.

    The second half never changes with the language or the window, so the
    rules that single out mail, browsers and settings can rely on it.
    """
    info = entry_for(pid)
    names = program(pid)
    own = short_id(info) if info else (names[0] if names else "")
    shown = (info.get_name() or "") if info else ""
    if shown and own and shown.lower() != own:
        return "%s (%s)" % (shown, own)
    return shown or own


# --- The window being worked in -------------------------------------------


def safe(call, *args, default=None):
    try:
        return call(*args)
    except (GLib.Error, RuntimeError, TypeError):
        return default


def has(node, state):
    states = safe(node.get_state_set)
    return bool(states and states.contains(state))


def children(node, limit=400):
    for index in range(min(limit, safe(node.get_child_count, default=0) or 0)):
        child = safe(node.get_child_at_index, index)
        if child:
            yield child


def windows():
    for app in children(Atspi.get_desktop(0)):
        pid = safe(app.get_process_id, default=0) or 0
        if not pid or pid == os.getpid():
            continue
        name = (safe(app.get_name) or "").lower()
        if name in ("gnome-shell", "mutter-x11-frames", "xdg-desktop-portal-gtk", "ibus-extension-gtk3"):
            continue
        for window in children(app, 60):
            yield pid, window


def x_window(pid=None):
    """X11 only: the frontmost window, or the topmost one of a process."""
    if WAYLAND:
        return None
    gi.require_version("GdkX11", "3.0")
    from gi.repository import GdkX11  # noqa: F401

    screen = Gdk.Screen.get_default()
    stack = list(screen.get_window_stack() or [])
    if pid is None:
        front = screen.get_active_window()
        return front
    for window in reversed(stack):
        if x_pid(window) == pid:
            return window
    return None


_x = {}


def x_numbers(window, name, most):
    """The numbers in a window's property. Asked of the X library itself: Gdk's own call can't be used from Python."""
    import ctypes

    if not _x:
        library = ctypes.CDLL("libX11.so.6")
        library.XOpenDisplay.restype = ctypes.c_void_p
        library.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        library.XInternAtom.restype = ctypes.c_ulong
        library.XFree.argtypes = [ctypes.c_void_p]
        library.XGetWindowProperty.argtypes = [
            ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long,
            ctypes.c_long, ctypes.c_int, ctypes.c_ulong,
        ] + [ctypes.c_void_p] * 5
        # A window can close while it is asked about; the default is to exit.
        handler = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda *_: 0)
        library.XSetErrorHandler.argtypes = [ctypes.c_void_p]
        library.XSetErrorHandler.restype = ctypes.c_void_p
        display = library.XOpenDisplay(None)
        if not display:
            return []
        _x.update(library=library, display=display, handler=handler)
    library = _x["library"]
    kind, length, count, after = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong()
    data = ctypes.POINTER(ctypes.c_ulong)()
    before = library.XSetErrorHandler(ctypes.cast(_x["handler"], ctypes.c_void_p))
    try:
        failed = library.XGetWindowProperty(
            _x["display"], window.get_xid(),
            library.XInternAtom(_x["display"], name, 0), 0, most, 0, 6,
            ctypes.byref(kind), ctypes.byref(length), ctypes.byref(count),
            ctypes.byref(after), ctypes.byref(data))
    finally:
        library.XSetErrorHandler(before)
    if failed or not data:
        return []
    found = [int(data[index]) & 0xFFFFFFFF for index in range(min(count.value, most))]
    library.XFree(data)
    return found


def x_pid(window):
    return (x_numbers(window, b"_NET_WM_PID", 1) or [0])[0]


def x_shadow(on_screen, window):
    """The see-through edge an app draws round itself, where its controls'
    positions are counted from inside that edge (GTK 4) and not from outside."""
    edges = x_numbers(on_screen, b"_GTK_FRAME_EXTENTS", 4)
    box = rect(window, Atspi.CoordType.WINDOW) if len(edges) == 4 else None
    if not box:
        return 0, 0
    inside = on_screen.get_width() * scale() - edges[0] - edges[1]
    return (edges[0], edges[2]) if box["width"] <= inside + 2 else (0, 0)


def active(expected=None):
    """The window in front, as (process, accessible window)."""
    found = []
    for pid, window in windows():
        if has(window, Atspi.StateType.ACTIVE):
            found.append((pid, window))
    if not found:
        return 0, None
    if expected:
        for pid, window in found:
            if pid == expected:
                return pid, window
    return found[-1]


def rect(node, kind):
    box = safe(node.get_extents, kind)
    if not box or box.width <= 0 or box.height <= 0:
        return None
    if min(box.x, box.y) < -20000 or max(box.x, box.y) > 60000:
        return None
    return {"x": box.x, "y": box.y, "width": box.width, "height": box.height}


def scale():
    display = Gdk.Display.get_default()
    monitor = display and (display.get_primary_monitor() or display.get_monitor(0))
    return monitor.get_scale_factor() if monitor else 1


def origin(pid, window):
    """Where the window's top left corner is on screen, or None.

    Wayland does not tell anybody, so there a window's controls are pressed
    by name instead and nothing here pretends to know a position.
    """
    if WAYLAND:
        return None
    on_screen = x_window(pid)
    if on_screen is None:
        return None
    _ok, x, y = on_screen.get_origin()
    left, top = x_shadow(on_screen, window)
    return x * scale() + left, y * scale() + top


def describe(pid, window):
    if not window:
        return {"bounds": {"x": 0, "y": 0, "width": 0, "height": 0},
                "processId": pid, "processName": label(pid) if pid else "",
                "title": "", "uipiBlocked": False}
    box = rect(window, Atspi.CoordType.WINDOW) or {"x": 0, "y": 0, "width": 0, "height": 0}
    at = origin(pid, window)
    box["x"], box["y"] = at or (0, 0)
    return {"bounds": box, "processId": pid, "processName": label(pid),
            "title": (safe(window.get_name) or "")[:300], "uipiBlocked": False}


def monitors():
    if WAYLAND:
        width, height = control.size
        boxes = [(0, 0, width, height, 1, "Shared screen", True)]
    else:
        display = Gdk.Display.get_default()
        boxes = []
        for index in range(display.get_n_monitors()):
            monitor = display.get_monitor(index)
            g, s = monitor.get_geometry(), monitor.get_scale_factor()
            boxes.append((g.x * s, g.y * s, g.width * s, g.height * s, 1,
                          monitor.get_model() or "Display", monitor.is_primary()))
        if boxes and not any(box[6] for box in boxes):
            boxes[0] = boxes[0][:6] + (True,)
    out = []
    for index, (x, y, width, height, dpi, name, primary) in enumerate(boxes):
        bounds = {"x": x, "y": y, "width": width, "height": height}
        out.append({"dpiScale": dpi, "id": "display-%d" % (index + 1), "logicalBounds": bounds,
                    "name": name, "physicalBounds": bounds, "primary": primary})
    return out


def check(expected):
    """Refuses to act unless the right window has the keyboard."""
    pid, window = active(expected)
    if not window:
        raise Refused("Teyrin can't tell which window is in front, so nothing was sent. The app may not support accessibility.")
    if is_teyrin(pid):
        raise Refused("Teyrin does not click or type in its own window. Open the app again first.")
    if expected and pid != expected:
        raise Refused("Another window came to the front, so nothing was sent. Open the app again first.")
    if is_terminal(pid):
        raise Refused("Teyrin does not type or click in terminals or script tools. Commands run from the Code screen instead.")
    return pid, window


# --- Reading a window -------------------------------------------------------


def text_of(node):
    name = safe(node.get_name) or ""
    if not name.strip() and Atspi.Role.PASSWORD_TEXT != safe(node.get_role):
        count = safe(Atspi.Text.get_character_count, node, default=0) or 0
        if count > 0:
            name = safe(Atspi.Text.get_text, node, 0, min(count, MAX_NAME)) or ""
    if not name.strip():
        name = safe(node.get_description) or ""
    return re.sub(r"[\s\ufffc]+", " ", name).strip()[:MAX_NAME]


def action_of(node):
    names = []
    for index in range(min(8, safe(Atspi.Action.get_n_actions, node, default=0) or 0)):
        names.append((safe(Atspi.Action.get_action_name, node, index) or "").lower())
    for wanted in PRESSABLE:
        if wanted in names:
            return names.index(wanted)
    return None


_waited = set()


def inspect(request):
    result = look(request)
    pid = result["window"]["processId"]
    # Browsers and Electron apps only start describing themselves when asked.
    if not result["elements"] and pid and pid not in _waited and request["maxElements"] > 1 and not is_teyrin(pid):
        _waited.add(pid)
        wait_for(lambda: result.update(look(request)) or result["elements"], 4, 0.4)
    return result


def look(request):
    pid, window = active(request.get("pid"))
    if window is None:
        return {"elements": [], "truncated": False, "window": describe(0, None), "monitors": monitors()}
    if is_teyrin(pid):
        return {"elements": [], "truncated": False, "window": describe(pid, window), "monitors": monitors()}
    del seen[:]
    # Otherwise the library answers from what it remembers of an earlier look.
    safe(window.clear_cache)
    limit, depth_limit = request["maxElements"], request["maxDepth"] * 12
    at = origin(pid, window)
    elements, truncated = [], False
    queue, visited = [(window, 0, None)], 0
    end = time.monotonic() + 6
    while queue:
        node, depth, holder = queue.pop(0)
        visited += 1
        if visited > 4000 or time.monotonic() > end:
            truncated = True
            break
        role = safe(node.get_role, default=Atspi.Role.UNKNOWN)
        shown = node is window or (has(node, Atspi.StateType.SHOWING) and has(node, Atspi.StateType.VISIBLE))
        if not shown:
            continue
        name = text_of(node)
        press = action_of(node)
        useful = node is not window and (
            press is not None or has(node, Atspi.StateType.EDITABLE)
            or (name and role not in SKIP_ROLES))
        if useful and holder and name and elements[holder - 1]["name"] == name:
            # A button's own label, or the working part inside a wrapper.
            if press is not None and action_of(seen[holder - 1][1]) is None:
                seen[holder - 1] = (pid, node)
            useful = False
        if useful:
            if len(elements) >= limit:
                truncated = True
                break
            box = rect(node, Atspi.CoordType.WINDOW)
            placed = bool(at and box)
            if placed:
                box["x"] += at[0]
                box["y"] += at[1]
            box = box or {"x": 0, "y": 0, "width": 0, "height": 0}
            seen.append((pid, node))
            item = {
                "bounds": box,
                "center": {"x": box["x"] + box["width"] // 2, "y": box["y"] + box["height"] // 2},
                "controlType": safe(node.get_role_name) or "control",
                "depth": min(depth, 10),
                "enabled": has(node, Atspi.StateType.SENSITIVE) or has(node, Atspi.StateType.ENABLED),
                "index": len(elements) + 1,
                "name": name,
                "placed": placed,
            }
            if role == Atspi.Role.PASSWORD_TEXT:
                item["isPassword"] = True
            elements.append(item)
            holder = len(elements)
        if depth < depth_limit:
            many = safe(node.get_child_count, default=0) or 0
            queue.extend((child, depth + 1, holder) for child in children(node, 300 if many < 2000 else 60))
    return {"elements": elements, "truncated": truncated,
            "window": describe(pid, window), "monitors": monitors()}


def press(request):
    """Presses a control from the last reading, wherever it is on screen."""
    pid, _window = check(request.get("pid"))
    index = request["index"]
    if not 1 <= index <= len(seen):
        raise Refused("That control is not in the last reading of the window. Look again first.")
    owner, node = seen[index - 1]
    if owner != pid:
        raise Refused("That control belongs to another window. Look again first.")
    if request.get("name") is not None and text_of(node) != request["name"]:
        raise Refused("That control has changed since it was read. Look again first.")
    if not (has(node, Atspi.StateType.SHOWING) and has(node, Atspi.StateType.SENSITIVE)):
        raise Refused("That control is no longer available. Look again first.")
    action = action_of(node)
    if action is not None and not has(node, Atspi.StateType.EDITABLE):
        if not safe(Atspi.Action.do_action, node, action, default=False):
            raise Refused("The app did not accept that. Take a screenshot and click by position instead.")
        return "pressed"
    if safe(Atspi.Component.grab_focus, node, default=False):
        return "focused"
    raise Refused("That control can't be pressed by number. Take a screenshot and click by position instead.")


# --- Opening an app ---------------------------------------------------------


def find_app(wanted):
    plain = wanted.casefold().strip()
    best = []
    for info in entries():
        own = short_id(info)
        shown = info.should_show()
        names = {(info.get_name() or "").casefold(), (info.get_display_name() or "").casefold(),
                 own, executable(info).casefold(),
                 (safe(info.get_string, "Name") or "").casefold()}
        generic = (safe(info.get_generic_name) or "").casefold()
        if plain in names:
            best.append((0 if shown else 1, info))
        elif generic and plain == generic and shown:
            best.append((2, info))
        elif shown and any(name.startswith(plain + " ") or name.endswith(" " + plain) for name in names if name):
            best.append((3, info))
    return min(best, key=lambda pair: pair[0])[1] if best else None


def in_front(info):
    pid, window = active()
    if window and not is_teyrin(pid) and any(owns(info, one) for one in family(pid)[:6]):
        return pid, window
    return None


def open_app(request):
    info = find_app(request["name"])
    if not info:
        raise Refused('There is no app called "%s" on this computer.' % request["name"])
    terminal = "TerminalEmulator" in (safe(info.get_categories) or "").split(";")
    if terminal or {short_id(info), executable(info).lower()} & TERMINALS:
        raise Refused("Teyrin does not open terminals or script tools (%s). Commands run from the Code screen instead." % info.get_name())
    already = any(owns(info, one) for pid, _window in windows() for one in family(pid)[:6])
    if already:
        found = in_front(info)
    else:
        try:
            # Not tied to this helper: what the app prints must not reach the
            # answers here, and it must not end when this does.
            info.launch_uris_as_manager(
                [], None,
                GLib.SpawnFlags.SEARCH_PATH | GLib.SpawnFlags.STDOUT_TO_DEV_NULL
                | GLib.SpawnFlags.STDERR_TO_DEV_NULL,
                None, None, own_unit, info)
        except GLib.Error as error:
            raise Refused("%s could not be opened: %s" % (info.get_name(), error.message[:160]))
        found = wait_for(lambda: in_front(info), 6)
    if not found:
        bring_forward(info)
        found = wait_for(lambda: in_front(info), 14)
    if not found:
        raise Refused("%s was started but did not come to the front. Bring its window forward, then try again." % info.get_name())
    return found, info.get_name()


def bring_forward(info):
    """Asks the desktop, as a person would, to switch to an app."""
    if not WAYLAND:
        for window in reversed(list(Gdk.Screen.get_default().get_window_stack() or [])):
            pid = x_pid(window)
            if pid and any(owns(info, one) for one in family(pid)[:6]):
                window.focus(Gdk.CURRENT_TIME)
                Gdk.Display.get_default().flush()
                return
        return
    # The desktop's own search, which opens from the Super key everywhere.
    control.key(MODIFIERS["Win"], True)
    control.key(MODIFIERS["Win"], False)
    spin(0.9)
    control.text(info.get_name())
    spin(0.9)
    control.key(KEYS["Enter"], True)
    control.key(KEYS["Enter"], False)


def focus(request):
    """Puts a running app back in front and says what is there now."""
    wanted = request["pid"]
    pid, window = active(wanted)
    if pid == wanted:
        return describe(pid, window)
    if not any(owner == wanted for owner, _window in windows()):
        return describe(pid, window)
    if not WAYLAND:
        found = x_window(wanted)
        if found:
            found.focus(Gdk.CURRENT_TIME)
            Gdk.Display.get_default().flush()
    else:
        # The app was in front just before Teyrin's approval card.
        control.key(MODIFIERS["Alt"], True)
        control.key(KEYS["Tab"], True)
        control.key(KEYS["Tab"], False)
        spin(0.15)
        control.key(MODIFIERS["Alt"], False)
    if not wait_for(lambda: active(wanted)[0] == wanted, 1.5):
        info = entry_for(wanted)
        if info:
            bring_forward(info)
            wait_for(lambda: active(wanted)[0] == wanted, 5)
    pid, window = active(wanted)
    return describe(pid, window)


# --- Pointer, keys and pictures --------------------------------------------


class X11:
    size = (0, 0)

    def start(self, _token):
        if not Gdk.Display.get_default():
            raise Refused("Teyrin can't reach this desktop's display.")
        return None

    def move(self, x, y):
        Atspi.generate_mouse_event(int(x), int(y), "abs")

    def button(self, code, down, x, y):
        number = {0x110: 1, 0x112: 2, 0x111: 3}[code]
        Atspi.generate_mouse_event(int(x), int(y), "b%d%s" % (number, "p" if down else "r"))

    def scroll(self, dx, dy):
        x, y = self.pointer()
        for amount, back, forward in ((dy, 4, 5), (dx, 6, 7)):
            for _ in range(min(40, abs(amount))):
                Atspi.generate_mouse_event(x, y, "b%dc" % (forward if amount > 0 else back))

    def pointer(self):
        _screen, x, y = Gdk.Display.get_default().get_default_seat().get_pointer().get_position()
        return x * scale(), y * scale()

    def key(self, symbol, down):
        code = self.code(symbol)
        Atspi.generate_keyboard_event(code, None, Atspi.KeySynthType.PRESS if down else Atspi.KeySynthType.RELEASE)

    def code(self, symbol):
        found = Gdk.Keymap.get_for_display(Gdk.Display.get_default()).get_entries_for_keyval(symbol)
        if found[0] and found[1]:
            return found[1][0].keycode
        raise Refused("This keyboard layout has no such key.")

    def text(self, words):
        for word in re.findall(r"\n|\t|[^\n\t]{1,20}", words):
            if word in "\n\t":
                symbol = KEYS["Enter" if word == "\n" else "Tab"]
                self.key(symbol, True)
                self.key(symbol, False)
            else:
                Atspi.generate_keyboard_event(0, word, Atspi.KeySynthType.STRING)
            spin(0.02)

    def picture(self):
        root = Gdk.get_default_root_window()
        s = scale()
        shot = Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height())
        if not shot:
            raise Refused("The screen could not be read.")
        self.size = (root.get_width() * s, root.get_height() * s)
        return shot


class Portal:
    """The desktop asks the owner, and shows its own sign while it is on."""

    PATH = "/org/freedesktop/portal/desktop"
    NAME = "org.freedesktop.portal.Desktop"
    REMOTE = "org.freedesktop.portal.RemoteDesktop"
    CAST = "org.freedesktop.portal.ScreenCast"

    def __init__(self):
        self.session = None
        self.size = (0, 0)
        self.count = 0
        self.sink = None

    def ask(self, interface, method, build, seconds):
        self.count += 1
        token = "teyrin%d_%d" % (os.getpid(), self.count)
        sender = self.bus.get_unique_name()[1:].replace(".", "_")
        path = "%s/request/%s/%s" % (self.PATH, sender, token)
        answer = []
        watch = self.bus.signal_subscribe(
            self.NAME, "org.freedesktop.portal.Request", "Response", path, None,
            Gio.DBusSignalFlags.NO_MATCH_RULE & 0,
            lambda *found: answer.append(found[5].unpack()))
        try:
            self.bus.call_sync(self.NAME, self.PATH, interface, method, build(token),
                               None, Gio.DBusCallFlags.NONE, 20000, None)
            wait_for(lambda: answer, seconds)
        except GLib.Error as error:
            if "UnknownMethod" in error.message or "UnknownInterface" in error.message or "No such interface" in error.message:
                raise Refused("NO_PORTAL")
            raise Refused("The desktop refused: %s" % error.message[:200])
        finally:
            self.bus.signal_unsubscribe(watch)
        if not answer:
            raise Refused("NOT_ALLOWED")
        code, results = answer[0]
        if code != 0:
            raise Refused("NOT_ALLOWED")
        return results

    def start(self, token):
        gi.require_version("Gst", "1.0")
        from gi.repository import Gst

        Gst.init(None)
        self.Gst = Gst
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        v = GLib.Variant
        made = self.ask(self.REMOTE, "CreateSession", lambda handle: v("(a{sv})", ({
            "handle_token": v("s", handle), "session_handle_token": v("s", "teyrin%d" % os.getpid())},)), 20)
        self.session = made["session_handle"]
        self.bus.signal_subscribe(
            self.NAME, "org.freedesktop.portal.Session", "Closed", self.session, None,
            Gio.DBusSignalFlags.NONE, lambda *_: ended("The desktop's own Stop was used"))
        wanted = {"types": v("u", 3), "persist_mode": v("u", 1)}
        if token:
            wanted["restore_token"] = v("s", token)
        self.ask(self.REMOTE, "SelectDevices", lambda handle: v("(oa{sv})", (self.session, dict(
            wanted, handle_token=v("s", handle)))), 20)
        self.ask(self.CAST, "SelectSources", lambda handle: v("(oa{sv})", (self.session, {
            "handle_token": v("s", handle), "types": v("u", 1), "multiple": v("b", False),
            "cursor_mode": v("u", 1)})), 20)
        started = self.ask(self.REMOTE, "Start", lambda handle: v("(osa{sv})", (
            self.session, "", {"handle_token": v("s", handle)})), 110)
        if started.get("devices", 0) & 3 != 3 or not started.get("streams"):
            raise Refused("NOT_ALLOWED")
        self.node, about = started["streams"][0]
        self.size = tuple(about.get("size", (0, 0)))
        self.stream()
        return started.get("restore_token")

    def stream(self):
        reply, handles = self.bus.call_with_unix_fd_list_sync(
            self.NAME, self.PATH, self.CAST, "OpenPipeWireRemote",
            GLib.Variant("(oa{sv})", (self.session, {})), None, Gio.DBusCallFlags.NONE, 20000, None, None)
        handle = handles.get(reply.unpack()[0])
        self.pipe = self.Gst.parse_launch(
            "pipewiresrc fd=%d path=%d always-copy=true keepalive-time=250 ! videoconvert ! "
            "video/x-raw,format=RGB ! appsink name=out max-buffers=1 drop=true sync=false" % (handle, self.node))
        self.sink = self.pipe.get_by_name("out")
        self.pipe.set_state(self.Gst.State.PLAYING)

    def send(self, method, kinds, *values):
        self.bus.call_sync(self.NAME, self.PATH, self.REMOTE, method,
                           GLib.Variant("(oa{sv}%s)" % kinds, (self.session, {}) + values),
                           None, Gio.DBusCallFlags.NONE, 5000, None)

    def move(self, x, y):
        self.send("NotifyPointerMotionAbsolute", "udd", self.node, float(x), float(y))

    def button(self, code, down, x, y):
        self.move(x, y)
        self.send("NotifyPointerButton", "iu", code, 1 if down else 0)

    def scroll(self, dx, dy):
        for amount, axis in ((dy, 0), (dx, 1)):
            if amount:
                self.send("NotifyPointerAxisDiscrete", "ui", axis, max(-40, min(40, amount)))

    def key(self, symbol, down):
        self.send("NotifyKeyboardKeysym", "iu", symbol, 1 if down else 0)

    def text(self, words):
        for letter in words:
            code = {"\n": KEYS["Enter"], "\t": KEYS["Tab"]}.get(letter) or Gdk.unicode_to_keyval(ord(letter))
            self.key(code, True)
            self.key(code, False)
            time.sleep(0.004)

    def picture(self):
        sample = None
        end = time.monotonic() + 5
        while time.monotonic() < end:
            # Take the newest frame, not one from before the last action.
            newer = self.sink.emit("try-pull-sample", 300 * self.Gst.MSECOND)
            if newer:
                sample = newer
                break
            spin(0.02)
        if not sample:
            raise Refused("The desktop did not send a picture of the screen.")
        shape = sample.get_caps().get_structure(0)
        width, height = shape.get_value("width"), shape.get_value("height")
        buffer = sample.get_buffer()
        ok, view = buffer.map(self.Gst.MapFlags.READ)
        if not ok:
            raise Refused("The picture of the screen could not be read.")
        try:
            row = len(view.data) // height
            shot = GdkPixbuf.Pixbuf.new_from_bytes(
                GLib.Bytes.new(bytes(view.data)), GdkPixbuf.Colorspace.RGB, False, 8, width, height, row)
        finally:
            buffer.unmap(view)
        if self.size[0] <= 0:
            self.size = (width, height)
        return shot

    def stop(self):
        if self.sink:
            self.pipe.set_state(self.Gst.State.NULL)
        if self.session:
            safe(self.bus.call_sync, self.NAME, self.session, "org.freedesktop.portal.Session",
                 "Close", None, None, Gio.DBusCallFlags.NONE, 2000, None)


control = Portal() if WAYLAND else X11()


def screenshot(request):
    pid, window = active(request.get("pid"))
    shot = control.picture()
    width, height = control.size
    # One dot in the picture is one place to click.
    if (shot.get_width(), shot.get_height()) != (width, height):
        shot = shot.scale_simple(width, height, GdkPixbuf.InterpType.BILINEAR)
    region = request.get("region")
    about = describe(pid, window)
    if not region and request.get("scope") == "window" and not WAYLAND and window:
        region = dict(about["bounds"], whole=True)
    if region:
        left, top = max(0, int(region["x"])), max(0, int(region["y"]))
        wide = min(width, int(region["x"] + region["width"])) - left
        tall = min(height, int(region["y"] + region["height"])) - top
        if wide < 2 or tall < 2:
            raise Refused("That part is outside the screen.")
        part = shot.new_subpixbuf(left, top, wide, tall)
        if region.get("whole"):
            # Everything stays where it is, with the other windows left out.
            blank = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, width, height)
            blank.fill(0x202020FF)
            part.copy_area(0, 0, wide, tall, blank, left, top)
            shot = blank
        else:
            grow = min(3, 1600 / max(wide, tall))
            shot = part.scale_simple(max(1, int(wide * grow)), max(1, int(tall * grow)), GdkPixbuf.InterpType.BILINEAR)
    ok, data = shot.save_to_bufferv("png", [], [])
    if not ok:
        raise Refused("The picture of the screen could not be made.")
    return {"png": base64.b64encode(data).decode("ascii"), "width": shot.get_width(),
            "height": shot.get_height(), "window": about, "monitors": monitors()}


def act(request, run):
    pid, window = check(request.get("pid"))
    run()
    spin(0.12)
    now, front = active(request.get("pid"))
    return describe(now, front) if front else describe(pid, window)


def click(request):
    x, y, code = request["x"], request["y"], BUTTONS[request["button"]]

    def run():
        control.move(x, y)
        spin(0.05)
        for _ in range(request["count"]):
            control.button(code, True, x, y)
            spin(0.03)
            control.button(code, False, x, y)
            spin(0.04)

    return act(request, run)


def drag(request):
    def run():
        x, y, tx, ty = (request[name] for name in ("x", "y", "toX", "toY"))
        control.move(x, y)
        spin(0.08)
        control.button(0x110, True, x, y)
        try:
            for step in range(1, 21):
                control.move(x + (tx - x) * step / 20, y + (ty - y) * step / 20)
                spin(0.015)
            spin(0.1)
        finally:
            control.button(0x110, False, tx, ty)

    return act(request, run)


def scroll(request):
    def run():
        if request.get("x") is not None:
            control.move(request["x"], request["y"])
            spin(0.04)
        control.scroll(request["dx"], request["dy"])

    return act(request, run)


def on_keyboard(letter):
    if letter in "\n\t":
        return True
    found = Gdk.Keymap.get_for_display(Gdk.Display.get_default()).get_entries_for_keyval(
        Gdk.unicode_to_keyval(ord(letter)))
    # Only plain and shifted places: anything further needs a key we don't hold.
    return bool(found[0]) and any(key.group == 0 and key.level < 2 for key in found[1])


def focused(window):
    queue, end = [window], time.monotonic() + 3
    while queue and time.monotonic() < end:
        node = queue.pop(0)
        if node is not window and has(node, Atspi.StateType.FOCUSED) and has(node, Atspi.StateType.EDITABLE):
            return node
        queue.extend(child for child in children(node, 200) if has(child, Atspi.StateType.SHOWING))
    return None


def insert(window, words):
    """Puts in letters the keyboard layout has no key for, through the app."""
    node = focused(window)
    if node:
        before = safe(Atspi.Text.get_character_count, node, default=0) or 0
        at = safe(Atspi.Text.get_caret_offset, node, default=-1)
        at = before if at is None or at < 0 else at
        safe(Atspi.EditableText.insert_text, node, at, words, len(words.encode("utf-8")))
        if wait_for(lambda: (safe(Atspi.Text.get_character_count, node, default=0) or 0) >= before + len(words), 1):
            safe(Atspi.Text.set_caret_offset, node, at + len(words))
            return
    raise Refused(
        'This keyboard layout has no key for "%s" and the app would not take it another way, so typing stopped there. '
        "Everything before it was typed." % words[:20])


def type_text(request):
    def run():
        for plain, other in runs(request["text"]):
            if plain:
                control.text(plain)
                spin(0.05)
            if other:
                insert(active(request.get("pid"))[1], other)

    return act(request, run)


def runs(words):
    """Splits text into (letters with a key, letters without one) pairs."""
    out, plain, other = [], "", ""
    for letter in words:
        if on_keyboard(letter):
            if other:
                out.append((plain, other))
                plain = other = ""
            plain += letter
        else:
            other += letter
    return out + [(plain, other)]


def press_key(request):
    name = request["key"]
    if name in KEYS:
        symbol = KEYS[name]
    elif re.fullmatch(r"F([1-9]|1[0-9]|2[0-4])", name):
        symbol = 0xFFBD + int(name[1:])
    else:
        symbol = Gdk.unicode_to_keyval(ord(name.lower()))
    held = [MODIFIERS[name] for name in request["modifiers"]]

    def run():
        down = []
        try:
            for code in held + [symbol]:
                control.key(code, True)
                down.append(code)
                time.sleep(0.01)
        finally:
            for code in reversed(down):
                control.key(code, False)

    return act(request, run)


def aim(request):
    pid, window = active(request["pid"])
    return describe(pid, window) if pid == request["pid"] else None


def opened(request):
    (pid, window), name = open_app(request)
    return {"name": name, "window": describe(pid, window)}


def pressed(request):
    how = press(request)
    spin(0.15)
    pid, window = active(request.get("pid"))
    return {"how": how, "window": describe(pid, window)}


COMMANDS = {
    "aim": aim, "click": click, "drag": drag, "focus": focus, "inspect": inspect,
    "key": press_key, "open": opened, "press": pressed, "screenshot": screenshot,
    "scroll": scroll, "type": type_text,
}


# --- Talking to Teyrin ------------------------------------------------------


def say(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def ended(reason):
    say({"event": "stopped", "reason": reason})
    finish()


accessibility = {"was": None}


def switch_descriptions_on():
    """Some apps only describe their controls while this is switched on."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        where = ("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties")
        was = bus.call_sync(*where, "Get", GLib.Variant("(ss)", ("org.a11y.Status", "IsEnabled")),
                            None, Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
        accessibility["was"] = was
        if not was:
            set_accessibility(True)
    except GLib.Error:
        pass


def set_accessibility(on):
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", "Set",
                  GLib.Variant("(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", on))),
                  None, Gio.DBusCallFlags.NONE, 3000, None)


def finish():
    if accessibility["was"] is False:
        safe(set_accessibility, False)
    if WAYLAND:
        control.stop()
    os._exit(0)


def handle(line):
    request = json.loads(line)
    try:
        say({"id": request["id"], "ok": True, "result": COMMANDS[request["op"]](request)})
    except Refused as error:
        say({"id": request["id"], "ok": False, "error": str(error)})
    except Exception as error:  # noqa: BLE001 - reported, never hidden
        say({"id": request["id"], "ok": False, "error": "%s: %s" % (type(error).__name__, str(error)[:300])})


def main():
    first = json.loads(sys.stdin.readline() or "{}")
    switch_descriptions_on()
    Atspi.init()
    try:
        token = control.start(first.get("token"))
    except Refused as error:
        say({"event": "ready", "error": str(error)})
        finish()
    except (ImportError, ValueError, GLib.Error) as error:
        say({"event": "ready", "error": "MISSING_PARTS " + str(error)[:200]})
        finish()
    say({"event": "ready", "token": token, "wayland": WAYLAND})
    pending = [b""]

    def readable(_channel, condition):
        data = b"" if condition & GLib.IOCondition.HUP and not condition & GLib.IOCondition.IN else os.read(0, 65536)
        if not data:
            finish()
        pending[0] += data
        while b"\n" in pending[0]:
            line, pending[0] = pending[0].split(b"\n", 1)
            handle(line.decode("utf-8"))
        return True

    os.set_blocking(0, True)
    GLib.io_add_watch(0, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP, readable)
    GLib.MainLoop().run()


main()
