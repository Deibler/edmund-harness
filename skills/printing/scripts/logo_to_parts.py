#!/usr/bin/env python3
"""Turn a logo or picture into a flat multi-colour print: one STL per colour, in one frame.

    ~/.edmund/cad/bin/python skills/printing/scripts/logo_to_parts.py LOGO.png --out DIR \\
        --colors 3 --width 80

It reduces the picture to 2 to 4 colours, removes what a 0.4 mm nozzle cannot
draw (and says what it removed), traces the colour regions so that
neighbours share one boundary with no gap, and builds a base plate with the
other colours let into its top (or raised above it, or in the first layers
for a face printed against the plate). It prints the `parts` and `filaments`
lists in the form `print_slice` takes, and writes them to parts.json.

How the boundaries stay shared. vtracer traces in its "stacked" mode, where
each shape is whole and later shapes lie on top of earlier ones. Each shape
is then cut back by everything above it, so the edge between two colours is
one curve used by both. The script measures the result and stops if the
colours overlap or leave a gap.
"""

from __future__ import annotations

import os
import sys

CAD_PYTHON = os.path.expanduser("~/.edmund/cad/bin/python")


def _use_cad_env() -> None:
    """Whatever python started this, carry on in the shared CAD environment."""
    try:
        import manifold3d  # noqa: F401
        import shapely  # noqa: F401
        import svgelements  # noqa: F401
        import vtracer  # noqa: F401
    except ImportError:
        if os.path.exists(CAD_PYTHON) and not os.environ.get("EDMUND_CAD_REEXEC"):
            os.environ["EDMUND_CAD_REEXEC"] = "1"
            os.execv(CAD_PYTHON, [CAD_PYTHON, os.path.abspath(__file__), *sys.argv[1:]])
        sys.exit(
            "logo_to_parts needs the shared CAD environment. Run skills/printing/scripts/cad-setup.sh, "
            f"then use {CAD_PYTHON}"
        )


_use_cad_env()

import argparse  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import math  # noqa: E402
import time  # noqa: E402

import numpy as np  # noqa: E402
from PIL import Image, ImageFilter  # noqa: E402
from scipy import ndimage  # noqa: E402

# One line of a 0.4 mm nozzle is 0.42 mm wide (Bambu's P2S profile), and the
# slicer draws nothing for a wall thinner than that (measured, cad-kit.md).
# A stroke or a gap narrower than this is removed here rather than left to
# vanish in the slicer; 0.5 leaves a little margin over one line.
MIN_FEATURE = 0.5
# The picture is worked on at about this many pixels on its long side: at
# 80 mm wide that is 0.05 mm a pixel, finer than anything the nozzle draws.
WORK_PIXELS = 1600
# Colour depth of an inlay: three 0.2 mm layers, enough to hide the colour
# under it (design.md: inlays 0.4 to 1.0 mm deep).
DEPTH = 0.6
BASE = 1.6
# The traced outlines are thinned to this tolerance: finer than the nozzle
# can show, and it keeps the STLs small.
SIMPLIFY = 0.02
# Colours may overlap or miss each other by no more than this much area
# before the script refuses to write parts.
FIT_TOLERANCE = 0.05  # mm2


_UNIT_PX = {"": 1.0, "px": 1.0, "mm": 96 / 25.4, "cm": 960 / 25.4, "in": 96.0, "pt": 96 / 72, "pc": 16.0}


def _svg_for_resvg(text: str) -> tuple[str, float]:
    """The SVG with its size given by a viewBox alone, and its width over height.

    resvg-py 0.5.0 refuses a root size with units ("110mm": "SVG has an invalid size"), which
    is how Inkscape and Illustrator write every file. With only a viewBox it draws them."""
    import re

    m = re.search(r"<svg\b[^>]*>", text, re.S)
    if not m:
        raise ValueError("not an SVG file")
    root = m.group(0)

    def length(name: str) -> float | None:
        a = re.search(r"\s" + name + r'\s*=\s*"\s*([0-9.eE+-]+)\s*([a-z%]*)\s*"', root)
        return float(a.group(1)) * _UNIT_PX[a.group(2)] if a and a.group(2) in _UNIT_PX else None

    box = re.search(r'\sviewBox\s*=\s*"([^"]+)"', root)
    w, h = length("width"), length("height")
    if box:
        nums = [float(v) for v in box.group(1).replace(",", " ").split()]
        aspect = nums[2] / nums[3]
        new_root = re.sub(r'\s(width|height)\s*=\s*"[^"]*"', "", root)
    elif w and h:
        aspect = w / h
        new_root = re.sub(r'\s(width|height)\s*=\s*"[^"]*"', "", root).replace("<svg", f'<svg viewBox="0 0 {w:g} {h:g}"', 1)
    else:
        raise ValueError("the SVG has neither a viewBox nor a size")
    return text.replace(root, new_root, 1), aspect


def load_picture(path: str, pixels: int = WORK_PIXELS) -> Image.Image:
    """Any picture as RGBA, enlarged so its long side is about `pixels`."""
    if path.lower().endswith(".svg"):
        import resvg_py

        with open(path, encoding="utf8", errors="replace") as fh:
            text, aspect = _svg_for_resvg(fh.read())
        size = {"width": pixels} if aspect >= 1 else {"height": pixels}
        png = resvg_py.svg_to_bytes(svg_string=text, resources_dir=os.path.dirname(os.path.abspath(path)), **size)
        return Image.open(io.BytesIO(bytes(png))).convert("RGBA")
    im = Image.open(path).convert("RGBA")
    scale = pixels / max(im.size)
    if abs(scale - 1) > 0.05:
        im = im.resize((max(int(round(im.width * scale)), 1), max(int(round(im.height * scale)), 1)), Image.LANCZOS)
    return im


def _hex(rgb) -> str:
    return "#%02X%02X%02X" % tuple(int(v) for v in rgb)


def _parse_hex(s: str) -> tuple[int, int, int]:
    s = s.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)


def pick_palette(pix: np.ndarray, k: int) -> np.ndarray:
    """The k colours a picture is made of. A logo's small colour (a red dot on a white field)
    matters as much as its large one, so colours are chosen for being far apart, not for being
    common, and then settled with a few rounds of k-means."""
    pix = pix[:: max(len(pix) // 400_000, 1)].astype(np.int64)
    q = pix >> 3
    key = (q[:, 0] << 10) | (q[:, 1] << 5) | q[:, 2]
    _, inv, cnt = np.unique(key, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    cen = np.stack([np.bincount(inv, weights=pix[:, c]) / cnt for c in range(3)], 1)
    keep = cnt >= max(cnt.sum() * 0.0005, 5)  # a colour on fewer pixels than this is noise
    cen, cnt = cen[keep], cnt[keep].astype(float)
    seeds = [cen[cnt.argmax()]]
    for _ in range(min(k, len(cen)) - 1):
        far = np.min([((cen - s) ** 2).sum(1) for s in seeds], axis=0)
        seeds.append(cen[(far * np.log1p(cnt)).argmax()])
    c = np.array(seeds, float)
    for _ in range(8):
        near = ((cen[:, None, :] - c[None]) ** 2).sum(2).argmin(1)
        for j in range(len(c)):
            if (near == j).any():
                c[j] = np.average(cen[near == j], axis=0, weights=cnt[near == j])
    # Two shades of one colour are one filament.
    out: list[np.ndarray] = []
    for row in c:
        if all(np.abs(row - o).sum() > 60 for o in out):
            out.append(row)
    return np.array(out).round().astype(np.int32)


def quantise(im: Image.Image, colors: int, palette: list[str] | None, background: str) -> tuple[np.ndarray, np.ndarray]:
    """Label every pixel with a colour index (-1 outside the print). Returns (labels, palette as rgb rows)."""
    a = np.asarray(im)
    inside = a[..., 3] >= 128
    rgb = np.asarray(Image.fromarray(a[..., :3]).filter(ImageFilter.MedianFilter(3))).astype(np.int32)
    if background == "drop" and inside.all():
        # No transparency in the file: what touches the border in the border's colour is background.
        corner = np.median(np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]]), axis=0)
        like = (np.abs(rgb - corner).sum(2) < 60)
        lab, _ = ndimage.label(like)
        edge = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
        inside = ~np.isin(lab, edge[edge > 0])
    if palette:
        pal = np.array([_parse_hex(p) for p in palette], np.int32)
    else:
        # Pick the colours from flat areas only, so the blend along an edge is never one of them.
        g = np.abs(np.diff(rgb, axis=0, prepend=rgb[:1])).sum(2) + np.abs(np.diff(rgb, axis=1, prepend=rgb[:, :1])).sum(2)
        flat = inside & (ndimage.maximum_filter(g, 5) < 24)
        pal = pick_palette(rgb[flat] if flat.sum() > 2000 else rgb[inside], colors)
    d = ((rgb[:, :, None, :] - pal[None, None, :, :]) ** 2).sum(3)
    labels = d.argmin(2).astype(np.int16)
    if len(pal) > 1:
        # A pixel on a soft edge is a blend of its two neighbours and may look most like a third
        # colour (grey between black and white, near a blue). Only pixels clearly one colour keep
        # their own answer; the rest take the nearest such pixel's, which puts each edge in the
        # middle of its blend.
        two = np.partition(d, 1, axis=2)
        sure = two[..., 0] < 0.2 * two[..., 1]
        if (sure & inside).sum() > 0.5 * inside.sum():
            idx = ndimage.distance_transform_edt(~sure, return_distances=False, return_indices=True)
            labels = labels[idx[0], idx[1]]
    labels[~inside] = -1
    return labels, pal


def drop_small(labels: np.ndarray, px_mm: float, min_feature: float) -> tuple[np.ndarray, list[dict]]:
    """Remove strokes, gaps and specks too narrow to print; give their pixels to the neighbour colour.

    Returns the cleaned labels and, per colour, what was removed."""
    r = max(min_feature / 2 / px_mm, 1.0)
    out = labels.copy()
    report = []
    ids = sorted(set(np.unique(labels).tolist()))
    speck = (1.5 * min_feature / px_mm) ** 2  # pixels: a piece smaller than this is a dot of noise
    for _ in range(2):  # giving pixels away can leave a new sliver; a second pass settles it
        kept = np.zeros(out.shape, bool)
        for k in ids:
            m = out == k
            if not m.any():
                continue
            core = ndimage.distance_transform_edt(m) > r
            opened = (ndimage.distance_transform_edt(~core) <= r) & m if core.any() else np.zeros_like(m)
            if k >= 0 and opened.any():
                # A piece that is mostly too narrow goes whole: half a letter is worse than none.
                lab, n = ndimage.label(m)
                if n:
                    whole = np.bincount(lab.ravel(), minlength=n + 1)
                    left = np.bincount(lab.ravel(), weights=opened.ravel(), minlength=n + 1)
                    bad = (left < 0.5 * whole) | (left < speck)
                    bad[0] = False
                    opened &= ~bad[lab]
            kept |= opened
        if kept.all():
            break
        idx = ndimage.distance_transform_edt(~kept, return_distances=False, return_indices=True)
        out = out[idx[0], idx[1]]
    # A colour that has lost most of itself was small print; the crumbs left of it go too.
    lost = [k for k in ids if k >= 0 and 0 < (out == k).sum() < 0.35 * (labels == k).sum()]
    if lost:
        kept = ~np.isin(out, lost)
        idx = ndimage.distance_transform_edt(~kept, return_distances=False, return_indices=True)
        out = out[idx[0], idx[1]]
    for k in ids:
        if k < 0:
            continue
        before = labels == k
        gone = before & (out != k)
        lab, n = ndimage.label(before)
        whole = 0
        if n:
            alive = np.unique(lab[before & (out == k)])
            whole = n - int((alive > 0).sum())
        report.append({"index": int(k), "removed_mm2": round(float(gone.sum()) * px_mm * px_mm, 2), "pieces_removed": whole, "pieces_before": int(n), "all_removed": bool(before.any() and not (out == k).any())})
    return out, report


def trace(labels: np.ndarray, pal: np.ndarray, mode: str = "spline") -> list[tuple[int, object]]:
    """vtracer over the flat-colour picture. Returns shapes bottom to top as (colour index, shapely geometry) in pixels."""
    import svgelements as se
    import vtracer
    from shapely.geometry import Polygon

    H, W = labels.shape
    flat = np.zeros((H, W, 4), np.uint8)
    for i, c in enumerate(pal):
        flat[labels == i] = [*c, 255]
    cfg = vtracer.Config(
        clustering="color-cluster",
        hierarchical="stacked",  # whole shapes laid on top of each other: see the top of this file
        mode=mode,
        filter_speckle=2,
        color_precision=8,
        layer_difference=0,
        palette=[_hex(c) for c in pal],
        path_precision=3,
    )
    svg = vtracer.convert_pixels(flat.tobytes(), W, H, cfg)
    shapes = []
    for e in se.SVG.parse(io.StringIO(svg)).elements():
        if not isinstance(e, se.Path) or e.fill is None or e.fill.value is None:
            continue
        e.reify()
        geom = None
        for sub in e.as_subpaths():
            sp = se.Path(sub)
            n = max(int(sp.length(error=1e-2) / 1.5), 8)
            pts = np.asarray(sp.npoint(np.linspace(0, 1, n, endpoint=False)))
            if len(pts) < 3:
                continue
            ring = Polygon(pts)
            if not ring.is_valid:
                ring = ring.buffer(0)
            if ring.is_empty:
                continue
            geom = ring if geom is None else geom.symmetric_difference(ring)
        if geom is None or geom.is_empty:
            continue
        col = np.array([e.fill.red, e.fill.green, e.fill.blue])
        shapes.append((int(((pal - col) ** 2).sum(1).argmin()), geom))
    return shapes


def regions_from_shapes(shapes: list[tuple[int, object]], n: int, to_mm) -> list[object]:
    """One region per colour, cut so that no two overlap and none leaves a gap under another."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    empty = Polygon()
    regions = [empty] * n
    covered = empty
    for k, g in reversed(shapes):  # from the top down: each shape keeps only what nothing above it took
        g = to_mm(g).simplify(SIMPLIFY)
        if not g.is_valid:
            g = g.buffer(0)
        seen = g.difference(covered)
        regions[k] = regions[k].union(seen)
        covered = covered.union(g)
    return [unary_union([r]) if not r.is_empty else r for r in regions]


def _rings(geom) -> list[list[tuple[float, float]]]:
    polys = getattr(geom, "geoms", [geom])
    rings = []
    for p in polys:
        if p.is_empty or p.geom_type != "Polygon":
            continue
        rings.append(list(p.exterior.coords)[:-1])
        rings += [list(i.coords)[:-1] for i in p.interiors]
    return rings


def solid(geom, z0: float, z1: float):
    """A prism of a 2D region between two heights, as a manifold3d solid."""
    from manifold3d import CrossSection, FillRule, Manifold

    rings = _rings(geom)
    if not rings or z1 - z0 <= 0:
        return Manifold()
    return Manifold.extrude(CrossSection(rings, FillRule.EvenOdd), z1 - z0).translate([0, 0, z0])


def save_stl(m, path: str) -> dict:
    import trimesh

    mesh = m.to_mesh()
    t = trimesh.Trimesh(np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts), process=False)
    t.export(path)
    return {"triangles": int(len(t.faces)), "volume_mm3": round(float(m.volume()), 1)}


def build(image: str, out: str, colors: int = 3, palette: list[str] | None = None, width: float | None = 80.0, height: float | None = None, base: float = BASE, depth: float = DEPTH, style: str = "inlay", shape: str = "outline", border: float = 0.0, margin: float = 3.0, background: str = "keep", min_feature: float = MIN_FEATURE, loop: bool = False, loop_hole: float = 3.5, name: str | None = None, mode: str = "spline", base_color: int | None = None, plate_color: str | None = None) -> dict:
    """Do the whole conversion. Returns what parts.json holds."""
    from manifold3d import Manifold
    from shapely import affinity
    from shapely.geometry import Point, Polygon, box
    from shapely.ops import unary_union

    if not 2 <= colors <= 4 and not palette:
        raise ValueError("colors must be 2, 3 or 4: one AMS holds four spools")
    if style not in ("inlay", "raised", "face-down"):
        raise ValueError("style is inlay, raised or face-down")
    if depth >= base and style != "raised":
        raise ValueError(f"the colour is {depth} mm deep but the plate is only {base} mm thick")
    t0 = time.perf_counter()
    timing = {}
    os.makedirs(out, exist_ok=True)
    name = name or os.path.splitext(os.path.basename(image))[0]
    im = load_picture(image)
    labels, pal = quantise(im, colors, palette, background)
    ys, xs = np.nonzero(labels >= 0)
    if len(xs) == 0:
        raise ValueError("nothing in the picture is opaque")
    labels = labels[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    H, W = labels.shape
    px_mm = (width / W) if width and not height else (height / H)
    size = (W * px_mm, H * px_mm)
    # Room around the picture, so the space outside it is never a thin strip at the edge.
    pad = int(math.ceil(2 * min_feature / px_mm)) + 4
    labels = np.pad(labels, pad, constant_values=-1)
    H, W = labels.shape
    timing["quantise"] = time.perf_counter() - t0

    t1 = time.perf_counter()
    labels, dropped = drop_small(labels, px_mm, min_feature)
    timing["drop_small"] = time.perf_counter() - t1

    t1 = time.perf_counter()
    shapes = trace(labels, pal, mode)

    def to_mm(g):
        # Pixels to millimetres, Y up, centred; mirrored when the face prints against the plate.
        sx = -px_mm if style == "face-down" else px_mm
        return affinity.affine_transform(g, [sx, 0, 0, -px_mm, -sx * W / 2, px_mm * H / 2])

    regions = regions_from_shapes(shapes, len(pal), to_mm)
    timing["trace"] = time.perf_counter() - t1

    # How well the colours fit, measured, before anything is built on it. Every point the tracer
    # covered must belong to exactly one colour: no two overlapping, none left out.
    outline = unary_union([r for r in regions if not r.is_empty])
    overlap = sum(regions[i].intersection(regions[j]).area for i in range(len(regions)) for j in range(i + 1, len(regions)))
    traced = unary_union([to_mm(g).simplify(SIMPLIFY).buffer(0) for _, g in shapes])
    gap = traced.symmetric_difference(outline).area
    target = float((labels >= 0).sum()) * px_mm * px_mm
    fit = {"overlap_mm2": round(overlap, 3), "gap_mm2": round(gap, 3), "area_mm2": round(outline.area, 1), "picture_area_mm2": round(target, 1)}
    if overlap > FIT_TOLERANCE or gap > FIT_TOLERANCE:
        raise RuntimeError(f"the traced colours do not fit together: overlap {overlap:.3f} mm2, gap {gap:.3f} mm2")
    # Smoothing moves every edge a little, so fine lettering traces a few percent off the pixels.
    if abs(outline.area - target) > 0.10 * target:
        raise RuntimeError(f"the tracing covers {outline.area:.0f} mm2 where the picture has {target:.0f} mm2")

    # The plate the colours sit in. Following the picture's outline, it is the picture's largest
    # colour. A rectangle or a disc around a picture with no background of its own is a colour of
    # its own, or the picture would sit on a plate it cannot be told from.
    plate = outline
    own_plate = plate_color is not None or (shape != "outline" and base_color is None and (labels < 0).any())
    if own_plate:
        if plate_color is None:
            lum = (pal * np.array([0.299, 0.587, 0.114])).sum(1)
            plate_color = "#1E1E22" if lum.mean() > 128 else "#FAFAFA"
        if len(pal) >= 4:
            raise ValueError("the plate needs a colour of its own and the picture already uses four: ask for fewer with --colors")
        pal = np.vstack([pal, np.array(_parse_hex(plate_color), np.int32)])
        regions = regions + [Polygon()]
    areas = [r.area for r in regions]
    order = sorted(range(len(pal)), key=lambda i: -areas[i])
    base_i = len(pal) - 1 if own_plate else (order[0] if base_color is None else base_color)
    if border > 0:
        plate = outline.buffer(border, join_style=1)
    if shape == "rect":
        x0, y0, x1, y1 = plate.bounds
        plate = box(x0 - margin, y0 - margin, x1 + margin, y1 + margin)
    elif shape == "round":
        x0, y0, x1, y1 = plate.bounds
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        rad = max(math.hypot(x - cx, y - cy) for p in getattr(plate, "geoms", [plate]) for x, y in p.exterior.coords) + margin
        plate = Point(cx, cy).buffer(rad, 96)
    hole = None
    if loop:
        x0, y0, x1, y1 = plate.bounds
        ring_r = loop_hole / 2 + 2.2
        c = Point((x0 + x1) / 2, y1 + ring_r - 1.5)
        plate = plate.union(c.buffer(ring_r, 48))
        hole = c.buffer(loop_hole / 2, 48)
    if hole is not None:
        plate = plate.difference(hole)
        regions = [r.difference(hole) for r in regions]
    regions[base_i] = regions[base_i].union(plate.difference(unary_union([r for i, r in enumerate(regions) if i != base_i and not r.is_empty])))
    regions = [r.intersection(plate) for r in regions]

    # The solids, all in one frame with the plate on z = 0.
    t1 = time.perf_counter()
    solids: dict[int, Manifold] = {}
    if style == "inlay":
        solids[base_i] = solid(plate, 0, base - depth) + solid(regions[base_i], base - depth, base)
        for i in order:
            if i != base_i and areas[i] > 0:
                solids[i] = solid(regions[i], base - depth, base)
    elif style == "face-down":
        solids[base_i] = solid(plate, depth, base) + solid(regions[base_i], 0, depth)
        for i in order:
            if i != base_i and areas[i] > 0:
                solids[i] = solid(regions[i], 0, depth)
    else:  # raised
        solids[base_i] = solid(plate, 0, base)
        for i in order:
            if i != base_i and areas[i] > 0:
                solids[i] = solid(regions[i], base, base + depth)
    timing["solids"] = time.perf_counter() - t1

    parts, filaments, colours = [], [], []
    numbered = [base_i] + [i for i in order if i != base_i and i in solids]
    for fil, i in enumerate(numbered, start=1):
        m = solids[i]
        if m.is_empty() or m.volume() <= 0:
            continue
        path = os.path.abspath(os.path.join(out, f"{name}_{fil}_{_hex(pal[i])[1:]}.stl"))
        info = save_stl(m, path)
        parts.append({"path": path, "filament": fil})
        filaments.append({"type": "PLA", "color": _hex(pal[i])})
        d = next((x for x in dropped if x["index"] == i), {})
        colours.append({"filament": fil, "color": _hex(pal[i]), "role": "base" if i == base_i else "colour", "area_mm2": round(regions[i].area, 1), "removed_mm2": d.get("removed_mm2", 0), "pieces_removed": d.get("pieces_removed", 0), **info})

    # A picture of exactly what will print: the cleaned colours, with what was removed marked.
    preview = os.path.abspath(os.path.join(out, f"{name}_preview.png"))
    show = np.full((H, W, 3), 40, np.uint8)
    for i, c in enumerate(pal):
        show[labels == i] = c
    Image.fromarray(show).resize((min(W, 900), int(H * min(W, 900) / W)), Image.LANCZOS).save(preview)

    x0, y0, x1, y1 = plate.bounds
    result = {
        "name": name,
        "style": style,
        "size_mm": [round(x1 - x0, 2), round(y1 - y0, 2), round(base + (depth if style == "raised" else 0), 2)],
        "picture_mm": [round(size[0], 2), round(size[1], 2)],
        "parts": parts,
        "filaments": filaments,
        "colours": colours,
        "fit": fit,
        "removed": {
            "narrower_than_mm": min_feature,
            "total_mm2": round(sum(d["removed_mm2"] for d in dropped), 2),
            "pieces": sum(d["pieces_removed"] for d in dropped),
            "whole_colours": [{"color": _hex(pal[d["index"]]), "area_mm2": d["removed_mm2"]} for d in dropped if d["all_removed"]],
        },
        "preview": preview,
        "timing_s": {**{k: round(v, 3) for k, v in timing.items()}, "total": round(time.perf_counter() - t0, 3)},
    }
    with open(os.path.join(out, "parts.json"), "w") as fh:
        json.dump(result, fh, indent=1)
    return result


def summary(r: dict) -> str:
    lines = [f"logo_to_parts: {r['name']}  {r['size_mm'][0]} x {r['size_mm'][1]} x {r['size_mm'][2]} mm, {len(r['parts'])} colours, {r['style']}"]
    for c in r["colours"]:
        note = f"; removed {c['removed_mm2']} mm2 too narrow to print ({c['pieces_removed']} whole pieces)" if c["removed_mm2"] else ""
        lines.append(f"  filament {c['filament']}  {c['color']}  {c['role']:<6} {c['area_mm2']:>8} mm2, {c['triangles']} triangles{note}")
    lines.append(f"  colours fit: overlap {r['fit']['overlap_mm2']} mm2, gap {r['fit']['gap_mm2']} mm2")
    for w in r["removed"]["whole_colours"]:
        lines.append(f"  colour {w['color']} is not printed at all: all {w['area_mm2']} mm2 of it was too narrow at this size (small print). Make the print bigger to keep it.")
    if r["removed"]["total_mm2"]:
        lines.append(f"  removed in all: {r['removed']['total_mm2']} mm2 of detail narrower than {r['removed']['narrower_than_mm']} mm, {r['removed']['pieces']} whole pieces. Look at {r['preview']} before printing.")
    lines.append("  for print_slice:")
    lines.append("    parts: " + json.dumps(r["parts"]))
    lines.append("    filaments: " + json.dumps(r["filaments"]) + "   (or a tray number for each)")
    lines.append(f"  took {r['timing_s']['total']} s")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="A logo or picture to one STL per colour, for a flat multi-colour print.")
    ap.add_argument("image", help="PNG, JPG or SVG")
    ap.add_argument("--out", help="folder for the STLs and parts.json (default: beside the picture)")
    ap.add_argument("--colors", type=int, default=3, help="how many colours to reduce it to, 2 to 4 (default 3)")
    ap.add_argument("--palette", help="use exactly these colours instead, e.g. '#FFFFFF,#C8102E,#1B365D'")
    ap.add_argument("--width", type=float, help="width of the picture in mm (default 80)")
    ap.add_argument("--height", type=float, help="height in mm, instead of --width")
    ap.add_argument("--base", type=float, default=BASE, help=f"plate thickness in mm (default {BASE})")
    ap.add_argument("--depth", type=float, default=DEPTH, help=f"how deep the colours go, or how far they stand up (default {DEPTH})")
    ap.add_argument("--style", choices=["inlay", "raised", "face-down"], default="inlay", help="inlay: colours flush in the top. raised: colours stand up from the plate. face-down: colours in the first layers, mirrored, to print the face against the plate")
    ap.add_argument("--shape", choices=["outline", "rect", "round"], default="outline", help="the plate: the picture's own outline, a rectangle or a disc")
    ap.add_argument("--border", type=float, default=0.0, help="widen the outline by this many mm in the base colour")
    ap.add_argument("--margin", type=float, default=3.0, help="space around the picture on a rect or round plate")
    ap.add_argument("--background", choices=["keep", "drop"], default="keep", help="drop: a plain background touching the picture's edge is not printed")
    ap.add_argument("--base-color", type=int, help="which colour (0-based, by order found) is the plate; default the largest")
    ap.add_argument("--plate-color", help="make the plate its own colour, e.g. '#1E1E22'. A rect or round plate around a picture with a clear background gets one anyway: dark under a light picture, light under a dark one")
    ap.add_argument("--min-feature", type=float, default=MIN_FEATURE, help=f"remove strokes and gaps narrower than this (default {MIN_FEATURE} mm)")
    ap.add_argument("--loop", action="store_true", help="add a hanging loop at the top")
    ap.add_argument("--loop-hole", type=float, default=3.5, help="hole in the loop, mm")
    ap.add_argument("--polygon", action="store_true", help="trace straight segments instead of smooth curves")
    ap.add_argument("--name", help="name for the files (default: the picture's)")
    ap.add_argument("--json", action="store_true", help="print parts.json instead of the summary")
    a = ap.parse_args(argv)
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(a.image)), os.path.splitext(os.path.basename(a.image))[0] + "_parts")
    try:
        r = build(
            a.image, out, a.colors, a.palette.split(",") if a.palette else None, None if a.height else (a.width or 80.0), a.height, a.base, a.depth, a.style, a.shape, a.border, a.margin, a.background, a.min_feature, a.loop, a.loop_hole, a.name, "polygon" if a.polygon else "spline", a.base_color, a.plate_color
        )
    except (ValueError, RuntimeError, FileNotFoundError) as e:
        print(f"logo_to_parts: {e}", file=sys.stderr)
        return 1
    print(json.dumps(r, indent=1) if a.json else summary(r))
    return 0


if __name__ == "__main__":
    sys.exit(main())
