"""Keystamp quickstart (Python 3.8+, pip install cryptography). Run:  python quickstart.py
First run asks for the license key (or reads KEYSTAMP_LICENSE_KEY). It is never taken from the
command line, where other users of the computer could see it in the process list.
`npm run snippet -- --lang python` prints this file with your server and public key filled in."""
import os
import sys
import time

from keystamp import Keystamp, LicenseError


def on_revoked(e):  # banned, expired, or offline too long (runs on a background thread)
    print(e.user_message)
    os._exit(2)


ks = Keystamp(
    "https://licenses.example.com",
    "myapp",
    "PASTE-YOUR-PUBLIC-KEY",
    app_name="My App",  # names the folder the license is remembered in
    on_revoked=on_revoked,
)

try:
    # A key was entered: check it and remember it. Later starts: the saved key, works offline too.
    typed = os.environ.get("KEYSTAMP_LICENSE_KEY") or ("" if ks.saved_key else input("License key: ").strip())
    lic = ks.activate(typed) if typed else ks.check()
except LicenseError as e:
    print(e.user_message)  # e.g. "That license key wasn't recognised. Check it for typos."
    sys.exit(1)

print(f"Licensed: {lic.plan} ({lic.kind}){', offline mode' if lic.offline else ''}")
if lic.has("export"):
    print("Export is unlocked.")

try:
    while not os.environ.get("KEYSTAMP_QUICKSTART_ONCE"):
        time.sleep(1)  # your app runs here
finally:
    ks.close()  # frees a floating seat
