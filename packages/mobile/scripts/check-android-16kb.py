#!/usr/bin/env python3
"""Checks that the native libraries in an APK or Android App Bundle load on 16 KB memory pages.

Every 64-bit library (arm64-v8a, x86_64) must have all its ELF LOAD segments aligned to at least
16 KB (0x4000), and there must be at least one, so a build that stops shipping native code, or
ships it somewhere else, does not pass by default. 32-bit libraries are not part of the
requirement. Zip alignment is checked separately: `zipalign -c -P 16` for APKs, bundletool's
`dump config` for bundles.

Usage: check-android-16kb.py <app.apk | app.aab> ...
"""
import re
import struct
import sys
import zipfile

PAGE = 0x4000
LIBRARY = re.compile(r"(?:^|/)lib/(?:arm64-v8a|x86_64)/[^/]+\.so$")
PT_LOAD = 1


def load_alignments(stream):
    """The p_align of each LOAD segment of a little-endian ELF64 file, read from its start."""
    header = stream.read(64)
    if len(header) < 64 or header[:4] != b"\x7fELF":
        raise ValueError("not an ELF file")
    if header[4] != 2 or header[5] != 1:
        raise ValueError("not a little-endian 64-bit ELF file")
    (offset,) = struct.unpack_from("<Q", header, 32)
    size, count = struct.unpack_from("<HH", header, 54)
    end = offset + size * count
    data = header + stream.read(max(0, end - len(header)))
    if size < 56 or len(data) < end:
        raise ValueError("truncated program headers")
    aligns = [
        struct.unpack_from("<Q", data, start + 48)[0]
        for start in range(offset, end, size)
        if struct.unpack_from("<I", data, start)[0] == PT_LOAD
    ]
    if not aligns:
        raise ValueError("no LOAD segment")
    return aligns


def check(path):
    seen = failed = 0
    with zipfile.ZipFile(path) as archive:
        for name in sorted(archive.namelist()):
            if not LIBRARY.search(name):
                continue
            seen += 1
            try:
                with archive.open(name) as stream:
                    smallest = min(load_alignments(stream))
            except ValueError as error:
                print(f"FAIL {name}: {error}")
                failed += 1
                continue
            if smallest < PAGE:
                print(f"FAIL {name}: a LOAD segment is aligned to {smallest:#x}, below {PAGE:#x}")
                failed += 1
            else:
                print(f"ok   {name}: LOAD segments aligned to {smallest:#x} or more")
    if not seen:
        print(f"::error::{path}: no 64-bit native library to check")
        return False
    if failed:
        print(f"::error::{path}: {failed} of {seen} 64-bit native libraries are not ready for 16 KB pages")
        return False
    print(f"{path}: all {seen} 64-bit native libraries are ready for 16 KB pages")
    return True


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    results = [check(path) for path in sys.argv[1:]]
    sys.exit(0 if all(results) else 1)
