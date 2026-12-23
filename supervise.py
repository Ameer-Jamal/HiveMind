#!/usr/bin/env python3
"""Supervise the private gateway and keep its Mac awake on AC power."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from gateway import tailscale_addresses

ROOT=Path(__file__).resolve().parent

class AddressTracker:
    def __init__(self):
        self.host=None
        self.misses=0

    def update(self,addresses):
        self.misses=0 if addresses else self.misses+1
        # A transient CLI failure must not tear down a working tailnet listener.
        self.host=sorted(addresses)[0] if addresses else (self.host if self.host and self.misses<3 else '127.0.0.1')
        return self.host


def main():
    stopping=False
    child=None
    awake=None
    def stop(*_):
        nonlocal stopping
        stopping=True
        if child and child.poll() is None:child.terminate()
    def stop_child():
        if child and child.poll() is None:
            child.terminate()
            try:child.wait(timeout=10)
            except subprocess.TimeoutExpired:child.kill();child.wait()

    signal.signal(signal.SIGTERM,stop)
    signal.signal(signal.SIGINT,stop)
    # Process-scoped assertion; no global power settings or display changes.
    # -s only prevents sleep while on AC; -w releases it if this supervisor exits.
    if Path('/usr/bin/caffeinate').is_file():
        awake=subprocess.Popen(['/usr/bin/caffeinate','-s','-w',str(os.getpid())],
                               stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    tracker=AddressTracker()
    current_host=None
    try:
        while not stopping:
            host=tracker.update(tailscale_addresses())
            if child is None or child.poll() is not None or host!=current_host:
                stop_child()
                if stopping:break
                child=subprocess.Popen([sys.executable,str(ROOT/'gateway.py')],cwd=ROOT,
                    env={**os.environ,'GATEWAY_HOST':host,'GATEWAY_CONFIG':str(ROOT/'config.mac.json')})
                current_host=host
            # Notice a crashed gateway within one second rather than fifteen.
            for _ in range(15):
                if stopping or child.poll() is not None:break
                time.sleep(1)
    finally:
        stop_child()
        if awake:
            awake.terminate();awake.wait(timeout=5)

if __name__=='__main__':main()
