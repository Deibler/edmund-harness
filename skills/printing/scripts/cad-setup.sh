#!/bin/bash
# The shared CAD environment every conversation designs with.
#
#   skills/printing/scripts/cad-setup.sh           create or update it
#   skills/printing/scripts/cad-setup.sh --check   change nothing, only verify
#
# It lives in one folder, ~/.edmund/cad, and the interpreter to run design
# scripts with is ~/.edmund/cad/bin/python. Python itself is installed inside
# that folder (uv's own build), so a Homebrew upgrade of python cannot break
# it. Running this again is safe: when everything already matches the pins
# below it installs nothing and only runs the checks.
#
# Exit status: 0 when every package imports and the smoke test passes,
# non-zero otherwise.
set -euo pipefail

ENV_DIR="${EDMUND_CAD_ENV:-$HOME/.edmund/cad}"
PYTHON_SERIES="3.13"
UV="${UV:-/opt/homebrew/bin/uv}"
MODE="${1:-install}"

# What the toolkit is built on. These are the names to change when upgrading;
# the full list below (made with `uv pip compile`) pins what they pull in.
#   build123d       the CAD kernel (OCCT): fillets, text, sweeps, STEP
#   trimesh         meshes: load, repair, export; with lxml (3MF), shapely
#                   (2D), networkx (hole filling), scipy, rtree (proximity),
#                   mapbox-earcut (triangulating outlines)
#   manifold3d      booleans that always come out watertight, level sets
#   vtracer         picture to outlines
#   scikit-image    marching cubes for organic (signed-distance) shapes
#   resvg-py        draws an SVG to pixels, no system libraries
#   matplotlib      15 of the household's existing design scripts import it
#   pillow, numpy   images and arrays
read -r -d '' PINS <<'EOF' || true
build123d==0.13.0
trimesh==5.2.2
manifold3d==3.5.5
vtracer==1.0.0
scikit-image==0.26.0
resvg-py==0.5.0
matplotlib==3.11.2
pillow==13.0.0
numpy==2.5.5
scipy==1.18.1
shapely==2.2.0
lxml==6.2.1
networkx==3.7
rtree==1.4.1
mapbox-earcut==2.1.0
fonttools==4.69.1
anytree==2.13.0
asttokens==3.0.2
bd-materials==0.2.6
cadquery-ocp-novtk==8.0.1.1.0
cadquery-ocp-proxy==8.0.1.1.0
certifi==2026.11.20
charset-normalizer==3.5.3
cloudpickle==3.1.3
contourpy==1.4.0
cycler==0.12.1
dataclasses-json==0.6.7
deprecated==3.0.1
executing==2.3.0
ezdxf==1.4.5
idna==3.20
imageio==2.38.2
ipython==9.19.1
ipython-pygments-lexers==1.1.1
jedi==0.20.1
joblib==1.6.0
kiwisolver==1.5.1
lazy-loader==0.6
lib3mf==2.5.0
marshmallow==3.26.2
matplotlib-inline==0.2.2
mpmath==1.3.0
mypy-extensions==1.2.0
narwhals==2.30.0
ocp-gordon==0.3.1
ocpsvg==0.7.0
packaging==26.4
parso==0.8.7
pexpect==4.9.0
platformdirs==4.14.9
prompt-toolkit==3.0.53
psutil==7.2.2
ptyprocess==0.7.0
pure-eval==0.2.4
pygltflib==1.16.5
pygments==2.21.0
pyparsing==3.3.3
python-dateutil==4.0.0
requests==2.34.2
scikit-learn==1.9.1
stack-data==0.6.3
svgelements==1.9.6
svgpathtools==1.8.0
svgwrite==1.4.3
sympy==1.14.0
threadpoolctl==3.8.0
threejs-materials==1.2.5
tifffile==2026.11.26
traitlets==5.16.1
trianglesolver==1.2
typing-extensions==4.16.0
typing-inspect==0.9.0
tzdata==2026.6
urllib3==2.8.0
wcwidth==0.9.5
webcolors==24.8.0
wrapt==2.5.2
EOF

say() { printf '%s\n' "$*"; }
die() { printf 'cad-setup: %s\n' "$*" >&2; exit 1; }

PY="$ENV_DIR/bin/python"

if [ "$MODE" != "--check" ]; then
  [ -x "$UV" ] || UV="$(command -v uv || true)"
  [ -n "$UV" ] && [ -x "$UV" ] || die "uv is not installed (brew install uv)"

  mkdir -p "$ENV_DIR"
  # Python lives inside the environment's own folder.
  export UV_PYTHON_INSTALL_DIR="$ENV_DIR/python"

  have=""
  [ -x "$PY" ] && have="$("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)"
  if [ "$have" != "$PYTHON_SERIES" ]; then
    if [ -e "$ENV_DIR/pyvenv.cfg" ]; then
      say "cad-setup: $ENV_DIR has Python ${have:-that does not start}, rebuilding for $PYTHON_SERIES"
      rm -rf "$ENV_DIR/bin" "$ENV_DIR/lib" "$ENV_DIR/include" "$ENV_DIR/share" "$ENV_DIR/pyvenv.cfg"
    fi
    "$UV" python install "$PYTHON_SERIES" --no-bin --quiet
    base="$("$UV" python find --managed-python "$PYTHON_SERIES")"
    "$UV" venv --quiet --allow-existing --python "$base" "$ENV_DIR"
  fi

  # Exact pins, wheels only: a package that would have to be compiled here
  # is an error, not a ten-minute build.
  printf '%s\n' "$PINS" | "$UV" pip install --quiet --python "$PY" --only-binary :all: -r -
fi

[ -x "$PY" ] || die "$PY does not exist; run this script without --check"

# The tools, by name, wherever a conversation is working:
#   ~/.edmund/cad/bin/cad-check, logo-to-parts, mesh-repair, cad-setup
# Each is one line that runs the script from this checkout, so the scripts
# are edited here and nothing is copied. If the checkout moves, run this again.
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for pair in cad-check:cad_check.py logo-to-parts:logo_to_parts.py mesh-repair:mesh_repair.py cad-setup:cad-setup.sh; do
  tool="$ENV_DIR/bin/${pair%%:*}"
  target="$SCRIPTS/${pair##*:}"
  [ -f "$target" ] || die "$target is missing"
  if [ "$MODE" != "--check" ]; then
    case "$target" in
      *.py) printf '#!/bin/bash\n# Written by cad-setup.sh. Run it again if the checkout moves.\nexec "%s" "%s" "$@"\n' "$PY" "$target" > "$tool" ;;
      *) printf '#!/bin/bash\n# Written by cad-setup.sh. Run it again if the checkout moves.\nexec "%s" "$@"\n' "$target" > "$tool" ;;
    esac
    chmod +x "$tool"
  fi
  [ -x "$tool" ] && grep -qF "$target" "$tool" || die "$tool does not point at $target; run this script without --check"
done

# The versions it ends with, and proof the pieces work together: a solid
# from the kernel, through STL, a boolean, a level set and a trace.
"$PY" - <<'PYEOF'
import importlib, importlib.metadata as md, os, sys, tempfile

names = [
    ("build123d", "build123d"), ("OCP", "cadquery-ocp-novtk"), ("trimesh", "trimesh"),
    ("manifold3d", "manifold3d"), ("vtracer", "vtracer"), ("skimage", "scikit-image"),
    ("resvg_py", "resvg-py"), ("matplotlib", "matplotlib"), ("PIL", "pillow"),
    ("numpy", "numpy"), ("scipy", "scipy"), ("shapely", "shapely"), ("lxml", "lxml"),
    ("networkx", "networkx"), ("rtree", "rtree"), ("mapbox_earcut", "mapbox-earcut"),
    ("fontTools", "fonttools"),
]
bad = []
print(f"python {sys.version.split()[0]}  ({sys.executable})")
for module, dist in names:
    try:
        importlib.import_module(module)
        print(f"  {dist:<20} {md.version(dist)}")
    except Exception as e:  # an import that fails is the whole point of this check
        bad.append(dist)
        print(f"  {dist:<20} FAILED: {type(e).__name__}: {e}")
if bad:
    sys.exit(f"cad-setup: {len(bad)} package(s) do not import: {', '.join(bad)}")

import numpy as np, trimesh, manifold3d, vtracer
from build123d import Box, Cylinder, Pos, export_stl, fillet, Axis
from PIL import Image

with tempfile.TemporaryDirectory() as tmp:
    part = Box(20, 20, 10) - Pos(0, 0, 0) * Cylinder(4, 10)
    part = fillet(part.edges().filter_by(Axis.Z), 2)
    stl = os.path.join(tmp, "smoke.stl")
    export_stl(part, stl)
    mesh = trimesh.load(stl)
    assert mesh.is_watertight, "kernel export is not watertight"
    assert abs(mesh.volume - part.volume) / part.volume < 0.01, "volume changed through STL"
    a = manifold3d.Manifold.cube([10, 10, 10]) - manifold3d.Manifold.sphere(6, 48)
    assert a.volume() > 0 and a.status() == manifold3d.Error.NoError
    img = Image.new("RGBA", (64, 64), "white")
    img.paste((200, 30, 30, 255), (16, 16, 48, 48))
    svg = vtracer.convert_pixels(img.tobytes(), 64, 64, vtracer.Config(mode="polygon"))
    assert "<path" in svg, "vtracer traced nothing"
print("smoke test: kernel -> STL -> mesh -> boolean -> trace OK")
PYEOF
say "cad-setup: ready. Run design scripts with $PY"
say "           tools: $ENV_DIR/bin/cad-check  logo-to-parts  mesh-repair"
