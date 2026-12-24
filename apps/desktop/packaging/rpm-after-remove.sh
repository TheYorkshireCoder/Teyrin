#!/bin/sh
# RPM installs a new version first and then runs this for the old one, passing
# how many versions are left. The packager's own script ignores that and would
# take away the "teyrin" command on every update.
if [ "$1" -ge 1 ] 2>/dev/null; then
  exit 0
fi

if command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove teyrin /opt/Teyrin/teyrin || true
fi
if [ -L /usr/bin/teyrin ] && [ ! -e /usr/bin/teyrin ]; then
  rm -f /usr/bin/teyrin
fi

profile=/etc/apparmor.d/teyrin
if [ -f "$profile" ]; then
  if command -v apparmor_parser >/dev/null 2>&1; then
    apparmor_parser --remove "$profile" >/dev/null 2>&1 || true
  fi
  rm -f "$profile"
fi
