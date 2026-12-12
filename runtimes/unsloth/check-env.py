#!/usr/bin/env python3
"""Holds the trainer image's Python packages to the lock they were installed from.

    check-env.py requirements.lock [LICENSES_DIR]

The image installs requirements.lock with --no-deps, so pip checks no
requirement; this does, as `pip check` would for these packages alone: every
package in the lock is installed at its pinned version, and every requirement
of each (its markers evaluated here, no extras) is installed at a version it
allows. One is left out on purpose (XFORMERS in lock.sh). With LICENSES_DIR,
it then writes each package's license files there, one file a package.
Imports nothing that is not in the standard library or the lock.
"""

import pathlib
import re
import sys
from importlib import metadata

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name
from packaging.version import Version

# unsloth's on x86_64 alone; Unsloth runs PyTorch's SDPA attention without it
LEFT_OUT = {"xformers"}


def pins(lock):
    out = {}
    for line in open(lock, encoding="utf-8"):
        m = re.match(r"^([A-Za-z0-9._-]+)==([^ ;\\]+)", line)
        if m:
            out[canonicalize_name(m.group(1))] = m.group(2)
    return out


def main(argv):
    if len(argv) not in (1, 2):
        sys.exit(__doc__)
    pinned = pins(argv[0])
    problems = []
    for name, want in sorted(pinned.items()):
        try:
            dist = metadata.distribution(name)
        except metadata.PackageNotFoundError:
            problems.append("%s is not installed" % name)
            continue
        if Version(dist.version) != Version(want):
            problems.append("%s is %s, not the %s pinned" % (name, dist.version, want))
        for spec in dist.requires or []:
            req = Requirement(spec)
            if req.marker is not None and not req.marker.evaluate({"extra": ""}):
                continue
            dep = canonicalize_name(req.name)
            if dep in LEFT_OUT:
                continue
            if dep not in pinned:
                problems.append("%s requires %s, which the lock does not hold" % (name, spec))
                continue
            try:
                have = metadata.version(dep)
            except metadata.PackageNotFoundError:
                problems.append("%s requires %s, which is not installed" % (name, spec))
                continue
            if not req.specifier.contains(have, prereleases=True):
                problems.append("%s requires %s; %s is installed" % (name, spec, have))
    if problems:
        print("check-env: " + "\n check-env: ".join(problems), file=sys.stderr)
        return 1
    print("check-env: %d packages, each at its pin, every requirement held" % len(pinned))
    if len(argv) == 2:
        write_licenses(pinned, pathlib.Path(argv[1]))
    return 0


def write_licenses(pinned, out):
    """Each package's license, as its distribution ships it: the files its
    metadata names, or else those named like a license; and its declared
    license expression. A package that ships no license text is named."""
    out.mkdir(parents=True, exist_ok=True)
    bare = []
    for name in sorted(pinned):
        dist = metadata.distribution(name)
        files = [f for f in (dist.files or []) if f.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE", "AUTHORS"))
                 or "/licenses/" in str(f).replace("\\", "/")]
        texts = []
        for f in sorted(set(files), key=str):
            p = pathlib.Path(f.locate())
            if p.is_file():
                texts.append("==> %s <==\n%s" % (f, p.read_text(errors="replace")))
        meta = dist.metadata.get("License-Expression") or dist.metadata.get("License") or ""
        classifiers = [c for c in dist.metadata.get_all("Classifier") or [] if c.startswith("License ::")]
        if not texts:
            bare.append(name)
        (out / ("%s.txt" % name)).write_text(
            "%s %s\nLicense: %s\n%s\n\n%s" % (dist.metadata["Name"], dist.version, meta.strip(),
                                             "\n".join(classifiers), "\n\n".join(texts)), encoding="utf-8")
    print("check-env: %d licenses in %s%s" % (len(pinned), out,
          "; no license text shipped by: " + ", ".join(bare) if bare else ""))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
