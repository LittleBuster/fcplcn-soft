## @file firmware_ports.py
"""Enumerate serial devices using the same Python environment as esptool."""

import json
import sys
from pathlib import Path


## @brief Include WCH's Linux driver, omitted by pyserial 3.5's built-in globs.
def _add_wch_ports(ports):
    from serial.tools.list_ports_linux import SysFS

    known = {port.device for port in ports}
    for path in Path("/dev").glob("ttyWCH*"):
        if not path.name.removeprefix("ttyWCH").isdecimal() or str(path) in known:
            continue
        try:
            if path.is_symlink() or not path.is_char_device():
                continue
            port = SysFS(str(path))
        except (OSError, TypeError, ValueError):
            # A device removed mid-scan may have only part of its sysfs tree left.
            continue
        if port.vid is not None and port.pid is not None:
            ports.append(port)


## @brief Read USB identity fields without opening the serial ports.
def list_ports():
    from serial.tools.list_ports import comports

    ports = list(comports())
    if sys.platform == "linux":
        _add_wch_ports(ports)
    return [
        {
            "device": port.device,
            "vid": port.vid,
            "pid": port.pid,
            "serial": port.serial_number,
            "location": port.location,
            "description": port.description,
        }
        for port in ports
    ]


if __name__ == "__main__":
    print(json.dumps(list_ports()))
