#!/usr/bin/env python3
"""Synthetic Android fixture smoke test via adb/UIAutomator; no backend or secrets."""
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

APP_ID = "com.verdantpos.cloudpilot.android"
APK = Path("native-pilot/android/android/app/build/outputs/apk/release/app-release.apk")


def adb(*args, timeout=40):
    return subprocess.run(["adb", *args], check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, timeout=timeout).stdout


def snapshot():
    adb("shell", "uiautomator", "dump", "/sdcard/verdant-window.xml")
    data = adb("exec-out", "cat", "/sdcard/verdant-window.xml")
    return ET.fromstring(data)


def node_text(node):
    return " ".join((node.get("text", ""), node.get("content-desc", ""))).casefold()


def wait_for(label, timeout=45):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            root = snapshot()
            found = [n for n in root.iter("node") if label.casefold() in node_text(n)]
            if found:
                return root, found[0]
        except (subprocess.SubprocessError, ET.ParseError) as exc:
            last_error = exc
        time.sleep(1)
    raise AssertionError(f"Timed out waiting for {label!r}; last error: {last_error}")


def tap(label):
    _, node = wait_for(label)
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    if not match:
        raise AssertionError(f"No clickable bounds for {label!r}")
    left, top, right, bottom = map(int, match.groups())
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
    print("Tapped:", label, flush=True)


def absent(root, label):
    if any(label.casefold() in node_text(n) for n in root.iter("node")):
        raise AssertionError(f"Unexpectedly visible: {label}")


def main():
    if not APK.is_file():
        raise FileNotFoundError(f"Expected synthetic release APK at {APK}")
    print(adb("install", "-r", str(APK), timeout=120).strip(), flush=True)
    adb("shell", "am", "start", "-W", "-n", APP_ID + "/.MainActivity", timeout=60)
    wait_for("Verdant POS Cloud Pilot", timeout=90)
    tap("Enter demo shop")
    wait_for("Demo rice • Stock: 10")
    tap("View sample photo")
    wait_for("Sample photo shown")
    tap("Record demo sale")
    wait_for("Demo receipt 001 • Stock: 8")
    tap("Retry same demo sale")
    wait_for("Demo receipt 001 • Stock: 8")
    tap("Sign out")
    root, _ = wait_for("Enter demo shop")
    absent(root, "Sample photo shown")
    absent(root, "Demo shop inventory")
    tap("Enter demo shop")
    root, _ = wait_for("Demo rice • Stock: 10")
    absent(root, "Sample photo shown")
    absent(root, "Demo receipt 001")
    print("PASS: synthetic login, stock, photo, sale replay and sign-out reset", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (AssertionError, FileNotFoundError, subprocess.SubprocessError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        raise SystemExit(1)
