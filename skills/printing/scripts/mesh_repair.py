#!/usr/bin/env python3
"""Make a downloaded or generated mesh into a closed solid that sits flat on the plate.

    ~/.edmund/cad/bin/python skills/printing/scripts/mesh_repair.py IN.stl OUT.stl \\
        [--height 80] [--flat-base 1.0] [--rebuild] [--detail 0.2]

It tries the gentle fix first and measures whether it worked, with the same
measure cad_check uses (can a straight line go into the model and not come
out). Only if that fails does it rebuild the surface:

1. Tidy: weld vertices, drop faces with no area and duplicates, fill small
   holes, turn faces the same way out. Keeps every vertex where it was.
2. Rebuild: wrap the model. The surface is marked in a grid of small cells,
   holes up to a few cells wide are bridged, everything the outside cannot
   reach is called solid, and a new closed surface is drawn round it. Faces
   inside the model, edges shared by four faces and inside-out patches stop
   mattering, because only what is reachable from outside is kept. Detail
   finer than the grid (--detail, 0.2 mm by default) is lost.

--height scales it to that many mm tall. --flat-base cuts that many mm off
the bottom so it stands on a flat face, then sets it on z = 0. --y-up is
for files whose up is Y (GLB, most generated meshes).
"""

from __future__ import annotations

import os
import sys

CAD_PYTHON = os.path.expanduser("~/.edmund/cad/bin/python")
try:
    import numpy as np
    import trimesh
    from scipy import ndimage
    from skimage import measure
except ImportError:
    if os.path.exists(CAD_PYTHON) and not os.environ.get("EDMUND_CAD_REEXEC"):
        os.environ["EDMUND_CAD_REEXEC"] = "1"
        os.execv(CAD_PYTHON, [CAD_PYTHON, os.path.abspath(__file__), *sys.argv[1:]])
    sys.exit(f"mesh_repair needs the shared CAD environment. Run skills/printing/scripts/cad-setup.sh, then use {CAD_PYTHON}")

import argparse  # noqa: E402
import json  # noqa: E402
import time  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cad_check as cc  # noqa: E402

# Cells of the rebuild grid, in mm. A 0.4 mm nozzle shows nothing finer than
# about half its width, and a 100 mm model at 0.2 mm is a 500-cell grid.
DETAIL = 0.20
# The grid never grows past this many cells on its longest side: 500 cells
# cubed is 125 million, about as much as fits comfortably in memory here.
MAX_CELLS = 500
# Holes up to this many cells wide are bridged before the outside is flooded.
BRIDGE_CELLS = 3
# A cell the surface hides from this many of the six axis directions is inside.
HIDDEN_FROM = 5


def measure_mesh(V: np.ndarray, F: np.ndarray) -> dict:
    """How closed a mesh is, by cad_check's own measure."""
    sc = cc.build_scene([cc.Part("mesh", "mesh", 1, None, np.asarray(V, float), np.asarray(F, np.int64))])
    topo = sc.topo[0]
    lines = [cc.dexels(sc, cc.frame_for(a)) for a in (None, 0.0, 90.0)]
    leak = 100.0 * max(d.leaky / max(d.lines, 1) for d in lines)
    dz = lines[0]
    return {
        "triangles": topo["faces"],
        "bodies": topo["bodies"],
        "open_edges": topo["open_edges"],
        "nonmanifold_edges": topo["nonmanifold_edges"],
        "flipped_edges": topo["flipped_edges"],
        "leaky_lines_percent": round(leak, 3),
        "volume_mm3": round(float(((dz.tout - dz.tin).sum()) * dz.px * dz.px), 1),
        "closed": bool(leak < cc.LEAK_WARN and topo["flipped_edges"] == 0 and topo["open_edges"] <= 0.001 * topo["faces"]),
        "clean": bool(leak < cc.LEAK_WARN and topo["open_edges"] == 0 and topo["nonmanifold_edges"] == 0 and topo["flipped_edges"] == 0),
    }


def tidy(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """The gentle fix: nothing moves, small damage is mended."""
    m = mesh.copy()
    m.merge_vertices()
    m.update_faces(m.nondegenerate_faces())
    m.update_faces(m.unique_faces())
    m.remove_unreferenced_vertices()
    trimesh.repair.fill_holes(m)
    trimesh.repair.fix_normals(m)
    return m


def rebuild(mesh: trimesh.Trimesh, detail: float = DETAIL, bridge: int = BRIDGE_CELLS) -> trimesh.Trimesh:
    """A new closed surface round everything the outside cannot reach."""
    V = np.asarray(mesh.vertices, float)
    F = np.asarray(mesh.faces, np.int64)
    lo, hi = V.min(0), V.max(0)
    cell = max(detail, float((hi - lo).max()) / MAX_CELLS)
    pad = bridge + 3
    dims = np.ceil((hi - lo) / cell).astype(int) + 2 * pad + 1
    origin = lo - pad * cell
    shell = np.zeros(dims, bool)
    # Mark every cell the surface passes through: points spread over each triangle, closer than a cell.
    a, b, c = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    edge = np.maximum(np.linalg.norm(b - a, axis=1), np.maximum(np.linalg.norm(c - b, axis=1), np.linalg.norm(a - c, axis=1)))
    n = np.clip(np.ceil(edge / (0.5 * cell)).astype(int), 1, 400)
    for k in np.unique(n):
        sel = np.flatnonzero(n == k)
        i, j = np.meshgrid(np.arange(k + 1), np.arange(k + 1), indexing="ij")
        keep = i + j <= k
        u, v = (i[keep] / k)[None, :, None], (j[keep] / k)[None, :, None]
        for s in range(0, len(sel), 20000):
            t = sel[s : s + 20000]
            pts = a[t][:, None, :] * (1 - u - v) + b[t][:, None, :] * u + c[t][:, None, :] * v
            q = np.floor((pts.reshape(-1, 3) - origin) / cell).astype(int)
            shell[q[:, 0], q[:, 1], q[:, 2]] = True
    # What is solid? Flooding in from outside is exact when the surface is closed, but one hole
    # lets the flood in and leaves a hollow shell. So a cell is also solid when the surface hides
    # it from at least five of the six directions along the axes: a hole can only uncover the
    # cells straight behind it, in one direction. Deep one-sided pockets get filled the same way.
    ball = ndimage.generate_binary_structure(3, 1)
    wall = ndimage.binary_dilation(shell, ball, iterations=bridge) if bridge else shell
    lab, _ = ndimage.label(~wall)
    flooded = lab != lab[0, 0, 0]
    if bridge:
        flooded = ndimage.binary_erosion(flooded, ball, iterations=bridge)
    hidden = np.zeros(dims, np.uint8)
    for axis in range(3):
        hidden += np.logical_or.accumulate(shell, axis=axis)
        hidden += np.flip(np.logical_or.accumulate(np.flip(shell, axis), axis=axis), axis)
    solid = flooded | (hidden >= HIDDEN_FROM) | shell
    solid = ndimage.binary_fill_holes(solid)
    # Stray faces that stick out of the model (the corner of a sheet from inside it, a fin on an
    # edge) are skins a cell or two thick. Anything under four cells thick goes: at the default
    # detail that is 0.8 mm, two lines of the nozzle, which would not have printed as drawn.
    solid = ndimage.binary_opening(solid, ball, iterations=2)
    # A surface through the middle of the boundary cells, a little smoothed so it is not stair-stepped.
    field = ndimage.gaussian_filter(solid.astype(np.float32), 0.8)
    verts, faces, _, _ = measure.marching_cubes(field, 0.5, spacing=(cell, cell, cell))
    out = trimesh.Trimesh(verts + origin, faces[:, ::-1], process=True)
    parts = out.split(only_watertight=False)
    if len(parts) > 1:  # dust
        big = max(abs(p.volume) for p in parts)
        out = trimesh.util.concatenate([p for p in parts if abs(p.volume) > 0.001 * big])
    trimesh.repair.fix_normals(out)
    return thin(out, 0.25 * cell)


def thin(mesh: trimesh.Trimesh, tolerance: float) -> trimesh.Trimesh:
    """Fewer triangles, no surface moved more than `tolerance`. Left alone if it is not a clean solid."""
    from manifold3d import Manifold, Mesh

    m = Manifold(Mesh(vert_properties=np.asarray(mesh.vertices, np.float32), tri_verts=np.asarray(mesh.faces, np.uint32)))
    if m.status().name != "NoError" or m.is_empty():
        return mesh
    out = m.simplify(tolerance).to_mesh()
    return trimesh.Trimesh(np.asarray(out.vert_properties)[:, :3], np.asarray(out.tri_verts), process=True)


def flatten_base(mesh: trimesh.Trimesh, cut: float) -> trimesh.Trimesh:
    """Cut `cut` mm off the bottom so it stands on a flat face, and set that face on z = 0."""
    from manifold3d import Manifold, Mesh

    z0 = float(mesh.vertices[:, 2].min())
    if cut > 0:
        m = Manifold(Mesh(vert_properties=np.asarray(mesh.vertices, np.float32), tri_verts=np.asarray(mesh.faces, np.uint32)))
        if m.status().name == "NoError" and not m.is_empty():
            m = m.trim_by_plane([0, 0, 1], z0 + cut)
            out = m.to_mesh()
            mesh = trimesh.Trimesh(np.asarray(out.vert_properties)[:, :3], np.asarray(out.tri_verts), process=True)
        else:
            mesh = mesh.slice_plane([0, 0, z0 + cut], [0, 0, 1], cap=True)
    mesh.apply_translation([0, 0, -float(mesh.vertices[:, 2].min())])
    return mesh


def repair(src: str, dst: str, height: float | None = None, flat_base: float = 0.0, force_rebuild: bool = False, detail: float = DETAIL, y_up: bool = False) -> dict:
    t0 = time.perf_counter()
    mesh = trimesh.load(src, force="mesh", process=False)
    if y_up:
        # GLB and most generated meshes have Y up; printing has Z up.
        mesh.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0]))
    if height:
        mesh.apply_scale(height / float(mesh.extents[2]))
    before = measure_mesh(mesh.vertices, mesh.faces)
    steps = []
    result = mesh
    after = before
    if not before["clean"] or force_rebuild:
        if not force_rebuild:
            result = tidy(mesh)
            after = measure_mesh(result.vertices, result.faces)
            steps.append("tidy")
        if force_rebuild or not after["closed"]:
            result = rebuild(mesh, detail)
            after = measure_mesh(result.vertices, result.faces)
            steps.append("rebuild")
    if flat_base > 0 or height:
        result = flatten_base(result, flat_base)
        after = measure_mesh(result.vertices, result.faces)
        steps.append(f"flat base (cut {flat_base} mm)" if flat_base > 0 else "set on z = 0")
    result.export(dst)
    return {"in": src, "out": os.path.abspath(dst), "steps": steps or ["nothing: it was already a clean closed solid"], "before": before, "after": after, "size_mm": [round(float(x), 2) for x in result.extents], "seconds": round(time.perf_counter() - t0, 2)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Make a mesh a closed solid that sits flat on the plate.")
    ap.add_argument("src", help="STL, OBJ, PLY, GLB or 3MF")
    ap.add_argument("dst", help="where to write the repaired STL")
    ap.add_argument("--height", type=float, help="scale it to this many mm tall")
    ap.add_argument("--flat-base", type=float, default=0.0, help="cut this many mm off the bottom for a flat face to stand on")
    ap.add_argument("--y-up", action="store_true", help="the file has Y up (GLB, most generated meshes): stand it up on Z")
    ap.add_argument("--rebuild", action="store_true", help="skip the gentle fix and wrap it anyway")
    ap.add_argument("--detail", type=float, default=DETAIL, help=f"cell size of the rebuild in mm (default {DETAIL})")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    try:
        r = repair(a.src, a.dst, a.height, a.flat_base, a.rebuild, a.detail, a.y_up)
    except (ValueError, FileNotFoundError) as e:
        print(f"mesh_repair: {e}", file=sys.stderr)
        return 1
    if a.json:
        print(json.dumps(r, indent=1))
    else:
        b, f = r["before"], r["after"]
        print(f"mesh_repair: {' then '.join(r['steps'])}  ({r['seconds']} s)")
        print(f"  before: {b['triangles']:,} triangles, {b['open_edges']} open edges, {b['nonmanifold_edges']} edges shared by more than two faces, {b['leaky_lines_percent']}% of lines leak")
        print(f"  after:  {f['triangles']:,} triangles, {f['open_edges']} open edges, {f['nonmanifold_edges']} edges shared by more than two faces, {f['leaky_lines_percent']}% of lines leak, {f['volume_mm3'] / 1000:.1f} cm3")
        print(f"  {r['out']}  {r['size_mm'][0]} x {r['size_mm'][1]} x {r['size_mm'][2]} mm")
        print("  " + ("closed: check it with cad_check.py next" if f["closed"] else "STILL NOT CLOSED: try --rebuild, or a finer --detail"))
    return 0 if r["after"]["closed"] else 2


if __name__ == "__main__":
    sys.exit(main())
