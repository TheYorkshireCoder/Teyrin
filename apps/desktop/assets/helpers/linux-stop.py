"""Teyrin's Stop button on Wayland desktops.

An ordinary window cannot keep itself on top there, so this small one runs
through XWayland, where it can, and never takes the keyboard. It reads one
JSON line for each change of wording, prints {"event":"stop"} when pressed,
and closes when Teyrin does.
"""
import json
import os
import sys

os.environ["GDK_BACKEND"] = "x11"

try:
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, GLib, Gtk

    started = Gtk.init_check(sys.argv[:1])
    ok = started[0] if isinstance(started, tuple) else started
except Exception:
    ok = False


def say(**words):
    sys.stdout.write(json.dumps(words) + "\n")
    sys.stdout.flush()


if not ok or Gdk.Display.get_default() is None:
    say(event="failed")
    sys.exit(0)

STYLE = b"""
window { background: #111827; border: 1px solid #374151; }
label { color: #f9fafb; font-weight: 600; font-size: 13px; }
label.dot { color: #ef4444; font-size: 15px; }
label.hint { color: #d1d5db; font-weight: 400; font-size: 11px; }
button { background: #dc2626; color: #ffffff; border: none; border-radius: 6px;
  box-shadow: none; text-shadow: none; font-weight: 700; padding: 3px 14px; }
button:hover { background: #b91c1c; }
button label { color: #ffffff; font-weight: 700; }
"""
provider = Gtk.CssProvider()
provider.load_from_data(STYLE)
Gtk.StyleContext.add_provider_for_screen(
    Gdk.Screen.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

window = Gtk.Window(type=Gtk.WindowType.POPUP)
window.set_title("Teyrin Stop Control")
window.set_keep_above(True)
window.set_accept_focus(False)
row = Gtk.Box(spacing=10, margin=9)
dot = Gtk.Label(label="\u25cf")
dot.get_style_context().add_class("dot")
words = Gtk.Label(label="Computer control active")
hint = Gtk.Label(label="")
hint.get_style_context().add_class("hint")
hint.set_no_show_all(True)
button = Gtk.Button(label="Stop")
button.connect("clicked", lambda _button: say(event="stop"))
for part in (dot, words, hint, button):
    row.pack_start(part, False, False, 0)
window.add(row)


def place():
    monitor = Gdk.Display.get_default().get_primary_monitor() or Gdk.Display.get_default().get_monitor(0)
    area = monitor.get_workarea()
    width = window.get_preferred_width()[1]
    window.resize(width, 1)
    window.move(area.x + (area.width - width) // 2, area.y + 12)
    return False


shown = False


def read(_source, _condition):
    global shown
    line = sys.stdin.readline()
    if not line:
        Gtk.main_quit()
        return False
    try:
        change = json.loads(line)
    except ValueError:
        return True
    words.set_text(str(change.get("label", ""))[:80])
    hint.set_text(str(change.get("hint", ""))[:120])
    hint.set_visible(bool(hint.get_text()))
    window.show_all()
    place()
    GLib.idle_add(place)
    if not shown:
        shown = True
        say(event="shown")
    return True


def keep_on_top():
    if shown and window.get_window():
        window.get_window().raise_()
    return True


GLib.io_add_watch(sys.stdin, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP, read)
GLib.timeout_add(1000, keep_on_top)
Gtk.main()
