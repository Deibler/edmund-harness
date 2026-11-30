#!/usr/bin/env python3
"""Check a design geometrically before it is sliced, and draw it from six sides.

    ~/.edmund/cad/bin/python skills/printing/scripts/cad_check.py PART[:FILAMENT] ... [--out DIR]

PART is an STL, OBJ, 3MF or STEP file in its print orientation (Z up). Several
parts are read as one design in one coordinate frame, the way `print_slice`
takes `parts`; `:2` after a path says which filament prints it. A 3MF brings
its own parts, filament numbers and colours.

It writes, into --out (default: a `cad_check` folder beside the first part):

    report.json   every check with PASS / WARN / FAIL and the numbers behind it
    views.png     six views: front and back three-quarter, top, front, side, underside
    flags.png     the model in grey from above and from below, every flagged region coloured in

and prints a short summary. `--self-test` builds a passing and a failing model
for every check and exits non-zero if any verdict is wrong.

How it measures. The mesh is sampled along straight lines ("dexels"): down the
Z axis for everything about layers, and along four horizontal directions for
wall and gap widths. Along each line the entries into and exits from the
solid are found exactly from the triangles, so a thickness is measured to a
few microns; only where it is measured is on a grid (0.1 mm by default).
Overlapping bodies are merged the way the slicer merges them.
"""

from __future__ import annotations

import os
import sys

CAD_PYTHON = os.path.expanduser("~/.edmund/cad/bin/python")


def _use_cad_env() -> None:
    """Whatever python started this, carry on in the shared CAD environment."""
    try:
        import numpy  # noqa: F401
        import PIL  # noqa: F401
        import scipy  # noqa: F401
        import trimesh  # noqa: F401
    except ImportError:
        if os.path.exists(CAD_PYTHON) and not os.environ.get("EDMUND_CAD_REEXEC"):
            os.environ["EDMUND_CAD_REEXEC"] = "1"
            os.execv(CAD_PYTHON, [CAD_PYTHON, os.path.abspath(__file__), *sys.argv[1:]])
        sys.exit(
            "cad_check needs the shared CAD environment. Run skills/printing/scripts/cad-setup.sh, "
            f"then use {CAD_PYTHON}"
        )


_use_cad_env()

import argparse  # noqa: E402
import json  # noqa: E402
import math  # noqa: E402
import re  # noqa: E402
import time  # noqa: E402
import zipfile  # noqa: E402
from dataclasses import dataclass, field  # noqa: E402

import numpy as np  # noqa: E402
from scipy import ndimage  # noqa: E402
from scipy.sparse import coo_matrix  # noqa: E402
from scipy.sparse.csgraph import connected_components  # noqa: E402

# --------------------------------------------------------------------------
# Thresholds. Every number a verdict depends on is here, with where it comes
# from. "Profile" means Bambu Studio's own "0.20mm Standard @BBL P2S" process
# and "Bambu Lab P2S 0.4 nozzle" machine profiles, read from the app bundle.
# "Measured" means measured for this toolkit on 2026-11-30 (cad-kit.md has
# the tables).
# --------------------------------------------------------------------------

# The printer. Machine profile: printable_area 256x256, printable_height 256.
BED_X = 256.0
BED_Y = 256.0
BED_Z = 256.0
# Room a brim needs on each side. Profile: brim_width 5 mm.
BED_EDGE_MARGIN = 5.0
# Room the prime tower needs beside a multi-colour print. Profile:
# prime_tower_width 35 mm, plus the slicer's gap around it.
PRIME_TOWER_ROOM = 45.0

# Layers. Profile: layer_height 0.2, initial_layer_print_height 0.2.
LAYER_HEIGHT = 0.20
# One extruded line. Profile: outer_wall_line_width 0.42 with a 0.4 nozzle.
LINE_WIDTH = 0.42

# Walls. The profile's wall generator is "classic" with detect_thin_wall off.
# Measured by slicing fins 0.20 to 1.00 mm thick with that profile and reading
# the G-code: 0.40 mm and thinner produced no extrusion at all; 0.42 mm and
# up were printed, as one line doubled back on itself until 0.8 mm.
THIN_FAIL = LINE_WIDTH
THIN_WARN = 0.80
# A wall drawn at exactly a limit must pass it: sizes are compared with this
# much slack, which is also about what the sampling can resolve.
MEASURE_SLACK = 0.01
# How much thin wall (mm2 of wall face) it takes before a verdict changes:
# a patch 5 mm square, or a rib 0.5 mm high and 50 mm long. Tuned on the
# household's past prints, where 3 to 14 mm2 turned out to be the tapering
# edge of relief (a microphone's grille, a housing's rib) on parts that
# printed and were kept. The same areas are used for flat sheets, which are
# judged by layers as the slicer cuts them: one that covers no layer's
# mid-height is not printed, one that covers a single layer prints one layer
# thick whatever was drawn. Measured: sheets of 0.10, 0.15 and 0.20 mm all
# came out as one 0.2 mm layer, a 0.05 mm sheet as nothing.
THIN_FAIL_AREA = 25.0
THIN_WARN_AREA = 15.0
# A thin region no taller than this is a detail (a letter's stroke, a rib of
# relief) and is judged by fine_detail; taller is a wall.
DETAIL_MAX_HEIGHT = 2.0
# Two faces count as the two sides of one wall when both face the measuring
# line within this angle. 37 degrees keeps square corners (45) out and lets a
# wall be found by one of four directions 45 degrees apart even when it
# leans 30 degrees.
WALL_FACING_COS = 0.80
# ... and when they are parallel within 20 degrees. The point of a star and
# the sliver where two curves meet are thin too, but they are tips, not
# walls: they print blunt and nothing is lost.
WALL_PARALLEL_COS = 0.94

# Fine detail. design.md: a text stroke under 0.6 mm blurs at 0.2 mm layers;
# under one line width it is not drawn.
STROKE_WARN = 0.60
STROKE_FAIL = LINE_WIDTH
# A slot narrower than the nozzle half-fills; under 0.2 mm the two sides
# fuse (design.md: print-in-place joints need 0.3 to 0.4 mm). A rule of
# thumb about plastic: the slicer itself keeps a slot down to 0.10 mm at
# the drawn width (measured), and closes one of 0.05 mm.
GAP_WARN = 0.40
GAP_FAIL = 0.20
# How much stroke or slot (mm2 of its side wall) before a verdict changes.
# Ten letters 5 mm tall with strokes too thin are about 90 mm2; past prints
# that were kept had 1 to 7 mm2 where two outlines nearly meet.
DETAIL_WARN_AREA = 4.0
DETAIL_FAIL_AREA = 10.0
DETAIL_MIN_AREA = 1.0  # mm2 before a stroke or slot is listed at all

# Overhangs, in degrees from vertical. design.md: up to about 45 prints
# fine. Profile: support_threshold_angle 30 from horizontal, so the slicer
# itself only supports what is steeper than 60 from vertical.
OVERHANG_WARN_DEG = 45.0
OVERHANG_FAIL_DEG = 60.0
# A chamfer drawn at exactly 45 is not "past 45". Past prints had 1,400 to
# 4,600 mm2 of deliberate 45 degree chamfers.
ANGLE_SLACK = 1.5
# Area (mm2 of underside) before the verdict becomes WARN. Tuned on the
# household's past prints: rounded bottom edges and snap hooks give tens of
# mm2 and print fine. No area makes it a FAIL: a 20 mm dome with 360 mm2
# past 60 degrees printed well without support (job 12), because each ring
# of a dome holds the next.
# Areas are added up per separate object on the plate and the worst one is
# judged, so ten copies are not ten times worse than one.
OVERHANG_45_WARN_AREA = 300.0
OVERHANG_60_WARN_AREA = 25.0
# A flat ledge that sticks out no further than this is a lip: about two
# lines, each still half on the one before. It is left out of the 60 degree
# count (a panel of 80 snap hooks is 160 mm2 of lips and prints).
LIP_OK_REACH = 1.0
# Past this a flat ledge droops visibly (WARN).
SHELF_OK_REACH = 2.0
# Past this it is printed onto air (FAIL). Two past prints finished with
# ledges of 3.1 and 3.3 mm, so the line is above them.
LEDGE_FAIL_REACH = 5.0
LEDGE_FAIL_AREA = 20.0  # mm2 of such ledge before it is a FAIL
LEDGE_MIN_AREA = 1.0  # mm2 of flat ledge before it is looked at
# Something that starts in mid-air with nothing under it or beside it.
ISLAND_MIN_AREA = 0.5  # mm2 at its first layer; smaller is a rounding artefact
ISLAND_FAIL_AREA = 4.0  # mm2 over the whole design before it is a FAIL

# Bridges: a flat ceiling held at both ends. design.md: PLA bridges 20 to
# 30 mm cleanly. Rules of thumb; the slicer never warns about a bridge.
BRIDGE_FLAT_DEG = 80.0  # an underside this close to flat is a ceiling
BRIDGE_MIN_AREA = 2.0  # mm2; smaller ceilings are not worth a line
BRIDGE_WARN_SPAN = 25.0
BRIDGE_FAIL_SPAN = 60.0  # more than twice what bridges cleanly

# Holes. design.md: vertical holes print 0.1 to 0.2 mm small. The slicer
# itself keeps any hole (measured: a wall loop was drawn around holes from
# 3.0 down to 0.3 mm at the drawn size), so these two are rules of thumb
# about plastic, not measurements: under 1.5 mm a hole usually needs
# clearing with a pin or a drill, and under 0.6 mm (a line and a half) the
# loop around it closes on itself.
HOLE_SHRINK = 0.2
HOLE_WARN_DIAMETER = 1.5
HOLE_FAIL_DIAMETER = 0.6
# A round hole on its side sags at the top; beyond about 10 mm the flat part
# of the arc is 5 mm wide and wants a teardrop.
HOLE_SIDEWAYS_WARN = 10.0
HOLE_ROUND = 0.80  # inscribed / equal-area diameter above this is "round"

# Standing up. A part whose centre of mass is outside its footprint is held
# only by the plate's grip. The WARN figures are rules of thumb; the one
# past print they flagged that was then stopped (a pen holder, 7 degrees)
# was reprinted on a raft at its owner's request.
TIP_WARN_DEG = 10.0  # lean that brings the centre of mass over the edge
# Tall on a small foot: height over the footprint's equal-area diameter.
SLENDER_WARN = 5.0
SLENDER_MIN_HEIGHT = 15.0  # mm; below this nothing reaches far enough to matter
CONTACT_MIN_AREA = 20.0  # mm2; less than this under a part and it needs a brim...
SMALL_FOOT_TALL = 1.5  # ...when the part is more than this many times as tall as the foot is wide

# Closed solid. What matters is whether a straight line through the model can
# go in and not come out. Tuned on past prints: eight that printed well had 6
# to 188 open edges and not one such line: cracks of no width.
LEAK_FAIL = 0.5  # percent of lines, in the worst of five directions
LEAK_WARN = 0.02
INSIDE_OUT_SHARE = 0.2  # of a body's crossings counting backwards before it is called inside out
SIDE_ANGLES = (0.0, 45.0, 90.0, 135.0)  # horizontal measuring directions, degrees from +X

# Bodies.
# A body adrift that is smaller than this is a speck and is ignored; smaller
# than the second figure (or thinner than one line) it is a sliver, which
# the slicer never extrudes: a past print carried one 0.31 x 0.5 x 6 mm
# (0.9 mm3) 85 mm up a wall and came out fine.
SPECK_VOLUME = 0.05  # mm3
SLIVER_VOLUME = 1.0  # mm3
# Two surfaces this close are joined. Bambu Studio closes gaps narrower than
# twice its slice_closing_radius (0.049 mm), so the slicer joins them too.
TOUCH_TOLERANCE = 0.10

# Colours. Each layer that holds two colours costs a change and a purge
# (preview.md: 18 changes on a small figure doubled its time; design.md:
# hundreds of changes means redesign before printing). The count is made
# layer by layer the way the slicer orders filaments. Measured against the
# slicer's own count on 24 past slices printed layer by layer from separate
# parts: exact on 20, within 1 on 23, never more than 2 out. It cannot see
# painted colour (one past model: 28 counted, 136 sliced) and it over-counts
# when the slicer is told to print object by object.
COLOR_MIN_AREA = 0.3  # mm2 of a colour in a layer before the layer counts
COLOR_CHANGES_WARN = 25
COLOR_CHANGES_FAIL = 100
COLOR_OVERLAP_WARN = 5.0  # mm3 claimed by two colours
COLOR_GAP_WARN = 3.0  # mm2 of seam between two colours that do not touch
COLOR_GAP_MAX = 0.30  # a gap wider than this is a slot, not a bad fit

# Colours in view. Looking along each of the five measuring directions from
# both ends gives ten sides. On each line a colour is "in view" from an end
# when it is at the first surface the line meets from that end, or within
# COLOR_SKIN of it: the slicer cuts every layer at its mid-height, so a
# colour within half a 0.2 mm layer of the top owns the top layer there.
# Measured: a colour 0.05 mm under the surface counts as in view, one a
# whole layer (0.2 mm) under does not.
COLOR_SKIN = 0.10
# Less than this in view from its best side is "cannot be seen". It is 50
# sampling lines, about three line widths square; the least any colour
# showed in the 29 past multi-colour prints was 9.6 mm2 (an LED dot).
COLOR_SEEN_MIN = 0.5  # mm2
# A colour "barely shows" when, from its best side, less than this share of
# its own outline is in view. Measured on the 76 colours in the 29 past
# multi-colour prints: 73 show 67% or more of their outline; the two that
# show least and still show are a dark chamber seen through a smoke
# detector's vents, 14% and 18%, which was meant; one shows nothing (a
# diffuser behind a one-layer skin, facing a hollow). A rod showing only its
# end measures 7 to 13%. A tenth sits under everything a person accepted as
# showing and above a part that is all but buried.
COLOR_SEEN_WARN = 0.10
# The ten sides, in the order of the measuring directions: (near end, far end).
SIDE_NAMES = (("underside", "top"), ("left", "right"), ("front left", "back right"), ("front", "back"), ("front right", "back left"))

# Sampling.
RASTER = 0.10  # mm between measuring lines
MAX_SAMPLES = 3_500_000  # per direction; the grid coarsens to stay under it

PASS, WARN, FAIL, SKIP = "PASS", "WARN", "FAIL", "SKIP"
RANK = {SKIP: 0, PASS: 1, WARN: 2, FAIL: 3}

DEFAULT_COLORS = ["#D9D9D6", "#D2372B", "#2F6FD0", "#F2C230", "#3A9A4B", "#8C4FC1", "#EE7F2D", "#22262B"]


# --------------------------------------------------------------------------
# Loading
# --------------------------------------------------------------------------


@dataclass
class Part:
    name: str
    path: str
    filament: int
    color: str | None
    V: np.ndarray  # (n, 3) float64
    F: np.ndarray  # (m, 3) int64
    notes: list[str] = field(default_factory=list)


def _hex_to_rgb(h: str) -> tuple[float, float, float]:
    h = h.strip().lstrip("#")
    if len(h) >= 6:
        try:
            return tuple(int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))  # type: ignore[return-value]
        except ValueError:
            pass
    return (0.85, 0.85, 0.84)


def _apply(T: np.ndarray, V: np.ndarray) -> np.ndarray:
    return V @ T[:3, :3].T + T[:3, 3]


def _parse_transform(s: str | None) -> np.ndarray:
    """A 3MF transform: twelve numbers, row vectors, translation last."""
    T = np.eye(4)
    if s:
        v = [float(x) for x in s.split()]
        if len(v) == 12:
            M = np.array(v).reshape(4, 3)
            T[:3, :3] = M[:3, :].T
            T[:3, 3] = M[3, :]
    return T


_OBJ_RE = re.compile(rb"<object\b([^>]*?)(?:/>|>(.*?)</object>)", re.S)
_VERT_RE = re.compile(rb'<vertex\s+x="([^"]*)"\s+y="([^"]*)"\s+z="([^"]*)"')
_TRI_RE = re.compile(rb'<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"')
_COMP_RE = re.compile(rb"<component\b([^>]*?)/?>")
_ITEM_RE = re.compile(rb"<item\b([^>]*?)/?>")


def _attr(blob: bytes, name: str) -> str | None:
    m = re.search(rb'(?:^|\s)' + name.encode() + rb'="([^"]*)"', blob)
    return m.group(1).decode() if m else None


def _read_model_file(data: bytes) -> dict:
    """The objects of one .model file: id -> mesh or list of components."""
    objects: dict[str, dict] = {}
    for m in _OBJ_RE.finditer(data):
        head, body = m.group(1), m.group(2) or b""
        oid = _attr(head, "id")
        if oid is None:
            continue
        entry: dict = {"type": _attr(head, "type") or "model"}
        verts = _VERT_RE.findall(body)
        if verts:
            if len(verts) != body.count(b"<vertex"):
                raise ValueError("3MF vertices are written in a form this reader does not know")
            V = np.array(b" ".join(b" ".join(v) for v in verts).split(), dtype=np.float64).reshape(-1, 3)
            tris = _TRI_RE.findall(body)
            F = np.array(b" ".join(b" ".join(t) for t in tris).split(), dtype=np.int64).reshape(-1, 3)
            entry["mesh"] = (V, F)
            entry["painted"] = body.count(b"paint_color=")
        comps = []
        for c in _COMP_RE.finditer(body):
            comps.append(
                (
                    (_attr(c.group(1), "p:path") or "").lstrip("/"),
                    _attr(c.group(1), "objectid"),
                    _parse_transform(_attr(c.group(1), "transform")),
                )
            )
        if comps:
            entry["components"] = comps
        objects[oid] = entry
    return objects


def load_3mf(path: str, plate: int | None = None) -> tuple[list[Part], dict]:
    """Parts of a 3MF in plate coordinates, with Bambu's filament numbers and colours when it has them."""
    z = zipfile.ZipFile(path)
    names = set(z.namelist())
    root_name = "3D/3dmodel.model"
    if root_name not in names:
        cands = [n for n in names if n.lower().endswith(".model") and "/objects/" not in n.lower()]
        if not cands:
            raise ValueError("no model in this 3MF")
        root_name = cands[0]
    files: dict[str, dict] = {}

    def model(name: str) -> dict:
        if name not in files:
            files[name] = _read_model_file(z.read(name)) if name in names else {}
        return files[name]

    root = z.read(root_name)
    root_objects = model(root_name)
    items = []
    for m in _ITEM_RE.finditer(root):
        if (_attr(m.group(1), "printable") or "1") == "0":
            continue
        items.append((_attr(m.group(1), "objectid"), _parse_transform(_attr(m.group(1), "transform"))))

    # Bambu's side files: which filament prints each part, which plate holds each object.
    settings: dict[str, dict] = {}
    plates: dict[int, list[str]] = {}
    if "Metadata/model_settings.config" in names:
        cfg = z.read("Metadata/model_settings.config").decode("utf8", "replace")
        for om in re.finditer(r'<object id="(\d+)">(.*?)</object>', cfg, re.S):
            body = om.group(2)
            head = body.split("<part", 1)[0]
            o = {"name": None, "extruder": None, "parts": {}}
            mm = re.search(r'key="name" value="([^"]*)"', head)
            o["name"] = mm.group(1) if mm else None
            mm = re.search(r'key="extruder" value="(\d+)"', head)
            o["extruder"] = int(mm.group(1)) if mm else None
            for pm in re.finditer(r'<part id="(\d+)" subtype="([^"]*)"[^>]*>(.*?)</part>', body, re.S):
                pn = re.search(r'key="name" value="([^"]*)"', pm.group(3))
                pe = re.search(r'key="extruder" value="(\d+)"', pm.group(3))
                o["parts"][pm.group(1)] = {
                    "subtype": pm.group(2),
                    "name": pn.group(1) if pn else None,
                    "extruder": int(pe.group(1)) if pe else None,
                }
            settings[om.group(1)] = o
        for pm in re.finditer(r"<plate>(.*?)</plate>", cfg, re.S):
            pid = re.search(r'key="plater_id" value="(\d+)"', pm.group(1))
            if pid:
                plates[int(pid.group(1))] = re.findall(r'key="object_id" value="(\d+)"', pm.group(1))
    colors: list[str] = []
    if "Metadata/project_settings.config" in names:
        try:
            colors = [c[:7] for c in json.loads(z.read("Metadata/project_settings.config")).get("filament_colour", [])]
        except (ValueError, AttributeError):
            colors = []

    used_plates = sorted(p for p, objs in plates.items() if objs)
    chosen = plate
    if chosen is None and len(used_plates) > 1:
        # The plate that was sliced, when only one was; else the first.
        sliced = [p for p in used_plates if f"Metadata/plate_{p}.gcode" in names]
        chosen = sliced[0] if len(sliced) == 1 else used_plates[0]
    wanted = set(plates.get(chosen, [])) if chosen is not None and plates else None

    parts: list[Part] = []
    skipped = 0
    painted = 0

    def add(file: str, oid: str, T: np.ndarray, top: str, depth: int = 0) -> None:
        nonlocal skipped, painted
        o = model(file).get(oid)
        if o is None or depth > 8:
            return
        if "mesh" in o:
            cfg_o = settings.get(top, {})
            cfg_p = cfg_o.get("parts", {}).get(oid, {})
            if cfg_p.get("subtype", "normal_part") != "normal_part":
                skipped += 1
                return
            V, F = o["mesh"]
            painted += o.get("painted", 0)
            fil = cfg_p.get("extruder") or cfg_o.get("extruder") or 1
            name = cfg_p.get("name") or cfg_o.get("name") or f"object {oid}"
            parts.append(Part(name, path, int(fil), None, _apply(T, V), F.copy()))
        for cfile, cid, cT in o.get("components", []):
            add(cfile or file, cid, T @ cT, top, depth + 1)

    for oid, T in items:
        if wanted is not None and oid not in wanted:
            continue
        add(root_name, oid, T, oid)

    info: dict = {"plates": used_plates, "plate": chosen, "filament_colors": colors}
    if chosen is not None and parts and f"Metadata/plate_{chosen}.json" in names:
        # A later plate's objects sit a plate's width away; its own bbox says where they are on it.
        try:
            pj = json.loads(z.read(f"Metadata/plate_{chosen}.json"))
            bb = pj.get("bbox_all")
            if bb and chosen != 1:
                lo = np.min([p.V.min(0) for p in parts], axis=0)
                shift = np.array([bb[0] - lo[0], bb[1] - lo[1], 0.0])
                # The slicer's bbox includes the brim and skirt, so only move by whole plates.
                step = BED_X * 1.2
                shift = np.round(shift / step) * step
                for p in parts:
                    p.V = p.V + shift
        except (ValueError, KeyError):
            pass
    for p in parts:
        if colors and 1 <= p.filament <= len(colors):
            p.color = colors[p.filament - 1]
    notes = []
    if skipped:
        notes.append(f"{skipped} modifier or negative part(s) in the 3MF were left out")
    if painted:
        notes.append(f"{painted} triangles carry painted colour, which is not read: colours are by part only")
    if len(used_plates) > 1:
        notes.append(f"this 3MF has plates {used_plates}; plate {chosen} was checked (--plate N for another)")
    info["notes"] = notes
    return parts, info


def load_step(path: str) -> tuple[np.ndarray, np.ndarray]:
    from build123d import import_step  # heavy import, only when a STEP is given

    shape = import_step(path)
    verts, tris = shape.tessellate(0.01, 0.2)
    V = np.array([(v.X, v.Y, v.Z) for v in verts], dtype=np.float64)
    return V, np.array(tris, dtype=np.int64).reshape(-1, 3)


def load_parts(specs: list[tuple[str, int | None]], plate: int | None = None) -> tuple[list[Part], dict]:
    """Read every part file. A spec is (path, filament or None)."""
    import trimesh

    parts: list[Part] = []
    info: dict = {"notes": [], "filament_colors": []}
    for path, fil in specs:
        ext = os.path.splitext(path)[1].lower()
        if not os.path.exists(path):
            raise FileNotFoundError(f"no such file: {path}")
        if ext == ".3mf":
            got, i3 = load_3mf(path, plate)
            if not got:
                raise ValueError(f"{path} holds no printable mesh")
            if fil is not None:
                for p in got:
                    p.filament = fil
            parts += got
            info["notes"] += i3["notes"]
            info["filament_colors"] = info["filament_colors"] or i3["filament_colors"]
            info["plate"] = i3.get("plate")
        elif ext in (".step", ".stp"):
            V, F = load_step(path)
            parts.append(Part(os.path.basename(path), path, fil or 1, None, V, F))
        else:
            m = trimesh.load(path, force="mesh", process=True)
            if m.is_empty or len(m.faces) == 0:
                raise ValueError(f"{path} holds no triangles")
            parts.append(
                Part(os.path.basename(path), path, fil or 1, None, np.asarray(m.vertices, float), np.asarray(m.faces, np.int64))
            )
    return parts, info


# --------------------------------------------------------------------------
# The mesh as one set of arrays
# --------------------------------------------------------------------------


@dataclass
class Scene:
    V: np.ndarray  # all vertices
    F: np.ndarray  # all faces
    fpart: np.ndarray  # face -> part index
    fbody: np.ndarray  # face -> body index (connected piece), across parts
    fn: np.ndarray  # unit face normals
    fa: np.ndarray  # face areas
    body_part: np.ndarray  # body -> part index
    parts: list[Part]
    topo: list[dict]  # per part: edge counts
    z0: float
    lo: np.ndarray
    hi: np.ndarray


def _weld(V: np.ndarray, F: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Merge vertices that are the same point, so shared edges are seen as shared."""
    q = np.round(V * 1e5).astype(np.int64)
    _, first, inv = np.unique(q, axis=0, return_index=True, return_inverse=True)
    inv = inv.reshape(-1)
    if len(first) == len(V):
        return V, F
    return V[first], inv[F]


def build_scene(parts: list[Part]) -> Scene:
    Vs, Fs, fpart, fbody, body_part, topo = [], [], [], [], [], []
    voff = 0
    boff = 0
    for pi, p in enumerate(parts):
        V, F = _weld(p.V, p.F)
        # Triangles with no area carry no surface and upset every count.
        a, b, c = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
        cr = np.cross(b - a, c - a)
        area = 0.5 * np.linalg.norm(cr, axis=1)
        ok = (area > 1e-10) & (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 0] != F[:, 2])
        degenerate = int((~ok).sum())
        F = F[ok]
        n = len(V)
        # Every edge with the faces on it.
        e = np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
        ef = np.tile(np.arange(len(F)), 3)
        fwd = e[:, 0] < e[:, 1]
        key = np.where(fwd, e[:, 0] * n + e[:, 1], e[:, 1] * n + e[:, 0])
        order = np.argsort(key, kind="stable")
        ks, fs, ds = key[order], ef[order], fwd[order]
        start = np.r_[True, ks[1:] != ks[:-1]]
        idx = np.flatnonzero(start)
        count = np.diff(np.r_[idx, len(ks)])
        open_edges = int((count == 1).sum())
        nonmanifold = int((count > 2).sum())
        two = idx[count == 2]
        flipped = int((ds[two] == ds[two + 1]).sum())
        # Connected pieces, through every edge faces share.
        shared = np.flatnonzero(ks[1:] == ks[:-1])
        g = coo_matrix((np.ones(len(shared), bool), (fs[shared], fs[shared + 1])), shape=(len(F), len(F)))
        nb, lab = connected_components(g, directed=False)
        a, b, c = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
        bvol = np.bincount(lab, weights=np.einsum("ij,ij->i", a, np.cross(b, c)), minlength=nb) / 6.0
        open_e = e[order][idx[count == 1]] if open_edges else np.zeros((0, 2), np.int64)
        topo.append(
            {
                "faces": int(len(F)),
                "vertices": int(n),
                "bodies": int(nb),
                "open_edges": open_edges,
                "nonmanifold_edges": nonmanifold,
                "flipped_edges": flipped,
                "degenerate_faces": degenerate,
                "volume_mm3": float(abs(bvol.sum())),
                "open_edge_vertices": open_e + voff,
            }
        )
        Vs.append(V)
        Fs.append(F + voff)
        fpart.append(np.full(len(F), pi, np.int32))
        fbody.append(lab.astype(np.int32) + boff)
        body_part += [pi] * nb
        voff += n
        boff += nb
    V = np.concatenate(Vs)
    F = np.concatenate(Fs)
    a, b, c = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    cr = np.cross(b - a, c - a)
    ln = np.linalg.norm(cr, axis=1)
    fn = cr / np.maximum(ln, 1e-30)[:, None]
    return Scene(
        V=V,
        F=F,
        fpart=np.concatenate(fpart),
        fbody=np.concatenate(fbody),
        fn=fn,
        fa=0.5 * ln,
        body_part=np.array(body_part, np.int32),
        parts=parts,
        topo=topo,
        z0=float(V[:, 2].min()),
        lo=V.min(0),
        hi=V.max(0),
    )


# --------------------------------------------------------------------------
# Rasterising triangles: the one routine behind every measurement and picture
# --------------------------------------------------------------------------


def raster(P: np.ndarray, W: int, H: int, budget: int = 4_000_000):
    """Every pixel centre each triangle covers.

    P is (m, 3, 3): for each triangle three corners as (u, v, depth), u and v
    in pixels. Returns pixel index (v * W + u), triangle index and depth at the
    centre, for all covered centres. A centre on an edge two triangles share
    goes to exactly one of them, so a closed surface is crossed an even number
    of times along every line.
    """
    u, v, t = P[:, :, 0], P[:, :, 1], P[:, :, 2]
    e1u, e1v = u[:, 1] - u[:, 0], v[:, 1] - v[:, 0]
    e2u, e2v = u[:, 2] - u[:, 0], v[:, 2] - v[:, 0]
    det = e1u * e2v - e2u * e1v
    with np.errstate(divide="ignore", invalid="ignore"):
        gu = ((t[:, 1] - t[:, 0]) * e2v - (t[:, 2] - t[:, 0]) * e1v) / det
        gv = ((t[:, 2] - t[:, 0]) * e1u - (t[:, 1] - t[:, 0]) * e2u) / det
    j0 = np.clip(np.ceil(v.min(1) - 0.5), 0, H).astype(np.int64)
    j1 = np.clip(np.ceil(v.max(1) - 0.5), 0, H).astype(np.int64)
    rows = np.where(np.abs(det) > 1e-12, np.maximum(j1 - j0, 0), 0)
    out_pix, out_tri, out_t = [], [], []
    live = np.flatnonzero(rows > 0)
    if len(live) == 0:
        return np.zeros(0, np.int64), np.zeros(0, np.int64), np.zeros(0, np.float64), det
    csum = np.cumsum(rows[live])
    start = 0
    while start < len(live):
        base = csum[start - 1] if start else 0
        end = int(np.searchsorted(csum, base + budget, side="right"))
        end = max(end, start + 1)
        tri = live[start:end]
        nr = rows[tri]
        R = int(nr.sum())
        tr = np.repeat(np.arange(len(tri)), nr)
        first = np.cumsum(nr) - nr
        j = np.arange(R) - np.repeat(first, nr) + np.repeat(j0[tri], nr)
        vc = j + 0.5
        lo = np.full(R, np.inf)
        hi = np.full(R, -np.inf)
        ut, vt = u[tri], v[tri]
        for a, b in ((0, 1), (1, 2), (2, 0)):
            ua, va, ub, vb = ut[tr, a], vt[tr, a], ut[tr, b], vt[tr, b]
            swap = (vb < va) | ((vb == va) & (ub < ua))
            ua, ub = np.where(swap, ub, ua), np.where(swap, ua, ub)
            va, vb = np.where(swap, vb, va), np.where(swap, va, vb)
            cross = (va <= vc) & (vc < vb)
            with np.errstate(divide="ignore", invalid="ignore"):
                x = ua + (vc - va) * (ub - ua) / (vb - va)
            x = np.where(cross, x, np.nan)
            lo = np.fmin(lo, x)
            hi = np.fmax(hi, x)
        i0 = np.clip(np.ceil(lo - 0.5), 0, W)
        i1 = np.clip(np.ceil(hi - 0.5), 0, W)
        n = np.where(np.isfinite(lo), np.maximum(i1 - i0, 0), 0).astype(np.int64)
        S = int(n.sum())
        if S:
            rp = np.repeat(np.arange(R), n)
            firstp = np.cumsum(n) - n
            i = np.arange(S) - np.repeat(firstp, n) + np.repeat(i0.astype(np.int64), n)
            jj = j[rp]
            tg = tri[tr[rp]]
            tt = t[tg, 0] + gu[tg] * ((i + 0.5) - u[tg, 0]) + gv[tg] * ((jj + 0.5) - v[tg, 0])
            out_pix.append(jj * W + i)
            out_tri.append(tg)
            out_t.append(tt)
        start = end
    if not out_pix:
        return np.zeros(0, np.int64), np.zeros(0, np.int64), np.zeros(0, np.float64), det
    return np.concatenate(out_pix), np.concatenate(out_tri), np.concatenate(out_t), det


@dataclass
class Dexels:
    """The solid along every measuring line of one direction."""

    frame: np.ndarray  # rows: u axis, v axis, direction
    origin: np.ndarray  # (u, v) of pixel 0's corner, mm
    px: float
    W: int
    H: int
    col: np.ndarray  # line (pixel) index of each interval, sorted
    tin: np.ndarray  # where the line enters the solid, mm along the direction
    tout: np.ndarray  # where it leaves
    fin: np.ndarray  # face it enters through
    fout: np.ndarray  # face it leaves through
    leaky: int  # lines that end inside the solid: the surface is not closed there
    lines: int  # lines that hit anything
    # every crossing, sorted by line then depth, for looking between bodies
    s_col: np.ndarray
    s_t: np.ndarray
    s_face: np.ndarray
    s_wafter: np.ndarray

    def point(self, col: np.ndarray, t: np.ndarray) -> np.ndarray:
        u = self.origin[0] + (col % self.W + 0.5) * self.px
        v = self.origin[1] + (col // self.W + 0.5) * self.px
        return np.outer(u, self.frame[0]) + np.outer(v, self.frame[1]) + np.outer(t, self.frame[2])


def frame_for(angle_deg: float | None) -> np.ndarray:
    """Z-down-to-up lines (None) or horizontal lines at an angle from +X."""
    if angle_deg is None:
        return np.array([[1.0, 0, 0], [0, 1.0, 0], [0, 0, 1.0]])
    a = math.radians(angle_deg)
    return np.array([[-math.sin(a), math.cos(a), 0], [0, 0, 1.0], [math.cos(a), math.sin(a), 0]])


def dexels(sc: Scene, frame: np.ndarray, faces: np.ndarray | None = None, px: float = RASTER, like: "Dexels | None" = None) -> Dexels:
    """Measure along one direction. `faces` limits it to some faces; `like` reuses another's grid."""
    F = sc.F if faces is None else sc.F[faces]
    Q = sc.V @ frame.T
    P = Q[F]
    if like is not None:
        origin, W, H, px = like.origin, like.W, like.H, like.px
    else:
        # Coarsen the grid when the surface facing this way is very large.
        e1, e2 = P[:, 1] - P[:, 0], P[:, 2] - P[:, 0]
        proj = 0.5 * np.abs(e1[:, 0] * e2[:, 1] - e2[:, 0] * e1[:, 1]).sum()
        px = max(px, math.sqrt(proj / MAX_SAMPLES)) if proj > 0 else px
        lo = Q[:, :2].min(0)
        hi = Q[:, :2].max(0)
        # An offset no round number lands on, so model edges do not sit on pixel centres.
        origin = lo - px * (2 + 0.3719)
        W = int(math.ceil((hi[0] - origin[0]) / px)) + 3
        H = int(math.ceil((hi[1] - origin[1]) / px)) + 3
    P = P.copy()
    P[:, :, 0] = (P[:, :, 0] - origin[0]) / px
    P[:, :, 1] = (P[:, :, 1] - origin[1]) / px
    pix, tri, t, det = raster(P, W, H)
    sgn = np.where(det[tri] > 0, -1, 1).astype(np.int8)  # entering when the face looks back along the line
    face = tri if faces is None else faces[tri]
    span = float(t.max() - t.min()) + 1.0 if len(t) else 1.0
    tmin = float(t.min()) if len(t) else 0.0
    # One sort: by line, then depth, entries before exits where they coincide.
    key = pix.astype(np.float64) + (t - 1e-7 * (sgn > 0) - tmin + 0.25) / (span + 0.5)
    order = np.argsort(key, kind="stable")
    pix, t, sgn, face = pix[order], t[order], sgn[order], face[order]
    if len(pix) == 0:
        z = np.zeros(0)
        zi = np.zeros(0, np.int64)
        return Dexels(frame, origin, px, W, H, zi, z, z, zi, zi, 0, 0, zi, z, zi, zi)
    first = np.r_[True, pix[1:] != pix[:-1]]
    c = np.cumsum(sgn.astype(np.int64))
    before = c - sgn
    startidx = np.maximum.accumulate(np.where(first, np.arange(len(pix)), 0))
    wb = before - before[startidx]
    wa = wb + sgn
    last = np.r_[first[1:], True]
    leaky = int((last & (wa != 0)).sum())
    lines = int(first.sum())
    # Solid is wherever the winding is not zero: overlapping bodies add up and stay solid, a
    # shell facing inward inside a body cuts a cavity, and a body that is inside out still counts.
    ent = np.flatnonzero((wb == 0) & (wa != 0))
    ext = np.flatnonzero((wb != 0) & (wa == 0))
    pos = np.searchsorted(ext, ent)
    good = pos < len(ext)
    ent, pos = ent[good], pos[good]
    x = ext[pos]
    same = pix[x] == pix[ent]
    ent, x = ent[same], x[same]
    col, tin, tout, fin, fout = pix[ent], t[ent], t[x], face[ent], face[x]
    # Surfaces that touch (one body sitting on another) leave a gap of nothing: close it.
    if len(col) > 1:
        join = (col[1:] == col[:-1]) & (tin[1:] - tout[:-1] < TOUCH_TOLERANCE)
        head = np.r_[True, ~join]
        tail = np.r_[~join, True]
        col, tin, fin = col[head], tin[head], fin[head]
        tout, fout = tout[tail], fout[tail]
    return Dexels(frame, origin, px, W, H, col, tin, tout, fin, fout, leaky, lines, pix, t, face, wa)


# --------------------------------------------------------------------------
# Checks
# --------------------------------------------------------------------------


def _check(cid: str, title: str, verdict: str, headline: str, numbers: dict | None = None, where: list | None = None, fix: str = "") -> dict:
    return {"id": cid, "title": title, "verdict": verdict, "headline": headline, "numbers": numbers or {}, "where": where or [], "fix": fix}


def _r(x: float, n: int = 2) -> float:
    return round(float(x), n)


def _xyz(p) -> dict:
    return {"x": _r(p[0], 1), "y": _r(p[1], 1), "z": _r(p[2], 1)}


def describe_place(sc: Scene, p) -> str:
    """Where a point is, in words, by thirds of the design's bounding box."""
    size = np.maximum(sc.hi - sc.lo, 1e-6)
    f = (np.asarray(p, float) - sc.lo) / size
    words = []
    if size[2] > 3:
        words.append("bottom" if f[2] < 0.34 else "top" if f[2] > 0.66 else "middle height")
    if size[1] > 3:
        words.append("front" if f[1] < 0.34 else "back" if f[1] > 0.66 else "")
    if size[0] > 3:
        words.append("left" if f[0] < 0.34 else "right" if f[0] > 0.66 else "")
    words = [w for w in words if w]
    return " ".join(words) if words else "centre"


class LayerIndex:
    """Which layers each interval of the Z lines covers, with a fast 'is this line solid at this layer'."""

    def __init__(self, dz: Dexels, z0: float, h: float):
        self.h = h
        self.z0 = z0
        # A layer is solid where the solid covers the middle of the layer, as the slicer slices.
        self.ks = np.maximum(np.ceil((dz.tin - z0) / h - 0.5), 0).astype(np.int64)
        self.ke = np.ceil((dz.tout - z0) / h - 0.5).astype(np.int64)
        self.big = int(self.ke.max()) + 4 if len(self.ke) else 4
        self.key = dz.col * self.big + self.ks
        self.col = dz.col

    def solid(self, col: np.ndarray, layer: np.ndarray) -> np.ndarray:
        if len(self.key) == 0:
            return np.zeros(len(col), bool)
        q = col * self.big + np.clip(layer, 0, self.big - 1)
        pos = np.searchsorted(self.key, q, side="right") - 1
        ok = pos >= 0
        pos = np.maximum(pos, 0)
        return ok & (self.col[pos] == col) & (self.ke[pos] > layer) & (layer >= 0)


NEIGHBOURS = [(1, 0), (0, 1), (1, 1), (-1, 1)]


def _components(col: np.ndarray, layer: np.ndarray, W: int, big: int) -> np.ndarray:
    """Group lines that are neighbours on the grid and start in the same layer."""
    n = len(col)
    if n == 0:
        return np.zeros(0, np.int64)
    key = col * big + layer
    order = np.argsort(key)
    skey = key[order]
    rows, cols = [], []
    x = col % W
    for dx, dy in NEIGHBOURS:
        ok = (x + dx >= 0) & (x + dx < W)
        q = (col + dx + dy * W) * big + layer
        pos = np.searchsorted(skey, q)
        pos = np.minimum(pos, n - 1)
        hit = ok & (skey[pos] == q)
        rows.append(np.flatnonzero(hit))
        cols.append(order[pos[hit]])
    r = np.concatenate(rows)
    c = np.concatenate(cols)
    g = coo_matrix((np.ones(len(r), bool), (r, c)), shape=(n, n))
    return connected_components(g, directed=False)[1]


def analyse(parts: list[Part], layer_height: float = LAYER_HEIGHT, raster_mm: float = RASTER, info: dict | None = None) -> tuple[dict, dict]:
    """Run every check. Returns the report and what the pictures need."""
    t0 = time.perf_counter()
    timing: dict[str, float] = {}
    sc = build_scene(parts)
    h = layer_height
    size = sc.hi - sc.lo
    nfil = len({p.filament for p in parts})
    checks: list[dict] = []
    flag = np.zeros(len(sc.F), np.uint8)  # what to colour each face in flags.png
    markers: list[dict] = []
    timing["mesh"] = time.perf_counter() - t0

    # ---- closed solid ---------------------------------------------------
    t1 = time.perf_counter()
    dz = dexels(sc, frame_for(None), px=raster_mm)
    timing["z_lines"] = time.perf_counter() - t1
    t1 = time.perf_counter()
    side_dex = {angle: dexels(sc, frame_for(angle), px=raster_mm) for angle in SIDE_ANGLES}
    timing["side_lines"] = time.perf_counter() - t1
    tot = {k: sum(t[k] for t in sc.topo) for k in ("open_edges", "nonmanifold_edges", "flipped_edges", "degenerate_faces", "bodies", "faces")}
    every = [dz, *side_dex.values()]
    leak = 100.0 * max(d.leaky / max(d.lines, 1) for d in every)
    # A body is inside out when lines through it mostly count backwards. One line in a hundred
    # thousand doing so is a fold in the surface a micron wide, not a body the wrong way round.
    crossings = np.bincount(sc.fbody[dz.s_face], minlength=len(sc.body_part))
    backwards = np.bincount(sc.fbody[dz.s_face[dz.s_wafter < 0]], minlength=len(sc.body_part))
    inside_out = int((backwards > INSIDE_OUT_SHARE * np.maximum(crossings, 1)).sum())
    numbers = {**tot, "inside_out_bodies": inside_out, "leaky_lines_percent": _r(leak, 3), "parts": [{"name": p.name, **{k: (_r(v, 1) if k == "volume_mm3" else v) for k, v in t.items() if k != "open_edge_vertices"}} for p, t in zip(parts, sc.topo)]}
    worst = [p.name for p, t in zip(parts, sc.topo) if t["open_edges"]]
    crack = f"; {tot['open_edges']} open edges are hairline cracks that nothing leaks through" if tot["open_edges"] else ""
    if leak >= LEAK_FAIL:
        v = FAIL
        head = f"not a closed solid: {_r(leak, 1)}% of the lines through it go in and never come out ({tot['open_edges']} open edges, {tot['nonmanifold_edges']} edges shared by more than two faces" + (f", worst in {worst[0]}" if worst else "") + ")"
        fix = "Repair it before slicing (cad-kit.md, Mesh repair): the slicer has to guess what is inside and what is outside."
    elif leak >= LEAK_WARN or inside_out or tot["flipped_edges"]:
        v = WARN
        bits = []
        if leak >= LEAK_WARN:
            bits.append(f"small holes: {_r(leak, 2)}% of the lines through it never come out ({tot['open_edges']} open edges)")
        if inside_out:
            bits.append(f"{inside_out} bod{'y is' if inside_out == 1 else 'ies are'} inside out")
        if tot["flipped_edges"]:
            bits.append(f"{tot['flipped_edges']} edges where neighbouring faces point opposite ways")
        head = "; ".join(bits)
        fix = "Usually slices, but check the layers where it is: run the repair in cad-kit.md to be sure."
    else:
        v = PASS
        head = f"{len(parts)} part(s), {tot['bodies']} bod{'y' if tot['bodies'] == 1 else 'ies'}, {tot['faces']:,} triangles, closed{crack}"
        fix = ""
    checks.append(_check("watertight", "Closed solid", v, head, numbers, [], fix))

    # ---- layers, contact, what is under what ------------------------------
    t1 = time.perf_counter()
    L = LayerIndex(dz, sc.z0, h)
    nlayers = int(L.ke.max()) if len(L.ke) else 0
    px2 = dz.px * dz.px
    length = dz.tout - dz.tin
    volume = float(length.sum() * px2)
    grid = (dz.H, dz.W)
    sil = np.zeros(dz.W * dz.H, bool)
    sil[dz.col] = True
    sil = sil.reshape(grid)
    first_layer = (L.ks == 0) & (L.ke > 0)
    contact = np.zeros(dz.W * dz.H, bool)
    contact[dz.col[first_layer]] = True
    contact = contact.reshape(grid)

    # ---- bodies and floating ----------------------------------------------
    nb = len(sc.body_part)
    s_body = sc.fbody[dz.s_face]
    grounded = np.zeros(nb, bool)
    grounded[np.unique(s_body[dz.s_t <= sc.z0 + h * 0.5])] = True

    def touching(d: Dexels) -> np.ndarray:
        """Pairs of bodies that overlap or come within TOUCH_TOLERANCE along this direction's lines."""
        if len(d.s_col) < 2:
            return np.zeros((0, 2), np.int64)
        b = sc.fbody[d.s_face]
        hit = (d.s_col[1:] == d.s_col[:-1]) & (b[1:] != b[:-1]) & ((d.s_wafter[:-1] != 0) | (d.s_t[1:] - d.s_t[:-1] < TOUCH_TOLERANCE))
        return np.unique(np.stack([b[:-1][hit], b[1:][hit]], 1), axis=0) if hit.any() else np.zeros((0, 2), np.int64)

    # Bodies joined to each other, looking along all five directions: one resting on another,
    # one pushed into another, or one against another's side.
    pairs = np.concatenate([touching(d) for d in every])
    g = coo_matrix((np.ones(len(pairs), bool), (pairs[:, 0], pairs[:, 1])), shape=(nb, nb))
    ngroups, group = connected_components(g, directed=False)
    group_grounded = np.bincount(group, weights=grounded, minlength=ngroups) > 0
    body_lo = np.full(nb, np.inf)
    np.minimum.at(body_lo, sc.fbody, sc.V[sc.F][:, :, 2].min(1))
    body_hi = np.full(nb, -np.inf)
    np.maximum.at(body_hi, sc.fbody, sc.V[sc.F][:, :, 2].max(1))
    body_area = np.bincount(sc.fbody, weights=sc.fa, minlength=nb)
    tri = sc.V[sc.F]
    body_volume = np.abs(np.bincount(sc.fbody, weights=np.einsum("ij,ij->i", tri[:, 0], np.cross(tri[:, 1], tri[:, 2])), minlength=nb)) / 6.0
    body_min = np.full((nb, 3), np.inf)
    body_max = np.full((nb, 3), -np.inf)
    np.minimum.at(body_min, sc.fbody, tri.min(1))
    np.maximum.at(body_max, sc.fbody, tri.max(1))
    body_thin = (body_max - body_min).min(1)  # its smallest extent along X, Y or Z
    body_cen = np.stack([np.bincount(sc.fbody, weights=sc.fa * sc.V[sc.F].mean(1)[:, k], minlength=nb) for k in range(3)], 1) / np.maximum(body_area, 1e-12)[:, None]

    # ---- first layer and standing up ---------------------------------------
    lab, nobj = ndimage.label(sil, structure=np.ones((3, 3)))
    lab_flat = lab.reshape(-1)
    col_obj = lab_flat[dz.col]

    def object_at(p) -> int:
        """Which separate object on the plate a point belongs to (0: none)."""
        i = int(np.clip((p[0] - dz.origin[0]) / dz.px, 0, dz.W - 1))
        j = int(np.clip((p[1] - dz.origin[1]) / dz.px, 0, dz.H - 1))
        return int(lab[j, i])

    def worst_object(regions: list[dict], key: str) -> float:
        """A plate of ten copies is not ten times worse: add up per object and take the worst."""
        tot: dict[int, float] = {}
        for r in regions:
            o = object_at((r["at"]["x"], r["at"]["y"]))
            tot[o] = tot.get(o, 0.0) + r[key]
        return max(tot.values(), default=0.0)

    mid = 0.5 * (dz.tin + dz.tout)
    xs = dz.origin[0] + (dz.col % dz.W + 0.5) * dz.px
    ys = dz.origin[1] + (dz.col // dz.W + 0.5) * dz.px
    objs = []
    widest = 0.0  # the largest single object, across X or Y
    worst_v, worst_head, where = PASS, "", []
    for o in range(1, nobj + 1):
        m = col_obj == o
        vol = float(length[m].sum() * px2)
        if vol < 1.0:
            continue
        com = np.array([(xs[m] * length[m]).sum(), (ys[m] * length[m]).sum(), (mid[m] * length[m]).sum()]) * px2 / vol
        height = float(dz.tout[m].max() - sc.z0)
        widest = max(widest, float(xs[m].max() - xs[m].min()) + dz.px, float(ys[m].max() - ys[m].min()) + dz.px)
        cmask = contact & (lab == o)
        area = float(cmask.sum() * px2)
        entry = {"volume_mm3": _r(vol, 1), "height_mm": _r(height), "contact_mm2": _r(area, 1), "centre_of_mass": _xyz(com), "com_height_mm": _r(com[2] - sc.z0)}
        v = PASS
        msg = ""
        if area < 0.5:
            entry["margin_mm"] = None
            v, msg = FAIL, "has nothing on the plate"
        else:
            jj, ii = np.nonzero(cmask & ~ndimage.binary_erosion(cmask))
            pts = np.stack([dz.origin[0] + (ii + 0.5) * dz.px, dz.origin[1] + (jj + 0.5) * dz.px], 1)
            margin = _hull_margin(pts, com[:2])
            eqd = 2 * math.sqrt(area / math.pi)
            lean = math.degrees(math.atan2(margin, max(com[2] - sc.z0, 1e-6))) if margin > 0 else 0.0
            entry.update({"margin_mm": _r(margin), "lean_to_tip_deg": _r(lean, 1), "slenderness": _r(height / eqd)})
            if margin < 0:
                v, msg = FAIL, f"centre of mass is {_r(-margin, 1)} mm outside its footprint: only the plate's grip holds it"
            elif lean < TIP_WARN_DEG and height > SLENDER_MIN_HEIGHT:
                v, msg = WARN, f"a {_r(lean, 1)} degree lean tips it (centre of mass {_r(com[2] - sc.z0, 1)} mm up, {_r(margin, 1)} mm inside the edge of its footprint)"
            elif height / eqd > SLENDER_WARN and height > SLENDER_MIN_HEIGHT:
                v, msg = WARN, f"{_r(height, 1)} mm tall on a {_r(area, 1)} mm2 foot ({_r(height / eqd, 1)} times as tall as the foot is wide)"
            elif area < CONTACT_MIN_AREA and height > SMALL_FOOT_TALL * eqd:
                v, msg = WARN, f"only {_r(area, 1)} mm2 touches the plate under a part {_r(height, 1)} mm tall"
        entry["verdict"] = v
        objs.append(entry)
        if v != PASS:
            where.append({"at": _xyz(com), "place": describe_place(sc, com), "problem": msg, **{k: entry[k] for k in ("contact_mm2", "height_mm")}})
        if RANK[v] > RANK[worst_v]:
            worst_v, worst_head = v, msg
        markers.append({"kind": "com", "p": [com[0], com[1], sc.z0], "bad": v != PASS})
    total_contact = float(contact.sum() * px2)
    numbers = {"contact_mm2": _r(total_contact, 1), "objects_on_plate": len(objs), "objects": objs[:12], "volume_mm3": _r(volume, 1)}
    if worst_v == PASS:
        head = f"{_r(total_contact, 1)} mm2 on the plate" + (f" across {len(objs)} separate objects" if len(objs) > 1 else "") + "; centre of mass over the footprint"
        checks.append(_check("first_layer", "First layer and balance", PASS, head, numbers))
    else:
        nbad = len(where)
        head = (f"{nbad} of {len(objs)} objects: " if len(objs) > 1 else "") + worst_head
        fix = "Give it a wider foot or lay it down; a brim (brim_type outer_only, brim_width 5) helps a small foot grip." if worst_v == WARN else "Re-orient it so the heavy side is over the plate, or add a foot under the centre of mass."
        checks.append(_check("first_layer", "First layer and balance", worst_v, head, numbers, where[:8], fix))
    # ---- size ---------------------------------------------------------------
    # The whole design must be inside the bed. Room at the edge is judged on the largest single
    # object: a plate of several is something the slicer has already arranged.
    numbers = {"size_mm": [_r(s) for s in size], "largest_object_mm": _r(widest, 1), "objects_on_plate": len(objs), "bed_mm": [BED_X, BED_Y, BED_Z]}
    dims = f"{_r(size[0], 1)} x {_r(size[1], 1)} x {_r(size[2], 1)} mm"
    too = [f"{a} {_r(s, 1)} > {lim:.0f}" for a, s, lim in zip("XYZ", size, (BED_X, BED_Y, BED_Z)) if s > lim + MEASURE_SLACK]
    if too:
        turned = size[0] <= BED_Y and size[1] <= BED_X
        cornerwise = math.hypot(*size[:2]) <= math.hypot(BED_X, BED_Y) and min(size[:2]) < 60
        tip = " It may fit laid corner to corner." if cornerwise and not turned and size[2] <= BED_Z else ""
        checks.append(_check("bed_fit", "Fits the printer", FAIL, f"too big for the {BED_X:.0f} mm bed: {', '.join(too)} mm.{tip}", numbers, [], "Scale it, turn it, or split it into pieces that pin together."))
    elif widest > BED_X - 2 * BED_EDGE_MARGIN:
        checks.append(_check("bed_fit", "Fits the printer", WARN, f"{dims} fits, but one object is {_r(widest, 1)} mm across: under {BED_EDGE_MARGIN:.0f} mm to the edge, no room for a brim", numbers, [], "Fine without a brim. With one, shrink it a little."))
    elif nfil > 1 and len(objs) == 1 and size[0] > BED_X - PRIME_TOWER_ROOM and size[1] > BED_Y - PRIME_TOWER_ROOM:
        checks.append(_check("bed_fit", "Fits the printer", WARN, f"{dims} leaves no {PRIME_TOWER_ROOM:.0f} mm strip beside it for the prime tower a multi-colour print needs", numbers, [], "Shrink it or turn it so one side has room."))
    else:
        checks.append(_check("bed_fit", "Fits the printer", PASS, f"{dims} on a {BED_X:.0f} mm bed", numbers))
    timing["layers_bodies_contact"] = time.perf_counter() - t1

    # ---- undersides: overhangs, mid-air starts, bridges ---------------------
    t1 = time.perf_counter()
    node = np.flatnonzero((L.ks >= 1) & (L.ke > L.ks))
    ncol, nk = dz.col[node], L.ks[node]
    self_below = L.solid(ncol, nk - 1)
    anchored = self_below.copy()
    xcol = ncol % dz.W
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            if dx == 0 and dy == 0:
                continue
            ok = (xcol + dx >= 0) & (xcol + dx < dz.W)
            c2 = ncol + dx + dy * dz.W
            anchored |= ok & L.solid(c2, nk) & L.solid(c2, nk - 1)
    exposed = ~self_below
    nz = np.clip(np.abs(sc.fn[dz.fin[node], 2]), 1e-3, 1.0)  # how squarely the underside faces down
    ang = np.degrees(np.arcsin(nz))  # from vertical
    a_true = px2 / nz
    over45 = exposed & (ang > OVERHANG_WARN_DEG + ANGLE_SLACK)
    over60 = exposed & (ang > OVERHANG_FAIL_DEG + ANGLE_SLACK)
    comp = _components(ncol, nk, dz.W, L.big)
    ncomp = int(comp.max()) + 1 if len(comp) else 0
    comp_anch = np.bincount(comp, weights=anchored, minlength=ncomp) > 0
    comp_n = np.bincount(comp, minlength=ncomp)
    island_ids = np.flatnonzero(~comp_anch & (comp_n * px2 >= ISLAND_MIN_AREA))
    pts_node = dz.point(ncol, dz.tin[node])
    in_island = np.isin(comp, island_ids)
    # A body floats when it is not on the plate and is not joined, through any chain of bodies,
    # to one that is. Whatever else starts in mid-air is a feature of a body that hangs.
    adrift = [b for b in range(nb) if not group_grounded[group[b]]]
    # Not everything adrift matters. A speck has no volume to speak of and is dropped. A sliver
    # thinner than one line is never extruded: it is a leftover worth deleting, not a failed print.
    specks = [b for b in adrift if body_volume[b] < SPECK_VOLUME]
    slivers = [b for b in adrift if b not in specks and (body_thin[b] < LINE_WIDTH - MEASURE_SLACK or body_volume[b] < SLIVER_VOLUME)]
    floating = [b for b in adrift if b not in specks and b not in slivers]
    islands = []
    for cid in island_ids:
        m = comp == cid
        p = pts_node[m].mean(0)
        body = int(np.bincount(sc.fbody[dz.fin[node][m]]).argmax())
        if group_grounded[group[body]]:
            islands.append({"at": _xyz(p), "place": describe_place(sc, p), "height_above_plate": _r(p[2] - sc.z0), "area_mm2": _r(m.sum() * px2), "part": parts[sc.body_part[body]].name, "_p": p})
    islands.sort(key=lambda d: -d["area_mm2"])
    island_area = sum(d["area_mm2"] for d in islands)
    for d in islands[:12]:
        markers.append({"kind": "island", "p": d["_p"].tolist()})
    for d in islands:
        d.pop("_p", None)

    def body_where(bodies: list[int]) -> list[dict]:
        out = []
        for bdy in sorted(bodies, key=lambda b: -body_volume[b])[:8]:
            p = body_cen[bdy].copy()
            p[2] = body_lo[bdy]
            markers.append({"kind": "floating", "p": p.tolist()})
            out.append({"part": parts[sc.body_part[bdy]].name, "lowest_point_above_plate": _r(body_lo[bdy] - sc.z0), "at": _xyz(p), "place": describe_place(sc, p), "volume_mm3": _r(body_volume[bdy], 2), "size_mm": [_r(v) for v in (body_max[bdy] - body_min[bdy])]})
        return out

    float_faces = np.isin(sc.fbody, floating + slivers)
    numbers = {"bodies": nb, "touching_groups": int(ngroups), "floating": len(floating), "floating_slivers": len(slivers), "specks_ignored": len(specks)}
    if floating:
        where = body_where(floating)
        w = where[0]
        head = f"{len(floating)} of {nb} bodies float; the largest ({w['part']}, {w['volume_mm3']} mm3) has its lowest point {w['lowest_point_above_plate']} mm above the plate and touches nothing that stands on it"
        checks.append(_check("bodies", "Bodies on the plate", FAIL, head, numbers, where, f"Move it down onto the plate or onto the body it belongs to, or join it to the rest. Parts that should touch must share a face or overlap: a gap of {TOUCH_TOLERANCE} mm or more is a gap."))
    elif slivers:
        where = body_where(slivers)
        w = where[0]
        head = f"{len(slivers)} stray sliver(s) float free; the largest is {w['size_mm'][0]} x {w['size_mm'][1]} x {w['size_mm'][2]} mm, {w['lowest_point_above_plate']} mm above the plate: too thin to print, so nothing will come of it, but it is a leftover"
        checks.append(_check("bodies", "Bodies on the plate", WARN, head, numbers, where, "Delete it: it is usually what a cut left behind, and it means the cut did not do what was meant."))
    else:
        head = f"{nb} bodies, each on the plate or joined to another" if nb > 1 else "one body, on the plate"
        checks.append(_check("bodies", "Bodies on the plate", PASS, head, numbers))

    # Flat ceilings: held at both ends (a bridge) or sticking out (a ledge). Each is looked at
    # together with everything else that starts in its layer beside it, so a chamfer between
    # a ceiling and its wall does not hide the wall.
    flat = exposed & (ang >= BRIDGE_FLAT_DEG) & ~in_island
    bridges, shelves = [], []
    bridged_node = np.zeros(len(node), bool)
    far_node = np.zeros(len(node), bool)
    if flat.any():
        comp_flat = np.bincount(comp, weights=flat, minlength=ncomp)
        by_comp = np.argsort(comp, kind="stable")
        starts = np.searchsorted(comp[by_comp], np.arange(ncomp + 1))
        for cid in np.argsort(-comp_flat)[:400]:
            if comp_flat[cid] * px2 < LEDGE_MIN_AREA:
                break
            sel = by_comp[starts[cid] : starts[cid + 1]]
            k = int(nk[sel[0]])
            jj, ii = ncol[sel] // dz.W, ncol[sel] % dz.W
            j0, j1, i0, i1 = jj.min() - 1, jj.max() + 2, ii.min() - 1, ii.max() + 2
            R = np.zeros((j1 - j0, i1 - i0), bool)
            R[jj - j0, ii - i0] = True
            Fm = np.zeros_like(R)
            Fm[jj - j0, ii - i0] = flat[sel]
            gj, gi = np.mgrid[j0:j1, i0:i1]
            inb = (gj >= 0) & (gj < dz.H) & (gi >= 0) & (gi < dz.W)
            cc = (gj * dz.W + gi).reshape(-1)
            kk = np.full(len(cc), k)
            sup = (L.solid(cc, kk) & L.solid(cc, kk - 1)).reshape(R.shape) & inb & ~R
            dist = ndimage.distance_transform_edt(~sup) * dz.px if sup.any() else np.full(R.shape, np.inf)
            deepest = float(dist[Fm].max())
            span = np.minimum(_bounded_runs(R, sup), _bounded_runs(R.T, sup.T).T) * dz.px
            # Held at both ends only counts when the far end is not much further than the near one:
            # a ledge along a wall is not a bridge because the wall has ends.
            held = np.isfinite(span) & (span <= 3.0 * deepest + 2 * dz.px)
            bridged = held & Fm
            p = pts_node[sel][flat[sel]].mean(0)
            if bridged.sum() * px2 >= BRIDGE_MIN_AREA:
                bridges.append({"at": _xyz(p), "place": describe_place(sc, p), "span_mm": _r(float(np.percentile(span[bridged], 98)), 1), "area_mm2": _r(bridged.sum() * px2, 1), "height_above_plate": _r(p[2] - sc.z0)})
            bridged_node[sel[held[jj - j0, ii - i0]]] = True
            loose = Fm & ~held
            far_node[sel[(loose & (dist > LIP_OK_REACH))[jj - j0, ii - i0]]] = True
            if loose.sum() * px2 >= LEDGE_MIN_AREA:
                pl = pts_node[sel][loose[jj - j0, ii - i0]].mean(0)
                shelves.append({"at": _xyz(pl), "place": describe_place(sc, pl), "reach_mm": _r(min(float(dist[loose].max()), 999.0), 1), "area_mm2": _r(loose.sum() * px2, 1), "height_above_plate": _r(pl[2] - sc.z0)})
    bridges.sort(key=lambda d: -d["span_mm"])
    shelves.sort(key=lambda d: -d["reach_mm"])

    hang45 = over45 & ~bridged_node
    hang60 = over60 & ~bridged_node
    lip = flat & ~bridged_node & ~far_node
    area45 = float(a_true[hang45].sum())
    area60 = float(a_true[hang60].sum())
    lip_area = float(a_true[lip].sum())
    node_obj = lab_flat[ncol]
    counted60 = float(np.bincount(node_obj, weights=a_true * (hang60 & ~lip), minlength=nobj + 1).max())
    counted45 = float(np.bincount(node_obj, weights=a_true * (hang45 & ~lip), minlength=nobj + 1).max())
    far_shelf = [s for s in shelves if s["reach_mm"] > SHELF_OK_REACH and s["area_mm2"] >= BRIDGE_MIN_AREA]
    fatal_shelf = [s for s in far_shelf if s["reach_mm"] >= LEDGE_FAIL_REACH and s["area_mm2"] >= LEDGE_FAIL_AREA]
    numbers = {
        "steeper_than_45_mm2": _r(area45, 1),
        "steeper_than_60_mm2": _r(area60, 1),
        "of_which_lips_under_1mm_mm2": _r(lip_area, 1),
        "starts_in_mid_air": len(islands),
        "mid_air_first_layer_mm2": _r(island_area, 1),
        "flat_ledges": len(shelves),
        "longest_ledge_reach_mm": shelves[0]["reach_mm"] if shelves else 0,
        "underside_total_mm2": _r(float(a_true[exposed].sum()), 1),
    }
    where = [{"kind": "starts in mid-air", **d} for d in islands[:6]] + [{"kind": "flat ledge", **d} for d in far_shelf[:6]]
    if (hang60 & ~lip).any():
        # Where the steep area is, as up to four clumps.
        for d in _clumps(pts_node[hang60 & ~lip], a_true[hang60 & ~lip], sc, 4):
            where.append({"kind": "steeper than 60", **d})
    fix = "Turn it so the overhang becomes a wall, chamfer the underside to 45 degrees, or slice with supports (enable_support true, support_type tree(auto))."
    areas = f"{_r(area45, 0):.0f} mm2 of underside is steeper than 45 degrees from vertical with nothing under it, {_r(area60, 0):.0f} mm2 steeper than 60"
    if island_area >= ISLAND_FAIL_AREA or fatal_shelf:
        bits = []
        if islands:
            bits.append(f"{len(islands)} place(s) start in mid-air with nothing under or beside them ({_r(island_area, 1)} mm2)")
        if fatal_shelf:
            bits.append(f"a flat ledge sticks out {fatal_shelf[0]['reach_mm']} mm over nothing ({fatal_shelf[0]['area_mm2']} mm2)")
        bits.append(areas)
        checks.append(_check("overhangs", "Overhangs", FAIL, "; ".join(bits), numbers, where, fix))
    elif islands or counted60 >= OVERHANG_60_WARN_AREA or counted45 >= OVERHANG_45_WARN_AREA or far_shelf:
        bits = []
        if islands:
            bits.append(f"{len(islands)} small place(s) start in mid-air ({_r(island_area, 1)} mm2)")
        if far_shelf:
            bits.append(f"a flat ledge sticks out {far_shelf[0]['reach_mm']} mm ({far_shelf[0]['area_mm2']} mm2)")
        bits.append(areas)
        checks.append(_check("overhangs", "Overhangs", WARN, "; ".join(bits) + ": it will droop or look rough there without support", numbers, where, fix))
    else:
        checks.append(_check("overhangs", "Overhangs", PASS, f"{_r(area45, 0):.0f} mm2 steeper than 45 degrees, {_r(area60, 0):.0f} mm2 steeper than 60" + (f" ({_r(lip_area, 0):.0f} mm2 of that is lips under {LIP_OK_REACH:.0f} mm)" if lip_area >= 1 else "") + ": prints without support", numbers))

    numbers = {"bridges": len(bridges), "longest_span_mm": bridges[0]["span_mm"] if bridges else 0, "bridged_mm2": _r(sum(b["area_mm2"] for b in bridges), 1)}
    if bridges and bridges[0]["span_mm"] > BRIDGE_FAIL_SPAN:
        checks.append(_check("bridges", "Bridges", FAIL, f"a flat ceiling spans {bridges[0]['span_mm']} mm between its supports ({len(bridges)} bridge(s) in all); over {BRIDGE_FAIL_SPAN:.0f} mm sags badly", numbers, bridges[:6], "Add a rib or a pillar under it, arch or chamfer the ceiling, or slice with supports."))
    elif bridges and bridges[0]["span_mm"] > BRIDGE_WARN_SPAN:
        checks.append(_check("bridges", "Bridges", WARN, f"a flat ceiling spans {bridges[0]['span_mm']} mm ({len(bridges)} bridge(s)); PLA bridges {BRIDGE_WARN_SPAN:.0f} mm cleanly, more sags a little", numbers, bridges[:6], "Fine for a hidden face. For a clean one, shorten the span or chamfer it."))
    else:
        head = f"{len(bridges)} bridge(s), longest {bridges[0]['span_mm']} mm" if bridges else "no bridges"
        checks.append(_check("bridges", "Bridges", PASS, head, numbers, bridges[:4]))
    f_ex = dz.fin[node]
    flag[f_ex[hang45]] = np.maximum(flag[f_ex[hang45]], FLAG_OVER45)
    flag[f_ex[hang60]] = np.maximum(flag[f_ex[hang60]], FLAG_OVER60)
    flag[f_ex[bridged_node]] = np.maximum(flag[f_ex[bridged_node]], FLAG_BRIDGE)
    flag[f_ex[in_island]] = FLAG_AIR
    flag[float_faces] = FLAG_AIR
    timing["undersides"] = time.perf_counter() - t1

    # ---- holes -----------------------------------------------------------------
    t1 = time.perf_counter()
    holes = _holes_vertical(dz, L, sil, sc, nlayers)
    timing["holes_z"] = time.perf_counter() - t1

    # ---- walls, strokes and slots: four horizontal directions --------------------
    t1 = time.perf_counter()
    thin_pts, thin_w, thin_a, thin_dir = [], [], [], []
    gap_pts, gap_w, gap_a, gap_dir, gap_fil = [], [], [], [], []
    fil_of_face = np.array([p.filament for p in parts])[sc.fpart]
    for di, angle in enumerate(SIDE_ANGLES):
        dx = side_dex[angle]
        d = dx.frame[2]
        ain = np.abs(sc.fn[dx.fin] @ d)
        aout = np.abs(sc.fn[dx.fout] @ d)
        al = np.minimum(ain, aout)
        # Thickness is the length along the line times how squarely the wall faces it. For a
        # curved wall the two faces are not quite parallel, so "the wall" is their average.
        across = sc.fn[dx.fin] - sc.fn[dx.fout]
        square = np.abs(across @ d) / np.maximum(np.linalg.norm(across, axis=1), 1e-12)
        w = (dx.tout - dx.tin) * square
        par = np.einsum("ij,ij->i", sc.fn[dx.fin], sc.fn[dx.fout]) <= -WALL_PARALLEL_COS
        m = (al >= WALL_FACING_COS) & par & (w < THIN_WARN - MEASURE_SLACK)
        if m.any():
            thin_pts.append(dx.point(dx.col[m], 0.5 * (dx.tin[m] + dx.tout[m])))
            thin_w.append(w[m])
            thin_a.append(dx.px * dx.px / square[m])
            thin_dir.append(np.full(int(m.sum()), di))
            f1, f2 = dx.fin[m], dx.fout[m]
            code = np.where(w[m] < THIN_FAIL - MEASURE_SLACK, FLAG_THIN1, FLAG_THIN2)
            np.maximum.at(flag, f1, code)
            np.maximum.at(flag, f2, code)
        if len(dx.col) > 1:
            same = dx.col[1:] == dx.col[:-1]
            gap = dx.tin[1:] - dx.tout[:-1]
            a1 = np.abs(sc.fn[dx.fout[:-1]] @ d)
            a2 = np.abs(sc.fn[dx.fin[1:]] @ d)
            ag = np.minimum(a1, a2)
            facing = sc.fn[dx.fout[:-1]] - sc.fn[dx.fin[1:]]
            gw = gap * np.abs(facing @ d) / np.maximum(np.linalg.norm(facing, axis=1), 1e-12)
            parg = np.einsum("ij,ij->i", sc.fn[dx.fout[:-1]], sc.fn[dx.fin[1:]]) <= -WALL_PARALLEL_COS
            mg = same & (ag >= WALL_FACING_COS) & parg & (gw < GAP_WARN - MEASURE_SLACK)
            if mg.any():
                gap_pts.append(dx.point(dx.col[1:][mg], 0.5 * (dx.tin[1:][mg] + dx.tout[:-1][mg])))
                gap_w.append(gw[mg])
                gap_a.append(dx.px * dx.px / ag[mg])
                gap_dir.append(np.full(int(mg.sum()), di))
                gap_fil.append(fil_of_face[dx.fout[:-1][mg]] != fil_of_face[dx.fin[1:][mg]])
                np.maximum.at(flag, dx.fout[:-1][mg], FLAG_GAP)
                np.maximum.at(flag, dx.fin[1:][mg], FLAG_GAP)
    def cat(xs, shape=(0,), dtype=float):
        return np.concatenate(xs) if xs else np.zeros(shape, dtype)

    thin_pts, thin_w, thin_a, thin_dir = cat(thin_pts, (0, 3)), cat(thin_w), cat(thin_a), cat(thin_dir, dtype=int)
    gap_pts, gap_w, gap_a, gap_dir, gap_fil = cat(gap_pts, (0, 3)), cat(gap_w), cat(gap_a), cat(gap_dir, dtype=int), cat(gap_fil, dtype=bool)
    regions = _regions(thin_pts, thin_w, thin_a, thin_dir, sc)
    walls = [r for r in regions if r["height_mm"] > DETAIL_MAX_HEIGHT]
    strokes = [r for r in regions if r["height_mm"] <= DETAIL_MAX_HEIGHT]

    # Flat sheets, from the Z lines, by the layers they cover.
    zflat = np.minimum(np.abs(sc.fn[dz.fin, 2]), np.abs(sc.fn[dz.fout, 2])) >= 0.95
    covered = L.ke - L.ks
    z_gone = zflat & (covered <= 0)
    z_one = zflat & (covered == 1) & (L.ks > 0)
    zm = z_gone | z_one
    sheet_warn = float(zm.sum() * px2)
    sheet_fail = float(z_gone.sum() * px2)
    if zm.any():
        code = np.where(z_gone[zm], FLAG_THIN1, FLAG_THIN2)
        np.maximum.at(flag, dz.fin[zm], code)
        np.maximum.at(flag, dz.fout[zm], code)

    wall_fail = worst_object(walls, "under_one_line_mm2")
    wall_warn = worst_object(walls, "area_mm2")
    numbers = {
        "wall_under_two_lines_mm2": _r(sum(r["area_mm2"] for r in walls), 1),
        "wall_under_one_line_mm2": _r(sum(r["under_one_line_mm2"] for r in walls), 1),
        "worst_object_under_two_lines_mm2": _r(wall_warn, 1),
        "worst_object_under_one_line_mm2": _r(wall_fail, 1),
        "thinnest_wall_mm": min((r["thinnest_mm"] for r in walls), default=None),
        "sheet_one_layer_thick_mm2": _r(sheet_warn - sheet_fail, 1),
        "sheet_too_thin_to_print_mm2": _r(sheet_fail, 1),
        "regions": len(walls),
    }
    wwhere = [{k: v for k, v in r.items() if not k.startswith("_")} for r in walls[:8]]
    if zm.any() and sheet_warn >= THIN_WARN_AREA:
        pz = dz.point(dz.col[zm], mid[zm])
        for d in _clumps(pz, np.full(len(pz), px2), sc, 3):
            wwhere.append({"kind": "thin sheet", "thinnest_mm": _r(float(length[zm].min())), **d})
    fix = f"Thicken to {THIN_WARN:.1f} mm or more (two lines of a 0.4 nozzle); 1.2 mm for anything that takes a load."
    if wall_fail >= THIN_FAIL_AREA or sheet_fail >= THIN_FAIL_AREA:
        bits = []
        if wall_fail >= THIN_FAIL_AREA:
            w0 = min(walls, key=lambda r: r["thinnest_mm"])
            bits.append(f"{numbers['wall_under_one_line_mm2']:.0f} mm2 of wall is thinner than one line ({LINE_WIDTH} mm) and will not print; thinnest {w0['thinnest_mm']} mm at the {w0['place']}")
        if sheet_fail >= THIN_FAIL_AREA:
            bits.append(f"{_r(sheet_fail, 0):.0f} mm2 of flat sheet is too thin to be in any {h} mm layer and will not print")
        checks.append(_check("thin_walls", "Wall thickness", FAIL, "; ".join(bits), numbers, wwhere, fix))
    elif wall_warn >= THIN_WARN_AREA or sheet_warn >= THIN_WARN_AREA:
        bits = []
        if wall_warn >= THIN_WARN_AREA:
            w0 = min(walls, key=lambda r: r["thinnest_mm"])
            bits.append(f"{numbers['wall_under_two_lines_mm2']:.0f} mm2 of wall is under two lines ({THIN_WARN} mm) and prints as one line doubled back on itself: fragile; thinnest {w0['thinnest_mm']} mm at the {w0['place']}")
        if sheet_warn >= THIN_WARN_AREA:
            bits.append(f"{_r(sheet_warn, 0):.0f} mm2 of flat sheet is a single layer thick")
        checks.append(_check("thin_walls", "Wall thickness", WARN, "; ".join(bits), numbers, wwhere, fix))
    else:
        checks.append(_check("thin_walls", "Wall thickness", PASS, f"no wall under {THIN_WARN} mm" + (f" (ignoring {_r(wall_warn, 1)} mm2 of tips and corners)" if wall_warn > 0 else ""), numbers))

    # ---- fine detail: narrowest strokes and slots -------------------------------
    same_fil_gap = ~gap_fil
    slots = _regions(gap_pts[same_fil_gap], gap_w[same_fil_gap], gap_a[same_fil_gap], gap_dir[same_fil_gap], sc, fail=GAP_FAIL, warn=GAP_WARN)
    slots = [s for s in slots if s["area_mm2"] >= DETAIL_MIN_AREA]
    strokes = [s for s in strokes if s["area_mm2"] >= DETAIL_MIN_AREA]
    s_min = min((s["thinnest_mm"] for s in strokes), default=None)
    g_min = min((s["thinnest_mm"] for s in slots), default=None)
    s_fail = worst_object(strokes, "under_one_line_mm2")
    s_warn = worst_object(strokes, "under_warn_mm2")
    g_fail = worst_object(slots, "under_one_line_mm2")
    g_warn = worst_object(slots, "area_mm2")
    numbers = {
        "narrowest_stroke_mm": s_min,
        "stroke_under_0.6_mm2": _r(sum(s["under_warn_mm2"] for s in strokes), 1),
        "stroke_under_one_line_mm2": _r(sum(s["under_one_line_mm2"] for s in strokes), 1),
        "narrowest_slot_mm": g_min,
        "slot_under_0.4_mm2": _r(sum(s["area_mm2"] for s in slots), 1),
        "slot_under_0.2_mm2": _r(sum(s["under_one_line_mm2"] for s in slots), 1),
    }
    dwhere = [{"kind": "stroke", **{k: v for k, v in r.items() if not k.startswith("_")}} for r in strokes[:5]] + [{"kind": "slot", **{k: v for k, v in r.items() if not k.startswith("_")}} for r in slots[:5]]
    bits = []
    v = PASS
    if s_fail >= DETAIL_FAIL_AREA:
        v = FAIL
        bits.append(f"raised or cut detail as narrow as {s_min} mm: under one line ({STROKE_FAIL} mm) it is not drawn")
    elif s_warn >= DETAIL_WARN_AREA:
        v = WARN
        bits.append(f"narrowest stroke {s_min} mm: under {STROKE_WARN} mm, letters blur")
    if g_fail >= DETAIL_FAIL_AREA:
        v = FAIL
        bits.append(f"slots as narrow as {g_min} mm: under {GAP_FAIL} mm the two sides fuse")
    elif g_warn >= DETAIL_WARN_AREA:
        v = WARN if v == PASS else v
        bits.append(f"narrowest slot {g_min} mm: under {GAP_WARN} mm it half-fills")
    if v == PASS:
        head = "no stroke under 0.6 mm and no slot under 0.4 mm"
        if s_min is not None or g_min is not None:
            head = "; ".join(x for x in [f"narrowest stroke {s_min} mm" if s_min else "", f"narrowest slot {g_min} mm" if g_min else ""] if x) + " (too little of it to matter)"
        checks.append(_check("fine_detail", "Text and fine detail", PASS, head, numbers))
    else:
        checks.append(_check("fine_detail", "Text and fine detail", v, "; ".join(bits), numbers, dwhere, "Use a bolder font or make it bigger: strokes 0.6 mm or more, the gaps inside letters 0.4 mm or more. Text prints sharpest on a top face."))

    # ---- holes verdict (needs the side lines for holes on their side) -------------
    side_holes = []
    for angle in (0.0, 90.0):
        side_holes += _holes_sideways(side_dex[angle], sc, "X" if angle == 0.0 else "Y")
    round_v = [hh for hh in holes if hh["round"]]
    numbers = {
        "vertical": len(holes),
        "vertical_round": len(round_v),
        "smallest_round_mm": min((hh["diameter_mm"] for hh in round_v), default=None),
        "sideways": len(side_holes),
        "largest_sideways_round_mm": max((hh["diameter_mm"] for hh in side_holes if hh["round"]), default=None),
    }
    hwhere = sorted(round_v, key=lambda d: d["diameter_mm"])[:6] + sorted(side_holes, key=lambda d: -d["diameter_mm"])[:4]
    tiny = [hh for hh in round_v if hh["diameter_mm"] < HOLE_FAIL_DIAMETER - MEASURE_SLACK]
    small = [hh for hh in round_v if hh["diameter_mm"] < HOLE_WARN_DIAMETER - 0.05]
    wide = [hh for hh in side_holes if hh["round"] and hh["diameter_mm"] > HOLE_SIDEWAYS_WARN]
    fix = f"Vertical holes print about {HOLE_SHRINK} mm small: draw them that much over size, and {HOLE_WARN_DIAMETER} mm or more if they must stay open. Give a big sideways hole a teardrop or a flat-topped arch."
    if tiny:
        checks.append(_check("holes", "Holes", FAIL, f"{len(tiny)} round vertical hole(s) under {HOLE_FAIL_DIAMETER} mm (smallest {min(hh['diameter_mm'] for hh in tiny)} mm): the wall around each closes on itself", numbers, hwhere, fix))
    elif small or wide:
        bits = []
        if small:
            bits.append(f"{len(small)} round vertical hole(s) under {HOLE_WARN_DIAMETER} mm (smallest {min(hh['diameter_mm'] for hh in small)} mm): they print about {HOLE_SHRINK} mm smaller and may need clearing")
        if wide:
            bits.append(f"a {max(hh['diameter_mm'] for hh in wide)} mm round hole on its side will sag at the top")
        checks.append(_check("holes", "Holes", WARN, "; ".join(bits), numbers, hwhere, fix))
    else:
        n = len(round_v) + len(side_holes)
        head = "no holes" if not (holes or side_holes) else f"{len(holes)} vertical opening(s) ({len(round_v)} round, smallest {numbers['smallest_round_mm']} mm), {len(side_holes)} sideways" if round_v else f"{len(holes)} vertical opening(s), none round; {len(side_holes)} sideways"
        checks.append(_check("holes", "Holes", PASS, head + (f". Vertical holes print about {HOLE_SHRINK} mm small." if n else ""), numbers, hwhere))
    timing["walls_detail_holes"] = time.perf_counter() - t1

    # ---- colours ---------------------------------------------------------------
    t1 = time.perf_counter()
    if nfil > 1:
        fils = sorted({p.filament for p in parts})
        per = {}
        vol_sum = 0.0
        occ = np.zeros((len(fils), nlayers + 2))
        thick = np.zeros(dz.W * dz.H)
        for fi, f in enumerate(fils):
            faces = np.flatnonzero(fil_of_face == f)
            df = dexels(sc, frame_for(None), faces=faces, like=dz)
            Lf = LayerIndex(df, sc.z0, h)
            lenf = df.tout - df.tin
            vol_f = float(lenf.sum() * df.px * df.px)
            vol_sum += vol_f
            ks = np.clip(Lf.ks, 0, nlayers + 1)
            ke = np.clip(Lf.ke, 0, nlayers + 1)
            d = np.bincount(ks, minlength=nlayers + 2).astype(float) - np.bincount(ke, minlength=nlayers + 2)
            occ[fi] = np.cumsum(d)[: nlayers + 2] * df.px * df.px
            np.add.at(thick, df.col, lenf)
            layers = np.flatnonzero(occ[fi] >= COLOR_MIN_AREA)
            per[f] = {"filament": f, "volume_mm3": _r(vol_f, 1), "layers": int(len(layers)), "from_z": _r(layers.min() * h) if len(layers) else None, "to_z": _r((layers.max() + 1) * h) if len(layers) else None}
        present = occ >= COLOR_MIN_AREA
        ncol_layer = present.sum(0)
        shared = int((ncol_layer >= 2).sum())
        est_changes = _count_changes([{f for f, on in zip(fils, present[:, k]) if on} for k in range(present.shape[1])])
        overlap = max(vol_sum - volume, 0.0)
        union_len = np.zeros(dz.W * dz.H)
        np.add.at(union_len, dz.col, length)
        ov_cols = np.flatnonzero(thick - union_len > 0.05) if thick.any() else np.zeros(0, np.int64)
        cgap = gap_fil & (gap_w < COLOR_GAP_MAX) & (gap_w > TOUCH_TOLERANCE)
        cgap_area = float(_dir_max(gap_a[cgap], gap_dir[cgap]))
        # Seams in Z too: one colour ending just under where another starts.
        if len(dz.s_col) > 1:
            sf = fil_of_face[dz.s_face]
            zg = dz.s_t[1:] - dz.s_t[:-1]
            zgap = (dz.s_col[1:] == dz.s_col[:-1]) & (dz.s_wafter[:-1] == 0) & (sf[1:] != sf[:-1]) & (zg > TOUCH_TOLERANCE) & (zg < COLOR_GAP_MAX)
            zgap_area = float(zgap.sum() * px2)
        else:
            zgap_area = 0.0
        gap_total = cgap_area + zgap_area
        numbers = {"filaments": fils, "claimed_twice_mm3": _r(overlap, 1), "seam_gap_mm2": _r(gap_total, 1), "widest_seam_gap_mm": _r(float(gap_w[cgap].max()), 2) if cgap.any() else 0}
        cw = []
        if len(ov_cols):
            pz = dz.point(ov_cols, np.full(len(ov_cols), sc.z0))
            for d in _clumps(pz, (thick - union_len)[ov_cols] * px2, sc, 3):
                d["overlap_mm3"] = d.pop("area_mm2")
                cw.append({"kind": "two colours claim this", **d})
        if cgap.any():
            for d in _clumps(gap_pts[cgap], gap_a[cgap], sc, 3):
                cw.append({"kind": "gap between colours", **d})
        bits = []
        v = PASS
        if overlap >= COLOR_OVERLAP_WARN:
            v = WARN
            bits.append(f"{_r(overlap, 1)} mm3 is claimed by two colours: the slicer gives it to whichever part comes later in the list")
        if gap_total >= COLOR_GAP_WARN:
            v = WARN
            bits.append(f"{_r(gap_total, 1)} mm2 of seam where two colours stop {TOUCH_TOLERANCE} to {COLOR_GAP_MAX} mm short of each other")
        if v == PASS:
            checks.append(_check("color_fit", "Colours fit together", PASS, f"{len(fils)} colours meet with no overlap and no gap", numbers))
        else:
            checks.append(_check("color_fit", "Colours fit together", v, "; ".join(bits), numbers, cw, "Cut each colour out of the others (base minus inlay) so every point belongs to exactly one part, and build them from the same outline so they share an edge."))
        # ---- colours in view ---------------------------------------------------
        # A colour nobody can see costs filament and colour changes for nothing. From each of ten
        # sides, how much of each colour's outline is at the surface?
        t2 = time.perf_counter()
        nf = len(fils)
        fidx = np.searchsorted(fils, fil_of_face).astype(np.uint16)
        outline, show = np.zeros(nf), np.zeros(nf)
        side = [""] * nf
        part_show = np.zeros(len(parts))
        several = len(parts) > nf  # some colour is more than one part, so one of its parts could be lost alone
        for d, names in zip(every, SIDE_NAMES):
            if len(d.s_col) == 0:
                continue
            px2d = d.px * d.px
            on_lines, at_near, at_far, at_surface = _in_view(d, fidx, nf)
            outline = np.maximum(outline, on_lines * px2d)
            for a, name in zip((at_near * px2d, at_far * px2d), names):
                for k in np.flatnonzero(a > show):
                    show[k], side[k] = a[k], name
            if several:
                part_show += np.bincount(sc.fpart[d.s_face[at_surface]], minlength=len(parts)) * px2d
        # For a colour that is not in view: does any of it bound the solid at all? The walls of a
        # hollow do. A colour that bounds nothing is wholly inside other parts.
        air = np.zeros(nf)
        if (show < COLOR_SEEN_MIN).any():
            for d in every:
                air = np.maximum(air, (np.bincount(fidx[d.fin], minlength=nf) + np.bincount(fidx[d.fout], minlength=nf)) * d.px * d.px)
        face_mid = sc.V[sc.F].mean(1)
        part_area = np.bincount(sc.fpart, weights=sc.fa, minlength=len(parts))

        def whereabouts(faces: np.ndarray, kind: str, f: int, names: list[str]) -> dict:
            c = np.average(face_mid[faces], axis=0, weights=np.maximum(sc.fa[faces], 1e-12))
            depth, near, inside = _nearest_outside(every, faces, fil_of_face)
            markers.append({"kind": "hidden", "p": c.tolist()})
            return {"kind": kind, "filament": int(f), "parts": names[:4], "at": _xyz(c), "place": describe_place(sc, c), "nearest_outside_mm": _r(depth), "nearest_side": near, "under_filament": inside}

        seen_v, bits, vw = PASS, [], []
        told = set()
        for k, f in enumerate(fils):
            if outline[k] < COLOR_SEEN_MIN:
                continue
            names = [p.name for p in parts if p.filament == f]
            label = f"filament {f} ({names[0]}" + (f" and {len(names) - 1} more" if len(names) > 1 else "") + ")"
            if show[k] < COLOR_SEEN_MIN:
                told.add(f)
                if air[k] < COLOR_SEEN_MIN:
                    w = whereabouts(fil_of_face == f, "buried colour", f, names)
                    seen_v = FAIL
                    bits.append(f"{label} cannot be seen from any side: it is wholly inside filament {w['under_filament']}, at the {w['place']}, and comes no nearer the outside than {w['nearest_outside_mm']} mm in from the {w['nearest_side']}")
                else:
                    w = whereabouts(fil_of_face == f, "colour hidden in a hollow", f, names)
                    seen_v = max(seen_v, WARN, key=lambda x: RANK[x])
                    bits.append(f"{label} cannot be seen from any side: {_r(air[k], 0):.0f} mm2 of it faces a hollow inside the model, {w['nearest_outside_mm']} mm in from the {w['nearest_side']} at its nearest")
                vw.append(w)
            elif show[k] < COLOR_SEEN_WARN * outline[k]:
                told.add(f)
                w = whereabouts(fil_of_face == f, "colour that barely shows", f, names)
                seen_v = max(seen_v, WARN, key=lambda x: RANK[x])
                bits.append(f"{label} barely shows: {_r(show[k], 1)} mm2 in view from the {side[k]}, of an outline of {_r(outline[k], 1)} mm2 ({100 * show[k] / outline[k]:.0f}%)")
                vw.append(w)
        # One part of a colour buried under another colour, while the rest of that colour shows.
        for f in fils:
            if f in told:
                continue
            lost = []
            for i, p in enumerate(parts):
                if several and p.filament == f and part_area[i] >= 2 * COLOR_SEEN_MIN and part_show[i] < COLOR_SEEN_MIN:
                    w = whereabouts(sc.fpart == i, "part that cannot be seen", f, [p.name])
                    if w["under_filament"] != f:
                        lost.append(w)
                    else:
                        markers.pop()
            if lost:
                seen_v = max(seen_v, WARN, key=lambda x: RANK[x])
                bits.append(f"{len(lost)} part(s) of filament {f} cannot be seen though the colour shows elsewhere ({', '.join(w['parts'][0] for w in lost[:3])}): under filament {lost[0]['under_filament']}, {lost[0]['nearest_outside_mm']} mm in from the {lost[0]['nearest_side']}")
                vw += lost[:6]
        numbers = {"per_filament": [{"filament": int(f), "in_view_mm2": _r(show[k], 1), "outline_mm2": _r(outline[k], 1), "share": _r(show[k] / outline[k], 3) if outline[k] > 0 else None, "best_side": side[k] or None, **({"bounds_air_mm2": _r(air[k], 1)} if show[k] < COLOR_SEEN_MIN else {})} for k, f in enumerate(fils)]}
        if seen_v == PASS:
            head = "every colour is in view: " + ", ".join(f"filament {f} {100 * show[k] / max(outline[k], 1e-9):.0f}% of its outline from the {side[k]}" for k, f in enumerate(fils) if outline[k] >= COLOR_SEEN_MIN)
            checks.append(_check("color_visible", "Colours in view", PASS, head, numbers))
        else:
            checks.append(_check("color_visible", "Colours in view", seen_v, "; ".join(bits), numbers, vw, "If it is meant to show, bring it to a face: flush in the top (base minus inlay), in the first layers of a face-down print, or standing on the surface. If it is a core, a backing or a diffuser on purpose, say so: it costs filament and colour changes and will not be seen."))
        timing["colours_in_view"] = time.perf_counter() - t2

        numbers = {"layers_total": nlayers, "layers_with_two_or_more_colours": shared, "estimated_changes": est_changes, "per_filament": list(per.values())}
        desc = ", ".join(f"filament {f}: {d['layers']} layers" for f, d in per.items())
        head = f"about {est_changes} filament changes: {shared} of {nlayers} layers hold two or more colours ({desc})"
        if est_changes >= COLOR_CHANGES_FAIL:
            checks.append(_check("color_layers", "Colour changes", FAIL, head, numbers, [], "Put the colour on a flat face so it lives in a few layers: an inlay 0.4 to 0.8 mm deep in the top or the first layers, not colour running up a wall."))
        elif est_changes >= COLOR_CHANGES_WARN:
            checks.append(_check("color_layers", "Colour changes", WARN, head, numbers, [], "Every change purges and takes a minute or so. Make the coloured region shallower if the time matters."))
        else:
            checks.append(_check("color_layers", "Colour changes", PASS, head, numbers))
    else:
        checks.append(_check("color_fit", "Colours fit together", SKIP, "one filament", {}))
        checks.append(_check("color_visible", "Colours in view", SKIP, "one filament", {}))
        checks.append(_check("color_layers", "Colour changes", SKIP, "one filament", {}))
    timing["colours"] = time.perf_counter() - t1

    # Faces lying on the plate, for the underside picture.
    onplate = (sc.fn[:, 2] < -0.95) & (sc.V[sc.F][:, :, 2].max(1) <= sc.z0 + h * 0.5)
    flag[onplate & (flag == 0)] = FLAG_PLATE

    checks.sort(key=lambda c: CHECK_ORDER.index(c["id"]))
    verdict = max((c["verdict"] for c in checks), key=lambda v: RANK[v])
    counts = {v: sum(1 for c in checks if c["verdict"] == v) for v in (FAIL, WARN, PASS, SKIP)}
    timing["analysis_total"] = time.perf_counter() - t0
    report = {
        "tool": "cad_check",
        "verdict": verdict,
        "counts": counts,
        "model": {
            "parts": [{"name": p.name, "path": p.path, "filament": p.filament, "color": p.color, "triangles": t["faces"], "bodies": t["bodies"], "volume_mm3": _r(t["volume_mm3"], 1)} for p, t in zip(parts, sc.topo)],
            "size_mm": [_r(s) for s in size],
            "lowest_z_in_file": _r(sc.z0, 3),
            "volume_mm3": _r(volume, 1),
            "layers": nlayers,
            "layer_height_mm": h,
            "measured_every_mm": _r(dz.px, 3),
            "notes": list((info or {}).get("notes", [])),
        },
        "checks": checks,
        "timing_s": {k: _r(v, 3) for k, v in timing.items()},
    }
    if abs(sc.z0) > 0.01:
        report["model"]["notes"].append(f"the lowest point in the file is z = {_r(sc.z0, 2)}; the slicer sets it on the plate, and heights here are measured from it")
    art = {"scene": sc, "flag": flag, "markers": markers, "contact": contact, "dz": dz}
    return report, art


CHECK_ORDER = ["watertight", "bodies", "bed_fit", "first_layer", "overhangs", "bridges", "thin_walls", "fine_detail", "holes", "color_fit", "color_visible", "color_layers"]
FLAG_PLATE, FLAG_OVER45, FLAG_BRIDGE, FLAG_GAP, FLAG_OVER60, FLAG_THIN2, FLAG_THIN1, FLAG_AIR = 1, 2, 3, 4, 5, 6, 7, 8
FLAG_STYLE = {
    FLAG_PLATE: ((0.45, 0.72, 0.62), "on the plate"),
    FLAG_OVER45: ((0.96, 0.84, 0.20), "overhang past 45"),
    FLAG_BRIDGE: ((0.25, 0.50, 0.98), "bridge"),
    FLAG_GAP: ((0.30, 0.85, 0.35), "slot under 0.4 mm"),
    FLAG_OVER60: ((0.90, 0.25, 0.80), "overhang past 60"),
    FLAG_THIN2: ((1.00, 0.55, 0.10), "under two lines"),
    FLAG_THIN1: ((0.92, 0.12, 0.12), "under one line"),
    FLAG_AIR: ((0.10, 0.85, 0.90), "starts in mid-air"),
}


def _count_changes(layers: list[set]) -> int:
    """Filament changes when each layer prints its colours one after another, carrying on with
    the colour already loaded and finishing on one the next layer needs, as the slicer does."""
    layers = [s for s in layers if s]
    changes = 0
    cur = None
    for i, need in enumerate(layers):
        if cur is None:
            cur = min(need)
        elif cur not in need:
            changes += 1
            cur = min(need)
        rest = need - {cur}
        if rest:
            changes += len(rest)
            nxt = layers[i + 1] if i + 1 < len(layers) else set()
            cur = min([f for f in rest if f in nxt] or rest)
    return changes


def _lines_per_group(col: np.ndarray, group: np.ndarray, n: int) -> np.ndarray:
    """On how many different lines each group appears. `col` is in order; a group can be on a line many times."""
    if len(col) == 0:
        return np.zeros(n)
    order = np.argsort(group, kind="stable")
    c, g = col[order], group[order]
    new = np.r_[True, (c[1:] != c[:-1]) | (g[1:] != g[:-1])]
    return np.bincount(g[new], minlength=n).astype(float)


def _in_view(d: Dexels, group: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Along one direction: on how many lines each group appears at all, on how many it is at the
    first surface the line meets, on how many at the last; and which crossings are at either."""
    col, t = d.s_col, d.s_t
    first = np.r_[True, col[1:] != col[:-1]]
    starts = np.flatnonzero(first)
    ends = np.r_[starts[1:], len(col)] - 1
    line = np.cumsum(first) - 1  # which line each crossing is on, counting from 0
    near = t <= t[starts][line] + COLOR_SKIN
    far = t >= t[ends][line] - COLOR_SKIN
    g = group[d.s_face]
    if n <= 16:
        # One bit per group, OR-ed along each line: no sorting, three passes.
        one, none = np.uint64(1), np.uint64(0)
        bit = np.left_shift(one, g.astype(np.uint64))
        sets = [np.bitwise_or.reduceat(b, starts) for b in (bit, np.where(near, bit, none), np.where(far, bit, none))]
        counts = [np.array([np.count_nonzero(x & (one << np.uint64(k))) for k in range(n)], float) for x in sets]
    else:
        counts = [_lines_per_group(col, g, n), _lines_per_group(col[near], g[near], n), _lines_per_group(col[far], g[far], n)]
    return counts[0], counts[1], counts[2], near | far


def _from_the_ends(d: Dexels) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """For every crossing on every line: how far in it is from the first surface the line meets and
    from the last, and which crossings those two are."""
    col, t = d.s_col, d.s_t
    idx = np.arange(len(col))
    first = np.r_[True, col[1:] != col[:-1]]
    start = np.maximum.accumulate(np.where(first, idx, 0))
    last = np.r_[first[1:], True]
    end = np.minimum.accumulate(np.where(last, idx, len(col))[::-1])[::-1]
    return t - t[start], t[end] - t, start, end


def _nearest_outside(dexs: list[Dexels], faces: np.ndarray, fil_of_face: np.ndarray) -> tuple[float, str, int | None]:
    """How near the outside these faces come, on which side, and whose surface is in the way there."""
    best: tuple[float, str, int | None] = (float("inf"), "", None)
    for d, names in zip(dexs, SIDE_NAMES):
        sel = np.flatnonzero(faces[d.s_face]) if len(d.s_col) else np.zeros(0, np.int64)
        if len(sel) == 0:
            continue
        from_lo, from_hi, start, end = _from_the_ends(d)
        for depth, name, outer in ((from_lo, names[0], start), (from_hi, names[1], end)):
            i = sel[np.argmin(depth[sel])]
            if depth[i] < best[0]:
                best = (float(depth[i]), name, int(fil_of_face[d.s_face[outer[i]]]))
    return best


def _hull_margin(pts: np.ndarray, p: np.ndarray) -> float:
    """How far inside the convex hull of pts the point p is (negative: outside)."""
    from scipy.spatial import ConvexHull, QhullError

    if len(pts) < 3:
        return -float(np.linalg.norm(pts.mean(0) - p)) if len(pts) else -1.0
    try:
        hull = ConvexHull(pts)
    except QhullError:
        d = pts - p
        return -float(np.abs(d).min())
    # Each facet: normal . x + offset <= 0 inside.
    return float(-(hull.equations[:, :2] @ p + hull.equations[:, 2]).max())


def _bounded_runs(R: np.ndarray, sup: np.ndarray) -> np.ndarray:
    """For each True cell of R, the length of its run along the row when both ends rest on sup, else inf."""
    Hh, Ww = R.shape
    out = np.full(R.shape, np.inf)
    pad = np.zeros((Hh, Ww + 2), np.int8)
    pad[:, 1:-1] = R
    d = np.diff(pad, axis=1)
    rs, cs = np.nonzero(d == 1)
    re_, ce = np.nonzero(d == -1)
    if len(rs) == 0:
        return out
    ln = ce - cs
    left = np.where(cs > 0, sup[rs, np.maximum(cs - 1, 0)], False)
    right = np.where(ce < Ww, sup[rs, np.minimum(ce, Ww - 1)], False)
    ok = left & right
    rs, cs, ln = rs[ok], cs[ok], ln[ok]
    if len(rs) == 0:
        return out
    rr = np.repeat(rs, ln)
    cc = np.arange(int(ln.sum())) - np.repeat(np.cumsum(ln) - ln, ln) + np.repeat(cs, ln)
    out[rr, cc] = np.repeat(ln, ln)
    return out


def _dir_max(area: np.ndarray, direction: np.ndarray) -> float:
    """The same wall is seen from more than one direction; count it once, by the direction that saw most."""
    if len(area) == 0:
        return 0.0
    return float(np.bincount(direction, weights=area, minlength=4).max())


def _clumps(pts: np.ndarray, weight: np.ndarray, sc: Scene, limit: int, cell: float = 4.0) -> list[dict]:
    """Group points into nearby clumps and say where each is."""
    if len(pts) == 0:
        return []
    q = np.floor((pts - sc.lo) / cell).astype(np.int64)
    dims = q.max(0) + 3
    vol = np.zeros(dims, bool)
    vol[q[:, 0] + 1, q[:, 1] + 1, q[:, 2] + 1] = True
    lab, n = ndimage.label(vol, structure=np.ones((3, 3, 3)))
    pl = lab[q[:, 0] + 1, q[:, 1] + 1, q[:, 2] + 1]
    w = np.bincount(pl, weights=weight, minlength=n + 1)
    out = []
    for cid in np.argsort(-w)[:limit]:
        if cid == 0 or w[cid] <= 0:
            continue
        m = pl == cid
        c = np.average(pts[m], axis=0, weights=np.maximum(weight[m], 1e-12))
        out.append({"at": _xyz(c), "place": describe_place(sc, c), "area_mm2": _r(w[cid], 1), "from": _xyz(pts[m].min(0)), "to": _xyz(pts[m].max(0))})
    return out


def _regions(pts: np.ndarray, width: np.ndarray, area: np.ndarray, direction: np.ndarray, sc: Scene, fail: float | None = None, warn: float | None = None) -> list[dict]:
    """Thin samples grouped into regions, each with its size, thinnest point and place."""
    fail = THIN_FAIL if fail is None else fail
    warn = STROKE_WARN if warn is None else warn
    if len(pts) == 0:
        return []
    cell = 2.0
    q = np.floor((pts - sc.lo) / cell).astype(np.int64)
    dims = q.max(0) + 3
    vol = np.zeros(dims, bool)
    vol[q[:, 0] + 1, q[:, 1] + 1, q[:, 2] + 1] = True
    lab, n = ndimage.label(vol, structure=np.ones((3, 3, 3)))
    pl = lab[q[:, 0] + 1, q[:, 1] + 1, q[:, 2] + 1]
    out = []
    order = np.argsort(pl, kind="stable")
    bounds = np.r_[0, np.flatnonzero(np.diff(pl[order])) + 1, len(order)]
    for a, b in zip(bounds[:-1], bounds[1:]):
        idx = order[a:b]
        w, ar, dr, p = width[idx], area[idx], direction[idx], pts[idx]
        per_dir = np.bincount(dr, weights=ar, minlength=4)
        best = int(per_dir.argmax())
        sel = dr == best
        c = np.average(p[sel], axis=0, weights=ar[sel])
        out.append(
            {
                "at": _xyz(c),
                "place": describe_place(sc, c),
                "area_mm2": _r(per_dir[best], 1),
                "under_one_line_mm2": _r(float(ar[sel][w[sel] < fail - MEASURE_SLACK].sum()), 1),
                "under_warn_mm2": _r(float(ar[sel][w[sel] < warn - MEASURE_SLACK].sum()), 1),
                "thinnest_mm": _r(float(np.percentile(w[sel], 2))),
                "typical_mm": _r(float(np.median(w[sel]))),
                "height_mm": _r(float(p[:, 2].max() - p[:, 2].min() + 0.1), 1),
                "from": _xyz(p.min(0)),
                "to": _xyz(p.max(0)),
            }
        )
    out.sort(key=lambda r: (-r["under_one_line_mm2"], -r["area_mm2"]))
    return out


def _hole_list(empty: np.ndarray, px: float) -> list[tuple]:
    """Enclosed empty regions of a 2D mask: (label image, [(label, area, equal-area diameter, inscribed diameter, centre)])."""
    lab, n = ndimage.label(empty)
    if n == 0:
        return []
    edge = np.unique(np.r_[lab[0], lab[-1], lab[:, 0], lab[:, -1]])
    out = []
    objs = ndimage.find_objects(lab)
    for i, sl in enumerate(objs, start=1):
        if i in edge or sl is None:
            continue
        sl2 = tuple(slice(max(s.start - 1, 0), s.stop + 1) for s in sl)
        m = lab[sl2] == i
        npx = int(m.sum())
        if npx < 4:
            continue
        inscribed = 2 * float(ndimage.distance_transform_edt(m).max()) * px
        eq = 2 * math.sqrt(npx * px * px / math.pi)
        cy, cx = ndimage.center_of_mass(m)
        out.append((npx * px * px, eq, inscribed, (cx + sl2[1].start + 0.5, cy + sl2[0].start + 0.5)))
    return out


def _holes_vertical(dz: Dexels, L: LayerIndex, sil: np.ndarray, sc: Scene, nlayers: int) -> list[dict]:
    """Openings that run up and down: enclosed gaps in the cross-section at a spread of layers."""
    if nlayers < 1:
        return []
    layers = sorted({int(round(x)) for x in np.linspace(0, nlayers - 1, 14)})
    found: list[dict] = []
    for k in layers:
        occ = np.zeros(dz.W * dz.H, bool)
        occ[dz.col[(L.ks <= k) & (L.ke > k)]] = True
        occ = occ.reshape(dz.H, dz.W)
        for area, eq, ins, (cx, cy) in _hole_list(~occ, dz.px):
            x = dz.origin[0] + cx * dz.px
            y = dz.origin[1] + cy * dz.px
            hit = None
            for f in found:
                if abs(f["_x"] - x) < max(0.6, 0.25 * f["_eq"]) and abs(f["_y"] - y) < max(0.6, 0.25 * f["_eq"]) and abs(f["_eq"] - eq) < max(0.4, 0.3 * eq):
                    hit = f
                    break
            if hit is None:
                found.append({"_x": x, "_y": y, "_eq": eq, "_ins": ins, "_k0": k, "_k1": k, "_area": area})
            else:
                hit["_k1"] = k
                if ins < hit["_ins"]:
                    hit["_ins"], hit["_eq"], hit["_area"] = ins, eq, area
    out = []
    for f in found:
        z_lo = sc.z0 + f["_k0"] * L.h
        z_hi = sc.z0 + (f["_k1"] + 1) * L.h
        p = (f["_x"], f["_y"], 0.5 * (z_lo + z_hi))
        rnd = f["_ins"] / max(f["_eq"], 1e-9) >= HOLE_ROUND
        out.append({"axis": "Z", "at": _xyz(p), "place": describe_place(sc, p), "diameter_mm": _r(f["_eq"] if rnd else f["_ins"]), "area_mm2": _r(f["_area"], 1), "round": bool(rnd), "through": bool(f["_k0"] == 0 and f["_k1"] >= nlayers - 1), "from_z": _r(z_lo - sc.z0), "to_z": _r(z_hi - sc.z0)})
    return out


def _holes_sideways(dx: Dexels, sc: Scene, axis: str) -> list[dict]:
    """Holes straight through from the side: gaps in the silhouette seen along X or Y."""
    sil = np.zeros(dx.W * dx.H, bool)
    sil[dx.col] = True
    sil = sil.reshape(dx.H, dx.W)
    out = []
    for area, eq, ins, (cu, cv) in _hole_list(~sil, dx.px):
        if ins < 0.6:
            continue
        u = dx.origin[0] + cu * dx.px
        v = dx.origin[1] + cv * dx.px
        mid_t = float(np.median(dx.tin)) if len(dx.tin) else 0.0
        p = u * dx.frame[0] + v * dx.frame[1] + mid_t * dx.frame[2]
        out.append({"axis": axis, "at": _xyz(p), "place": describe_place(sc, p), "diameter_mm": _r(eq if ins / max(eq, 1e-9) >= HOLE_ROUND else ins), "area_mm2": _r(area, 1), "round": bool(ins / max(eq, 1e-9) >= HOLE_ROUND), "height_above_plate": _r(v - sc.z0)})
    return out


# --------------------------------------------------------------------------
# Pictures
# --------------------------------------------------------------------------

VIEWS = {
    # name: (direction from the model to the camera, which way is up, show the plate)
    "front three-quarter": ((0.55, -0.72, 0.42), (0, 0, 1), True),
    "back three-quarter": ((-0.55, 0.72, 0.42), (0, 0, 1), True),
    "top": ((0, 0, 1), (0, 1, 0), True),
    "front": ((0, -1, 0), (0, 0, 1), True),
    "right side": ((1, 0, 0), (0, 0, 1), True),
    "underside": ((0, 0, -1), (0, 1, 0), False),
    "from below, front": ((0.55, -0.72, -0.42), (0, 0, 1), False),
    "from below, back": ((-0.55, 0.72, -0.42), (0, 0, 1), False),
}
SHEET_VIEWS = ["front three-quarter", "back three-quarter", "top", "front", "right side", "underside"]
FLAG_VIEWS = ["front three-quarter", "back three-quarter", "top", "from below, front", "from below, back", "underside"]
BACKGROUND = np.array([0.36, 0.39, 0.44])
PLATE_RGB = np.array([0.27, 0.29, 0.33])


def _camera(direction, up_hint) -> np.ndarray:
    c = np.array(direction, float)
    c /= np.linalg.norm(c)
    right = np.cross(np.array(up_hint, float), c)
    right /= np.linalg.norm(right)
    up = np.cross(c, right)
    return np.stack([right, up, c])


def render_view(sc: Scene, name: str, Wt: int, Ht: int, ss: int = 2) -> dict:
    """Rasterise one view: which face is at each pixel and how far away."""
    direction, up_hint, show_plate = VIEWS[name]
    R = _camera(direction, up_hint)
    W, H = Wt * ss, Ht * ss
    Q = sc.V @ R.T
    lo, hi = Q.min(0), Q.max(0)
    span = np.maximum(hi[:2] - lo[:2], 1e-6)
    margin = 0.09
    scale = min(W * (1 - 2 * margin) / span[0], H * (1 - 2 * margin) / span[1])
    mid = 0.5 * (lo[:2] + hi[:2])
    P = np.empty((len(sc.F), 3, 3))
    P[:, :, 0] = (Q[:, 0][sc.F] - mid[0]) * scale + W / 2
    P[:, :, 1] = H / 2 - (Q[:, 1][sc.F] - mid[1]) * scale
    # Where two parts share a face (an inlay flush with its base), the later part shows, as it prints.
    P[:, :, 2] = Q[:, 2][sc.F] + (sc.fpart * 2e-3)[:, None]
    nplate = 0
    if show_plate:
        pad = max(6.0, 0.12 * float(max(sc.hi[0] - sc.lo[0], sc.hi[1] - sc.lo[1])))
        x0, y0, x1, y1 = sc.lo[0] - pad, sc.lo[1] - pad, sc.hi[0] + pad, sc.hi[1] + pad
        thick = max(0.6, 0.012 * float(np.linalg.norm(sc.hi - sc.lo)))
        zt, zb = sc.z0 - 0.02, sc.z0 - thick
        c = np.array([[x0, y0, zt], [x1, y0, zt], [x1, y1, zt], [x0, y1, zt], [x0, y0, zb], [x1, y0, zb], [x1, y1, zb], [x0, y1, zb]])
        quads = [(0, 1, 2, 3), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
        tris = np.array([t for a, b, c_, d in quads for t in ((a, b, c_), (a, c_, d))])
        Qp = c @ R.T
        Pp = np.empty((len(tris), 3, 3))
        Pp[:, :, 0] = (Qp[:, 0][tris] - mid[0]) * scale + W / 2
        Pp[:, :, 1] = H / 2 - (Qp[:, 1][tris] - mid[1]) * scale
        Pp[:, :, 2] = Qp[:, 2][tris]
        P = np.concatenate([P, Pp])
        nplate = len(tris)
    pix, tri, t, _ = raster(P, W, H)
    zbuf = np.full(W * H, -np.inf, np.float32)
    t32 = t.astype(np.float32)
    np.maximum.at(zbuf, pix, t32)
    win = t32 >= zbuf[pix]
    fid = np.full(W * H, -1, np.int64)
    fid[pix[win]] = tri[win]
    return {"name": name, "R": R, "W": W, "H": H, "ss": ss, "scale": scale, "mid": mid, "fid": fid.reshape(H, W), "z": zbuf.reshape(H, W), "nfaces": len(sc.F), "nplate": nplate}


def _project(view: dict, p) -> tuple[float, float]:
    q = np.asarray(p, float) @ view["R"].T
    return (float((q[0] - view["mid"][0]) * view["scale"] + view["W"] / 2) / view["ss"], float(view["H"] / 2 - (q[1] - view["mid"][1]) * view["scale"]) / view["ss"])


def light_view(sc: Scene, view: dict) -> None:
    """Work out, once per view, everything about a picture that does not depend on the colours."""
    R, W, H, scale = view["R"], view["W"], view["H"], view["scale"]
    fid, z = view["fid"], view["z"]
    nf = view["nfaces"]
    model = (fid >= 0) & (fid < nf)
    plate = fid >= nf
    hit = fid >= 0
    ncam = (sc.fn @ R.T).astype(np.float32)
    n = np.zeros((H, W, 3), np.float32)
    n[model] = ncam[fid[model]]
    back = n[:, :, 2] < 0
    n[back] *= -1
    up = (R @ np.array([0, 0, 1.0])).astype(np.float32)
    n[plate] = up if up[2] >= 0 else -up
    # Looking up at a part, the light comes from below left instead, or every underside is dark.
    from_below = bool(R[2, 2] < -0.2)
    key = np.array([-0.50, -0.50 if from_below else 0.50, 0.62], np.float32)
    key /= np.linalg.norm(key)
    fill = np.array([0.70, 0.10, 0.70], np.float32)
    fill /= np.linalg.norm(fill)
    half = key + np.array([0, 0, 1.0], np.float32)
    half /= np.linalg.norm(half)
    lam = 0.30 + 0.62 * np.clip(n @ key, 0, 1) + 0.20 * np.clip(n @ fill, 0, 1)
    spec = 0.10 * np.clip(n @ half, 0, 1) ** 24 * model

    # Depth in mm, with the background far behind, for the cues that show relief.
    zmin = float(z[hit].min()) if hit.any() else 0.0
    far = zmin - 5.0
    D = np.where(hit, z, far).astype(np.float32)
    mm = 1.0 / scale  # mm per pixel
    diag = float(np.linalg.norm(sc.hi - sc.lo))
    # Pits and inside corners go darker: compare each pixel with the average around it,
    # once at the scale of lettering and once at the scale of the whole part.
    occl = np.ones((H, W), np.float32)
    for radius_mm, lo_px, hi_px, strength in ((0.5, 2, 10, 0.55), (0.03 * diag, 6, 40, 0.30)):
        r = int(min(max(radius_mm / mm, lo_px), hi_px))
        blur = ndimage.uniform_filter(ndimage.uniform_filter(D, 2 * r + 1), 2 * r + 1)
        occl *= 1.0 - np.clip((blur - D) / max(r * mm, 1e-6), 0, 1) * strength
    # A shadow from the key light. The light comes from the upper left at exactly 45 degrees in
    # the picture, so along each diagonal a pixel is in shadow when anything nearer the light
    # stands above the ray: one running maximum, on a sheared copy where diagonals are columns.
    k = float(key[2]) / math.hypot(float(key[0]), float(key[1])) * math.sqrt(2.0) * mm  # ray rise per diagonal step
    jj = np.arange(H)[:, None]
    ii = np.arange(W)[None, :]
    Dl = D[::-1] if from_below else D
    G = Dl + (jj * k).astype(np.float32)
    sheared = np.full((H, W + H), -np.inf, np.float32)
    sheared[jj, ii - jj + (H - 1)] = G
    window = max(int(0.22 * diag / (math.sqrt(2.0) * mm)), 3)
    above = ndimage.maximum_filter1d(sheared, size=window, axis=0, origin=(window - 1) // 2, mode="constant", cval=-np.inf)
    above = np.vstack([np.full((1, W + H), -np.inf, np.float32), above[:-1]])
    shadow = above[jj, ii - jj + (H - 1)] > G + 0.04 + 0.8 * mm
    shadow = (shadow[::-1] if from_below else shadow) & hit
    soft = ndimage.uniform_filter(shadow.astype(np.float32), 3)
    lit = lam * occl * (1.0 - 0.30 * soft)

    # Lines where depth jumps (outlines, steps), where parts change, and along creases.
    edge = np.zeros((H, W), np.float32)
    part = np.full((H, W), -1, np.int32)
    part[model] = sc.fpart[fid[model]]
    part[plate] = -2
    step = max(0.10, 1.5 * mm)
    for dy, dx in ((0, 1), (1, 0)):
        a, b = D[: H - dy, : W - dx], D[dy:, dx:]
        e = np.clip((np.abs(a - b) - step) / (2.5 * step), 0, 1)
        e = np.maximum(e, (part[: H - dy, : W - dx] != part[dy:, dx:]) * np.float32(0.8))
        dot = np.einsum("ijk,ijk->ij", n[: H - dy, : W - dx], n[dy:, dx:])
        crease = np.clip((0.86 - dot) / 0.5, 0, 1) * np.float32(0.35) * (hit[: H - dy, : W - dx] & hit[dy:, dx:])
        e = np.maximum(e, crease)
        edge[: H - dy, : W - dx] = np.maximum(edge[: H - dy, : W - dx], e)
    edge = ndimage.maximum_filter(edge, size=2)

    plate_alb = None
    if plate.any():
        # A 10 mm grid on the plate, from where each plate pixel is in the world.
        jj, ii = np.nonzero(plate)
        xr = (ii + 0.5 - W / 2) / scale + view["mid"][0]
        yu = (H / 2 - (jj + 0.5)) / scale + view["mid"][1]
        world = np.stack([xr, yu, z[jj, ii]], 1) @ R
        g = np.minimum(np.abs((world[:, 0] + 5) % 10 - 5), np.abs((world[:, 1] + 5) % 10 - 5))
        line = g < max(0.12, 0.9 * mm)
        plate_alb = (jj, ii, np.where(line[:, None], PLATE_RGB * 1.45, PLATE_RGB).astype(np.float32))
    bg = np.empty((H, W, 3), np.float32)
    bg[:] = BACKGROUND
    bg *= np.linspace(1.08, 0.90, H, dtype=np.float32)[:, None, None]
    view["light"] = {"lit": lit, "spec": spec.astype(np.float32), "edge": edge, "model": model, "hit": hit, "back": back & model, "plate_alb": plate_alb, "bg": bg}


def shade(sc: Scene, view: dict, face_rgb: np.ndarray, glow: np.ndarray | None = None):
    """A lit picture of a rasterised view. face_rgb is (faces, 3) in 0..1; glow (faces) keeps a colour bright in shade."""
    from PIL import Image

    if "light" not in view:
        light_view(sc, view)
    lt = view["light"]
    W, H, fid = view["W"], view["H"], view["fid"]
    model, hit = lt["model"], lt["hit"]
    alb = np.zeros((H, W, 3), np.float32)
    # Black filament is drawn charcoal so its shape still shows; white does not blow out.
    alb[model] = (0.20 + 0.74 * np.clip(face_rgb, 0, 1)).astype(np.float32)[fid[model]]
    if lt["plate_alb"] is not None:
        jj, ii, pc = lt["plate_alb"]
        alb[jj, ii] = pc
    rgb = lt["bg"].copy()
    lit = lt["lit"]
    if glow is not None:
        g = np.zeros((H, W), np.float32)
        g[model] = glow.astype(np.float32)[fid[model]]
        lit = g + (1.0 - g) * lit
    rgb[hit] = alb[hit] * lit[hit][:, None] + lt["spec"][hit][:, None]
    # Faces seen from behind mean a hole or an inside-out body: tint them so it shows.
    bm = lt["back"]
    if bm.any():
        rgb[bm] = rgb[bm] * 0.55 + np.array([0.45, 0.05, 0.25], np.float32) * 0.45
    rgb *= (1.0 - 0.72 * lt["edge"])[:, :, None]
    img = Image.fromarray((np.clip(rgb, 0, 1) * 255).astype(np.uint8), "RGB")
    return img.resize((W // view["ss"], H // view["ss"]), Image.BOX)


def _font(size: int):
    from PIL import ImageFont

    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _label(img, text: str, sub: str = ""):
    from PIL import ImageDraw

    d = ImageDraw.Draw(img, "RGBA")
    f = _font(20)
    w = d.textlength(text, font=f)
    d.rectangle((0, 0, w + 20, 32), fill=(18, 20, 24, 200))
    d.text((10, 5), text, font=f, fill=(245, 245, 245, 255))
    if sub:
        f2 = _font(15)
        w2 = d.textlength(sub, font=f2)
        d.rectangle((0, img.height - 26, w2 + 20, img.height), fill=(18, 20, 24, 170))
        d.text((10, img.height - 22), sub, font=f2, fill=(225, 225, 225, 255))


def render_all(report: dict, art: dict, out_dir: str, tile=(640, 520)) -> dict:
    """Write views.png, flags.png and one PNG per view. Returns their paths."""
    from PIL import Image, ImageDraw

    sc: Scene = art["scene"]
    flag = art["flag"]
    os.makedirs(out_dir, exist_ok=True)
    fil_colors = report.get("_colors", {})
    part_rgb = np.array([_hex_to_rgb(p.color or fil_colors.get(p.filament) or DEFAULT_COLORS[(p.filament - 1) % len(DEFAULT_COLORS)]) for p in sc.parts])
    face_rgb = part_rgb[sc.fpart]
    flag_rgb = np.tile(np.array([0.74, 0.75, 0.76]), (len(sc.F), 1))
    for code, (rgb, _) in FLAG_STYLE.items():
        flag_rgb[flag == code] = rgb
    size = report["model"]["size_mm"]
    views = {name: render_view(sc, name, *tile) for name in SHEET_VIEWS}
    paths: dict = {"each": {}}
    tiles = []
    for name in SHEET_VIEWS:
        img = shade(sc, views[name], face_rgb)
        _label(img, name, f"{size[0]:g} x {size[1]:g} x {size[2]:g} mm, plate grid 10 mm" if name == SHEET_VIEWS[0] else "")
        p = os.path.join(out_dir, "view_" + name.replace(" ", "_").replace("-", "_") + ".png")
        img.save(p)
        paths["each"][name] = p
        tiles.append(img)
    sheet = Image.new("RGB", (tile[0] * 3 + 8, tile[1] * 2 + 4), (18, 20, 24))
    for i, img in enumerate(tiles):
        sheet.paste(img, ((i % 3) * (tile[0] + 4), (i // 3) * (tile[1] + 4)))
    paths["views"] = os.path.join(out_dir, "views.png")
    sheet.save(paths["views"])

    legend_h = 64
    for name in FLAG_VIEWS:
        if name not in views:
            views[name] = render_view(sc, name, *tile)
    glow = np.where(np.isin(flag, [c for c in FLAG_STYLE if c != FLAG_PLATE]), 0.55, 0.0)
    fsheet = Image.new("RGB", (tile[0] * 3 + 8, tile[1] * 2 + 4 + legend_h), (18, 20, 24))
    for i, name in enumerate(FLAG_VIEWS):
        v = views[name]
        img = shade(sc, v, flag_rgb, glow)
        d = ImageDraw.Draw(img, "RGBA")
        for t in sc.topo:
            ev = t["open_edge_vertices"]
            for a, b in ev[:4000]:
                d.line([_project(v, sc.V[a]), _project(v, sc.V[b])], fill=(255, 40, 40, 255), width=3)
        for m in art["markers"]:
            x, y = _project(v, m["p"])
            if m["kind"] in ("island", "floating"):
                d.ellipse((x - 11, y - 11, x + 11, y + 11), outline=(20, 230, 240, 255), width=3)
            elif m["kind"] == "hidden":
                d.ellipse((x - 13, y - 13, x + 13, y + 13), outline=(255, 222, 40, 255), width=3)
                d.ellipse((x - 2, y - 2, x + 2, y + 2), fill=(255, 222, 40, 255))
            elif m["kind"] == "com" and name in ("top", "underside"):
                col = (255, 60, 60, 255) if m["bad"] else (255, 255, 255, 255)
                d.line((x - 9, y, x + 9, y), fill=col, width=2)
                d.line((x, y - 9, x, y + 9), fill=col, width=2)
                d.ellipse((x - 5, y - 5, x + 5, y + 5), outline=col, width=2)
        _label(img, name)
        fsheet.paste(img, ((i % 3) * (tile[0] + 4), (i // 3) * (tile[1] + 4)))
    d = ImageDraw.Draw(fsheet)
    f = _font(15)
    used = [c for c in FLAG_STYLE if (flag == c).any()]
    x, y = 10, tile[1] * 2 + 12
    items = [(tuple(int(255 * k) for k in FLAG_STYLE[c][0]), FLAG_STYLE[c][1]) for c in used]
    if any(t["open_edges"] for t in sc.topo):
        items.append(((255, 40, 40), "open edge (line)"))
    if any(m["kind"] == "hidden" for m in art["markers"]):
        items.append(((255, 222, 40), "colour hidden inside (ring)"))
    if any(m["kind"] == "com" for m in art["markers"]):
        items.append(((255, 255, 255), "+ centre of mass"))
    if not used:
        items.insert(0, ((190, 191, 194), "nothing flagged"))
    for rgb, text in items:
        w = d.textlength(text, font=f)
        if x + 26 + w > fsheet.width - 10:
            x, y = 10, y + 24
        d.rectangle((x, y + 2, x + 16, y + 18), fill=rgb)
        d.text((x + 22, y), text, font=f, fill=(235, 235, 235))
        x += 26 + w + 18
    paths["flags"] = os.path.join(out_dir, "flags.png")
    fsheet.save(paths["flags"])
    return paths


# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------


def summary_text(report: dict) -> str:
    m = report["model"]
    c = report["counts"]
    names = ", ".join(os.path.basename(p["name"]) for p in m["parts"][:4]) + (f" and {len(m['parts']) - 4} more" if len(m["parts"]) > 4 else "")
    lines = [
        f"cad_check: {report['verdict']}  ({c[FAIL]} fail, {c[WARN]} warn, {c[PASS]} pass)",
        f"  {names}: {m['size_mm'][0]:g} x {m['size_mm'][1]:g} x {m['size_mm'][2]:g} mm, {m['volume_mm3'] / 1000:.1f} cm3, {m['layers']} layers of {m['layer_height_mm']} mm",
    ]
    for ch in report["checks"]:
        if ch["verdict"] == SKIP:
            continue
        lines.append(f"  {ch['verdict']:<4}  {ch['id']:<13} {ch['headline']}")
        if ch["verdict"] != PASS:
            for w in ch["where"][:3]:
                at = w.get("at")
                bits = [w.get("kind") or w.get("part") or w.get("problem") or "", f"at x {at['x']} y {at['y']} z {at['z']}" if at else "", f"({w['place']})" if w.get("place") else ""]
                lines.append("          - " + " ".join(b for b in bits if b))
            if ch["fix"]:
                lines.append(f"          fix: {ch['fix']}")
    for n in m["notes"]:
        lines.append(f"  note: {n}")
    r = report.get("renders")
    if r:
        lines.append(f"  views: {r['views']}")
        lines.append(f"  flags: {r['flags']}")
    if report.get("report_path"):
        lines.append(f"  report: {report['report_path']}")
    lines.append(f"  took {report['timing_s'].get('total', report['timing_s']['analysis_total']):.1f} s")
    return "\n".join(lines)


def run(specs: list[tuple[str, int | None]], out_dir: str | None = None, colors: list[str] | None = None, plate: int | None = None, layer_height: float = LAYER_HEIGHT, raster_mm: float = RASTER, render: bool = True) -> dict:
    """Load, check and draw. The one call the command line makes."""
    t0 = time.perf_counter()
    parts, info = load_parts(specs, plate)
    t_load = time.perf_counter() - t0
    cols = colors or info.get("filament_colors") or []
    report, art = analyse(parts, layer_height, raster_mm, info)
    report["timing_s"]["load"] = _r(t_load, 3)
    report["_colors"] = {i + 1: c for i, c in enumerate(cols)}
    if out_dir is None:
        out_dir = os.path.join(os.path.dirname(os.path.abspath(specs[0][0])), "cad_check")
    if render:
        t1 = time.perf_counter()
        report["renders"] = render_all(report, art, out_dir)
        report["timing_s"]["render"] = _r(time.perf_counter() - t1, 3)
    report.pop("_colors")
    report["timing_s"]["total"] = _r(time.perf_counter() - t0, 3)
    os.makedirs(out_dir, exist_ok=True)
    report["report_path"] = os.path.join(out_dir, "report.json")
    with open(report["report_path"], "w") as fh:
        json.dump(report, fh, indent=1)
    return report


def _parse_spec(s: str) -> tuple[str, int | None]:
    m = re.match(r"^(.*):(\d+)$", s)
    if m and not os.path.exists(s):
        return m.group(1), int(m.group(2))
    return s, None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Check a design before slicing and draw it from six sides.")
    ap.add_argument("parts", nargs="*", help="STL, OBJ, 3MF or STEP files in print orientation; add :N for the filament number")
    ap.add_argument("--out", help="folder for report.json, views.png and flags.png")
    ap.add_argument("--colors", help="filament colours in order, e.g. '#FFFFFF,#C12E1F'")
    ap.add_argument("--parts-json", help="a file holding the print_slice parts list: [{\"path\": ..., \"filament\": ...}]")
    ap.add_argument("--plate", type=int, help="which plate of a multi-plate 3MF")
    ap.add_argument("--layer", type=float, default=LAYER_HEIGHT, help="layer height in mm (default 0.2)")
    ap.add_argument("--raster", type=float, default=RASTER, help="mm between measuring lines (default 0.1)")
    ap.add_argument("--no-render", action="store_true", help="skip the pictures")
    ap.add_argument("--json", action="store_true", help="print the whole report as JSON instead of the summary")
    ap.add_argument("--strict", action="store_true", help="exit 2 when any check FAILs")
    ap.add_argument("--self-test", action="store_true", help="prove every check can pass and can fail")
    a = ap.parse_args(argv)
    if a.self_test:
        return self_test(a.out)
    specs = [_parse_spec(s) for s in a.parts]
    if a.parts_json:
        with open(a.parts_json) as fh:
            specs += [(d["path"], int(d.get("filament", 1))) for d in json.load(fh)]
    if not specs:
        ap.error("give at least one part file")
    try:
        report = run(specs, a.out, a.colors.split(",") if a.colors else None, a.plate, a.layer, a.raster, not a.no_render)
    except (FileNotFoundError, ValueError) as e:
        print(f"cad_check: could not read the design: {e}", file=sys.stderr)
        return 1
    print(json.dumps(report, indent=1) if a.json else summary_text(report))
    return 2 if a.strict and report["verdict"] == FAIL else 0


# --------------------------------------------------------------------------
# Self-test: for every check, a model that must pass and one that must not
# --------------------------------------------------------------------------


def _solid(m, name: str = "part", filament: int = 1) -> Part:
    mesh = m.to_mesh()
    return Part(name, name, filament, None, np.asarray(mesh.vert_properties)[:, :3].astype(np.float64), np.asarray(mesh.tri_verts).astype(np.int64))


def _self_test_cases() -> list[tuple[str, str, str, list[Part]]]:
    """(check, expected verdict, what the model is, parts)."""
    from manifold3d import Manifold as M

    def box(x, y, z, at=(0, 0, 0)):
        return M.cube([x, y, z]).translate(list(at))

    def cyl(d, hgt, at=(0, 0, 0), n=64):
        return M.cylinder(hgt, d / 2, d / 2, n).translate(list(at))

    cases: list[tuple[str, str, str, list[Part]]] = []
    add = lambda check, verdict, what, *parts: cases.append((check, verdict, what, list(parts)))  # noqa: E731
    cube = _solid(box(20, 20, 20))

    # closed solid
    add("watertight", PASS, "a closed cube", cube)
    lid_off = Part("open", "open", 1, None, cube.V.copy(), cube.F[cube.V[cube.F][:, :, 2].min(1) < 19.99].copy())
    add("watertight", FAIL, "the same cube with its top face missing", lid_off)
    add("watertight", WARN, "the same cube inside out", Part("inverted", "inverted", 1, None, cube.V.copy(), cube.F[:, ::-1].copy()))

    # bodies
    add("bodies", PASS, "a cube with a second body resting on it", _solid(box(20, 20, 10)), _solid(box(10, 10, 10, (5, 5, 10)), "top"))
    add("bodies", PASS, "a peg stuck to the side of a block, touching only sideways", _solid(box(20, 20, 20)), _solid(box(6, 6, 6, (20, 7, 8)), "peg"))
    add("bodies", FAIL, "a cube with a second body hanging 5 mm above the plate beside it", _solid(box(20, 20, 10)), _solid(box(8, 8, 8, (30, 0, 5)), "floater"))
    add("bodies", FAIL, "a body held 0.15 mm off the side of a block, 5 mm up: a gap is a gap", _solid(box(20, 20, 20)), _solid(box(6, 6, 6, (20.15, 7, 5)), "near"))
    add("bodies", WARN, "a cube with a sliver 0.3 mm thick left floating beside it", _solid(box(20, 20, 10)), _solid(box(0.3, 0.5, 6, (25, 5, 4)), "sliver"))

    # size
    add("bed_fit", PASS, "a 100 mm plate", _solid(box(100, 100, 3)))
    add("bed_fit", WARN, "a 250 mm plate: fits with 3 mm to spare", _solid(box(250, 100, 3)))
    add("bed_fit", FAIL, "a 300 mm bar", _solid(box(300, 20, 5)))

    # first layer and balance
    add("first_layer", PASS, "a cube flat on the plate", cube)
    add("first_layer", WARN, "a 5 mm square tower 60 mm tall", _solid(box(5, 5, 60)))
    add("first_layer", FAIL, "a thin post with a heavy arm off to one side", _solid(box(6, 6, 30) + box(40, 6, 10, (0, 0, 30))))

    # overhangs. Wedges whose under-face leans a chosen angle from vertical.
    def lean(deg, length=14.0):
        run = length * math.tan(math.radians(deg))
        from manifold3d import CrossSection

        prof = CrossSection([[(0, 0), (10, 0), (10 + run, length), (0, length)]])
        return box(12, 20, 6, (-1, 0, 0)) + M.extrude(prof, 20).rotate([90, 0, 0]).translate([0, 20, 6])

    add("overhangs", PASS, "a wall leaning out 40 degrees from vertical", _solid(lean(40)))
    add("overhangs", PASS, "a wall leaning out at exactly 45 degrees", _solid(lean(45)))
    add("overhangs", WARN, "a wall leaning out 65 degrees from vertical", _solid(lean(65, 6.0)))
    add("overhangs", FAIL, "a T: flat arms 13 mm out over nothing", _solid(box(10, 10, 20, (15, 0, 0)) + box(36, 10, 3, (2, 0, 20))))
    add("overhangs", FAIL, "an arch with a peg hanging from the middle of it", _solid(box(4, 10, 20) + box(4, 10, 20, (20, 0, 0)) + box(24, 10, 3, (0, 0, 20)) + box(4, 4, 6, (10, 3, 14))))
    add("overhangs", PASS, "a panel of small snap hooks: lips 0.6 mm deep", _solid(M.batch_boolean([box(60, 12, 2)] + [box(2, 6, 4, (4 + 6 * i, 3, 2)) + box(2.6, 6, 1, (4 + 6 * i, 3, 6)) for i in range(9)], __import__("manifold3d").OpType.Add)))

    # bridges
    def tunnel(span):
        return box(span + 10, 20, 12) - box(span, 22, 6, (5, -1, 3))

    add("bridges", PASS, "a 10 mm tunnel", _solid(tunnel(10)))
    add("bridges", WARN, "a 35 mm tunnel", _solid(tunnel(35)))
    add("bridges", FAIL, "a 70 mm tunnel", _solid(tunnel(70)))

    # wall thickness
    def fin(t):
        return box(30, 24, 2) + box(t, 20, 15, (15, 2, 2))

    add("thin_walls", PASS, "a fin 1.2 mm thick", _solid(fin(1.2)))
    add("thin_walls", PASS, "a fin exactly 0.8 mm thick", _solid(fin(0.8)))
    add("thin_walls", PASS, "a round tube with a wall exactly 0.8 mm thick", _solid(cyl(7.2, 12, n=96) - cyl(5.6, 14, (0, 0, -1), n=96)))
    add("thin_walls", WARN, "a round tube with a 0.6 mm wall", _solid(cyl(7.2, 12, n=96) - cyl(6.0, 14, (0, 0, -1), n=96)))
    add("thin_walls", WARN, "a fin 0.6 mm thick", _solid(fin(0.6)))
    add("thin_walls", WARN, "a fin exactly 0.42 mm thick: one line, which prints", _solid(fin(0.42)))
    add("thin_walls", FAIL, "a fin 0.3 mm thick", _solid(fin(0.3)))
    add("thin_walls", FAIL, "a shelf 0.08 mm thick between two posts", _solid(box(4, 10, 6) + box(4, 10, 6, (12, 0, 0)) + box(16, 10, 0.08, (0, 0, 4.11))))

    # fine detail: raised ribs like the strokes of letters, and slots
    def ribs(w):
        return M.batch_boolean([box(40, 30, 2)] + [box(w, 22, 0.6, (5 + 5 * i, 4, 2)) for i in range(6)], __import__("manifold3d").OpType.Add)

    def slots(g):
        return box(40, 30, 4) - M.batch_boolean([box(g, 22, 1.5, (8 + 6 * i, 4, 2.5)) for i in range(5)], __import__("manifold3d").OpType.Add)

    add("fine_detail", PASS, "raised ribs 0.8 mm wide", _solid(ribs(0.8)))
    add("fine_detail", WARN, "raised ribs 0.5 mm wide", _solid(ribs(0.5)))
    add("fine_detail", FAIL, "raised ribs 0.3 mm wide", _solid(ribs(0.3)))
    add("fine_detail", PASS, "slots 0.5 mm wide", _solid(slots(0.5)))
    add("fine_detail", WARN, "slots 0.3 mm wide", _solid(slots(0.3)))
    add("fine_detail", FAIL, "slots 0.15 mm wide", _solid(slots(0.15)))

    # holes
    def holed(d):
        return box(20, 20, 4) - cyl(d, 6, (10, 10, -1))

    add("holes", PASS, "a 3 mm vertical hole", _solid(holed(3.0)))
    add("holes", WARN, "a 1.2 mm vertical hole", _solid(holed(1.2)))
    add("holes", FAIL, "a 0.4 mm vertical hole", _solid(holed(0.4)))
    add("holes", WARN, "a 14 mm round hole on its side", _solid(box(30, 10, 30) - cyl(14, 14, (0, 0, 0)).rotate([90, 0, 0]).translate([15, 12, 15])))

    # colours fitting together: a base with a square let into its top
    base, pocket = box(30, 30, 3), box(10, 10, 0.6, (10, 10, 2.4))
    add("color_fit", PASS, "an inlay that exactly fills its pocket", _solid(base - pocket, "base", 1), _solid(pocket, "inlay", 2))
    add("color_fit", WARN, "an inlay pushed into a base with no pocket cut", _solid(base, "base", 1), _solid(pocket, "inlay", 2))
    add("color_fit", WARN, "an inlay 0.2 mm smaller than its pocket all round", _solid(base - pocket, "base", 1), _solid(box(9.6, 9.6, 0.6, (10.2, 10.2, 2.4)), "inlay", 2))

    # colours in view
    add("color_visible", SKIP, "one colour: nothing to say", cube)
    add("color_visible", PASS, "an inlay flush with the top face", _solid(base - pocket, "base", 1), _solid(pocket, "inlay", 2))
    low = box(10, 10, 0.6, (10, 10, 0))
    add("color_visible", PASS, "an inlay in the first layers, for a face-down print", _solid(base - low, "base", 1), _solid(low, "inlay", 2))
    add("color_visible", PASS, "a colour standing 0.6 mm proud of a plate", _solid(base, "base", 1), _solid(box(10, 10, 0.6, (10, 10, 3)), "raised", 2))
    add("color_visible", PASS, "three colours, two inlaid side by side", _solid(base - pocket - box(6, 6, 0.6, (2, 2, 2.4)), "base", 1), _solid(pocket, "one", 2), _solid(box(6, 6, 0.6, (2, 2, 2.4)), "two", 3))
    deep = box(10, 10, 0.6, (10, 10, 1.6))  # its top is 0.8 mm under the top face
    add("color_visible", FAIL, "a colour sealed in a pocket 0.8 mm under the top face, three colours", _solid(base - deep - box(6, 6, 0.6, (2, 2, 2.4)), "navy", 1), _solid(deep, "yellow", 2), _solid(box(6, 6, 0.6, (2, 2, 2.4)), "white", 3))
    add("color_visible", FAIL, "a colour pushed 0.8 mm under the top face of a base with no pocket cut", _solid(base, "base", 1), _solid(deep, "buried", 2))
    add("color_visible", FAIL, "a colour one whole layer under the top face", _solid(base - box(10, 10, 0.6, (10, 10, 2.2)), "base", 1), _solid(box(10, 10, 0.6, (10, 10, 2.2)), "skinned", 2))
    rod = box(60, 4, 4, (10, 4, 4))
    add("color_visible", WARN, "a rod of colour inside a block, only its end showing", _solid(box(70, 12, 12) - rod, "block", 1), _solid(rod, "core", 2))
    room = box(20, 20, 8, (5, 5, 2))
    add("color_visible", WARN, "a tile of colour on the floor of a closed hollow", _solid(box(30, 30, 12) - room, "shell", 1), _solid(box(10, 10, 1, (10, 10, 2)), "tile", 2))
    add("color_visible", WARN, "two parts of one colour, one flush in the top and one sealed 0.8 mm under it", _solid(base - pocket - box(6, 6, 0.6, (2, 2, 1.6)), "base", 1), _solid(pocket, "shown", 2), _solid(box(6, 6, 0.6, (2, 2, 1.6)), "lost", 2))
    add("color_visible", PASS, "two parts of one colour, one inside the other", _solid(base - pocket, "base", 1), _solid(pocket, "outer", 2), _solid(box(4, 4, 0.3, (13, 13, 2.5)), "inner", 2))

    # colour changes
    add("color_layers", PASS, "a second colour 0.6 mm deep in the top", _solid(base - pocket, "base", 1), _solid(pocket, "inlay", 2))
    tall, deep = box(30, 30, 8), box(10, 10, 6, (10, 10, 2))
    add("color_layers", WARN, "a second colour 6 mm deep: 30 layers", _solid(tall - deep, "base", 1), _solid(deep, "inlay", 2))
    wall, stripe = box(30, 6, 30), box(10, 6, 30, (10, 0, 0))
    add("color_layers", FAIL, "a stripe of colour running 30 mm up a wall", _solid(wall - stripe, "wall", 1), _solid(stripe, "stripe", 2))
    return cases


def self_test(out_dir: str | None = None) -> int:
    """Run every case and compare the verdict of the check it is about. Non-zero on any mismatch."""
    import tempfile

    t0 = time.perf_counter()
    wrong = 0
    cases = _self_test_cases()
    print(f"cad_check self-test: {len(cases)} models, a passing and a failing one for each of {len(CHECK_ORDER)} checks")
    for check, want, what, parts in cases:
        report, _ = analyse(parts)
        got = next(c for c in report["checks"] if c["id"] == check)
        ok = got["verdict"] == want
        wrong += not ok
        print(f"  {'ok   ' if ok else 'WRONG'} {check:<13} want {want:<4} got {got['verdict']:<4} {what}" + ("" if ok else f"\n          {got['headline']}"))
    covered = {(c, v != PASS) for c, v, _, _ in cases}
    for cid in CHECK_ORDER:
        for failing in (False, True):
            if (cid, failing) not in covered:
                wrong += 1
                print(f"  WRONG {cid}: no {'failing' if failing else 'passing'} model")

    # The files and the pictures: write one case to disk, read it back, check and draw it.
    with tempfile.TemporaryDirectory() as tmp:
        import trimesh

        check, want, what, parts = next(c for c in cases if c[2].startswith("a T:"))
        stl = os.path.join(tmp, "tee.stl")
        trimesh.Trimesh(parts[0].V, parts[0].F, process=False).export(stl)
        report = run([(stl, None)], out_dir or os.path.join(tmp, "out"))
        from PIL import Image

        ok = report["verdict"] == FAIL
        for key in ("views", "flags"):
            img = np.asarray(Image.open(report["renders"][key]).convert("RGB")).astype(int)
            ok = ok and img.std() > 10
        magenta = np.array(FLAG_STYLE[FLAG_OVER60][0]) * 255
        flags = np.asarray(Image.open(report["renders"]["flags"]).convert("RGB")).astype(int)
        seen = int((np.abs(flags - magenta).sum(2) < 90).sum())
        ok = ok and seen > 500
        wrong += not ok
        print(f"  {'ok   ' if ok else 'WRONG'} files         an STL written, read back, checked and drawn; the overhang shows in flags.png ({seen} px)")
    print(f"{'PASSED' if not wrong else f'FAILED: {wrong} wrong'} in {time.perf_counter() - t0:.1f} s")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())
