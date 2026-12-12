#!/usr/bin/env python3
"""Renderizador headless estilo GNOME Baobab (Gráfico de anillos / Gráfico de árbol).

Lee un JSON por stdin con `{ tree, filesystem, engine, workers, duration_ms, chart, output }`
y genera un PNG nítido (1440x820) con pycairo para inspección visual de agentes y humanos.
"""
from __future__ import annotations

import colorsys
import json
import math
import sys
import time
from datetime import datetime, timezone

import cairo

WIDTH = 1440
HEIGHT = 820
HEADER_H = 60
LEFT_W = 650
PAD = 18

# Paleta inspirada en GNOME Baobab / Adwaita Dark
BG = (0.141, 0.141, 0.141)          # #242424
PANEL_BG = (0.118, 0.118, 0.118)    # #1e1e1e
ROW_ALT = (0.160, 0.160, 0.160)     # #292929
ROW_ROOT = (0.205, 0.195, 0.250)    # tint suave para raíz
BORDER = (0.240, 0.240, 0.240)
TEXT_MAIN = (0.945, 0.945, 0.945)
TEXT_MUTED = (0.620, 0.620, 0.620)
TEXT_DIM = (0.470, 0.470, 0.470)

# Rueda de colores estilo Baobab (azul, violeta, magenta, rojo, naranja, amarillo, verde, teal)
PALETTE_HEX = [
    "#3584e4",  # blue
    "#813d9c",  # purple
    "#c061cb",  # magenta
    "#e01b24",  # red
    "#ff7800",  # orange
    "#f5c211",  # yellow
    "#33d17a",  # green
    "#26a269",  # teal
    "#1c71d8",  # deep blue
    "#e66100",  # burnt orange
    "#a51d2d",  # crimson
    "#613583",  # indigo
]

RISK_COLORS = {
    "safe": (0.18, 0.76, 0.49),         # green
    "regenerable": (0.96, 0.62, 0.14),  # amber
    "keep": (0.36, 0.56, 0.86),         # steel blue
    "review": (0.55, 0.55, 0.58),       # neutral
}


def hex_to_rgb(h: str) -> tuple[float, float, float]:
    h = h.lstrip("#")
    return tuple(int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))


PALETTE = [hex_to_rgb(c) for c in PALETTE_HEX]


def shade_color(rgb: tuple[float, float, float], depth: int, sibling_idx: int) -> tuple[float, float, float]:
    h, l, s = colorsys.rgb_to_hls(*rgb)
    # Desplaza ligeramente tono y luminosidad en anillos exteriores (como Baobab)
    h_shift = ((sibling_idx % 5) - 2) * 0.012
    l_new = max(0.24, min(0.76, l + (depth - 1) * 0.045 - (sibling_idx % 3) * 0.035))
    s_new = max(0.32, min(0.92, s - (depth - 1) * 0.05))
    return colorsys.hls_to_rgb((h + h_shift) % 1.0, l_new, s_new)


def human_bytes(n: float) -> str:
    units = ["B", "KiB", "MiB", "GiB", "TiB"]
    val = max(0.0, float(n))
    idx = 0
    while val >= 1024.0 and idx < len(units) - 1:
        val /= 1024.0
        idx += 1
    return f"{val:.0f} {units[idx]}" if idx == 0 else f"{val:.1f} {units[idx]}"


def human_elems(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.2f}M"
    if n >= 10_000:
        return f"{n / 1_000:.1f}k"
    return f"{n:,}"


def rel_mtime(mtime: int, now: float) -> str:
    if not mtime or mtime <= 0:
        return "—"
    delta = max(0.0, now - float(mtime))
    days = int(delta // 86400)
    if days == 0:
        return "Hoy"
    if days == 1:
        return "1 día"
    if days < 30:
        return f"{days} d"
    months = days // 30
    if months < 12:
        return f"{months} m"
    return datetime.fromtimestamp(mtime, tz=timezone.utc).strftime("%Y-%m")


def rounded_rect(ctx: cairo.Context, x: float, y: float, w: float, h: float, r: float) -> None:
    r = min(r, w / 2.0, h / 2.0)
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    ctx.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()


def fit_text(ctx: cairo.Context, text: str, max_w: float) -> str:
    if max_w <= 10:
        return ""
    if ctx.text_extents(text).width <= max_w:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if ctx.text_extents(text[:mid] + "…").width <= max_w:
            lo = mid
        else:
            hi = mid - 1
    return (text[:lo] + "…") if lo > 0 else "…"


def draw_text(
    ctx: cairo.Context,
    text: str,
    x: float,
    y: float,
    size: float = 13.0,
    color: tuple[float, float, float] = TEXT_MAIN,
    bold: bool = False,
    align: str = "left",
    max_w: float | None = None,
) -> float:
    ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD if bold else cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(size)
    s = fit_text(ctx, text, max_w) if max_w is not None else text
    ext = ctx.text_extents(s)
    dx = x
    if align == "right":
        dx = x - ext.width - ext.x_bearing
    elif align == "center":
        dx = x - ext.width / 2.0 - ext.x_bearing
    ctx.set_source_rgb(*color)
    ctx.move_to(dx, y)
    ctx.show_text(s)
    return ext.width


def draw_header(ctx: cairo.Context, data: dict) -> None:
    tree = data["tree"]
    fs = data.get("filesystem") or {}
    engine = data.get("engine", "baobab_zig")
    workers = data.get("workers", 1)
    duration_ms = data.get("duration_ms", 0)

    # Fondo barra superior
    ctx.set_source_rgb(0.11, 0.11, 0.11)
    ctx.rectangle(0, 0, WIDTH, HEADER_H)
    ctx.fill()
    ctx.set_source_rgb(*BORDER)
    ctx.set_line_width(1.0)
    ctx.move_to(0, HEADER_H - 0.5)
    ctx.line_to(WIDTH, HEADER_H - 0.5)
    ctx.stroke()

    # Breadcrumbs del path
    root_path = tree.get("path", "/")
    parts = [p for p in root_path.split("/") if p]
    if not parts:
        parts = ["/"]
    if len(parts) > 5:
        parts = ["…"] + parts[-4:]

    bx = PAD
    by = 14
    bh = 32
    for idx, part in enumerate(parts):
        ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD if idx == len(parts) - 1 else cairo.FONT_WEIGHT_NORMAL)
        ctx.set_font_size(13)
        tw = ctx.text_extents(part).width
        pw = min(180, tw + 22)
        is_last = idx == len(parts) - 1
        rounded_rect(ctx, bx, by, pw, bh, 7)
        ctx.set_source_rgb(*(0.24, 0.24, 0.27) if is_last else (0.17, 0.17, 0.17))
        ctx.fill_preserve()
        ctx.set_source_rgb(*(0.35, 0.35, 0.40) if is_last else BORDER)
        ctx.set_line_width(1.0)
        ctx.stroke()
        draw_text(ctx, part, bx + pw / 2.0, by + 21, size=13, color=TEXT_MAIN if is_last else TEXT_MUTED, bold=is_last, align="center", max_w=pw - 12)
        bx += pw + 6

    # Derecha: telemetría del motor + uso del filesystem
    rx = WIDTH - PAD
    badge_txt = f"{engine} · {workers}w · {duration_ms:.0f} ms"
    ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(11.5)
    bw = ctx.text_extents(badge_txt).width + 20
    rounded_rect(ctx, rx - bw, 16, bw, 28, 14)
    ctx.set_source_rgb(0.16, 0.24, 0.20)
    ctx.fill_preserve()
    ctx.set_source_rgb(0.22, 0.55, 0.38)
    ctx.set_line_width(1.0)
    ctx.stroke()
    draw_text(ctx, badge_txt, rx - bw / 2.0, 34, size=11.5, color=(0.56, 0.92, 0.72), align="center")
    rx -= bw + 14

    if fs.get("total_bytes"):
        used_pct = float(fs.get("used_percent", 0))
        fs_txt = f"Disco: {human_bytes(fs['used_bytes'])} / {human_bytes(fs['total_bytes'])} ({used_pct:.1f}%) · Libre {human_bytes(fs['free_bytes'])}"
        fw = max(290.0, ctx.text_extents(fs_txt).width + 28)
        fx = rx - fw
        rounded_rect(ctx, fx, 11, fw, 38, 7)
        ctx.set_source_rgb(0.16, 0.16, 0.16)
        ctx.fill_preserve()
        ctx.set_source_rgb(*BORDER)
        ctx.stroke()
        draw_text(ctx, fs_txt, fx + 12, 27, size=11.5, color=TEXT_MAIN)
        # Barra de capacidad
        bar_x, bar_y, bar_w, bar_h = fx + 12, 35, fw - 24, 6
        rounded_rect(ctx, bar_x, bar_y, bar_w, bar_h, 3)
        ctx.set_source_rgb(0.25, 0.25, 0.25)
        ctx.fill()
        fill_w = max(4.0, bar_w * min(100.0, used_pct) / 100.0)
        bar_col = (0.88, 0.24, 0.24) if used_pct >= 88 else (0.95, 0.65, 0.15) if used_pct >= 75 else (0.21, 0.52, 0.89)
        rounded_rect(ctx, bar_x, bar_y, fill_w, bar_h, 3)
        ctx.set_source_rgb(*bar_col)
        ctx.fill()


def draw_table(ctx: cairo.Context, tree: dict, now: float) -> None:
    x0 = PAD
    y0 = HEADER_H + 14
    w = LEFT_W - PAD
    h = HEIGHT - y0 - PAD

    rounded_rect(ctx, x0, y0, w, h, 10)
    ctx.set_source_rgb(*PANEL_BG)
    ctx.fill_preserve()
    ctx.set_source_rgb(*BORDER)
    ctx.set_line_width(1.0)
    ctx.stroke()

    # Cabecera columnas
    hy = y0 + 24
    draw_text(ctx, "Carpeta / Archivo", x0 + 16, hy, size=12, color=TEXT_MUTED, bold=True)
    draw_text(ctx, "Tamaño", x0 + 408, hy, size=12, color=TEXT_MUTED, bold=True, align="right")
    draw_text(ctx, "Elementos", x0 + 492, hy, size=12, color=TEXT_MUTED, bold=True, align="right")
    draw_text(ctx, "Modif.", x0 + 556, hy, size=12, color=TEXT_MUTED, bold=True, align="right")
    draw_text(ctx, "Riesgo", x0 + w - 14, hy, size=12, color=TEXT_MUTED, bold=True, align="right")

    ctx.set_source_rgb(*BORDER)
    ctx.move_to(x0 + 1, y0 + 34)
    ctx.line_to(x0 + w - 1, y0 + 34)
    ctx.stroke()

    row_h = 31
    ry = y0 + 36

    # Fila raíz
    ctx.set_source_rgb(*ROW_ROOT)
    ctx.rectangle(x0 + 1, ry, w - 2, row_h)
    ctx.fill()
    # Triángulo vectorizado (sin tofu de fuente)
    ctx.new_path()
    ctx.move_to(x0 + 14, ry + 12.5)
    ctx.line_to(x0 + 22, ry + 12.5)
    ctx.line_to(x0 + 18, ry + 18.5)
    ctx.close_path()
    ctx.set_source_rgb(0.98, 0.87, 0.45)
    ctx.fill()
    draw_text(ctx, f"{tree.get('name', '/')}", x0 + 28, ry + 20, size=13, color=(0.98, 0.87, 0.45), bold=True, max_w=298)
    draw_text(ctx, human_bytes(tree.get("bytes", 0)), x0 + 408, ry + 20, size=12.5, color=TEXT_MAIN, bold=True, align="right")
    draw_text(ctx, human_elems(int(tree.get("elements", 0))), x0 + 492, ry + 20, size=12, color=TEXT_MUTED, align="right")
    draw_text(ctx, rel_mtime(int(tree.get("mtime", 0)), now), x0 + 556, ry + 20, size=11.5, color=TEXT_MUTED, align="right")
    draw_text(ctx, "100%", x0 + w - 14, ry + 20, size=11.5, color=(0.98, 0.87, 0.45), bold=True, align="right")
    ry += row_h

    children = tree.get("children") or []
    max_rows = int((h - 36 - row_h - 34) // row_h)
    shown = children[:max_rows]

    for idx, child in enumerate(shown):
        if idx % 2 == 1:
            ctx.set_source_rgb(*ROW_ALT)
            ctx.rectangle(x0 + 1, ry, w - 2, row_h)
            ctx.fill()

        col = PALETTE[idx % len(PALETTE)]
        pct = float(child.get("percent", 0.0))

        # Punto de color coincidente con el gráfico
        ctx.arc(x0 + 18, ry + row_h / 2.0, 4.5, 0, 2 * math.pi)
        ctx.set_source_rgb(*col)
        ctx.fill()

        # Pill de porcentaje estilo Baobab
        pill_x, pill_y, pill_w, pill_h = x0 + 30, ry + 6, 48, 19
        rounded_rect(ctx, pill_x, pill_y, pill_w, pill_h, 4)
        ctx.set_source_rgb(0.22, 0.22, 0.24)
        ctx.fill()
        fill_w = max(2.0, pill_w * min(100.0, pct) / 100.0)
        rounded_rect(ctx, pill_x, pill_y, fill_w, pill_h, 4)
        ctx.set_source_rgba(col[0], col[1], col[2], 0.85)
        ctx.fill()
        pct_str = f"{pct:.0f}%" if pct >= 1 else (f"{pct:.1f}%" if pct >= 0.1 else "<1%")
        draw_text(ctx, pct_str, pill_x + pill_w / 2.0, ry + 19.5, size=11, color=(1, 1, 1), bold=True, align="center")

        # Nombre
        is_dir = child.get("type") == "directory"
        name = child.get("name", "") + ("/" if is_dir else "")
        draw_text(ctx, name, x0 + 88, ry + 20, size=12.5, color=TEXT_MAIN if is_dir else (0.78, 0.85, 0.96), max_w=245)

        # Tamaño, elementos, modificado
        draw_text(ctx, human_bytes(child.get("bytes", 0)), x0 + 408, ry + 20, size=12.5, color=TEXT_MAIN, align="right")
        elems_txt = human_elems(int(child.get("elements", 0))) if is_dir else "archivo"
        draw_text(ctx, elems_txt, x0 + 492, ry + 20, size=11.5, color=TEXT_MUTED, align="right")
        draw_text(ctx, rel_mtime(int(child.get("mtime", 0)), now), x0 + 556, ry + 20, size=11.5, color=TEXT_MUTED, align="right")

        # Badge de riesgo
        risk = child.get("risk", "review")
        rcol = RISK_COLORS.get(risk, TEXT_MUTED)
        rlabel = {"safe": "cache", "regenerable": "build", "keep": "keep", "review": "rev"}.get(risk, risk[:5])
        badge_w = 48
        bx = x0 + w - badge_w - 10
        rounded_rect(ctx, bx, ry + 7, badge_w, 17, 8)
        ctx.set_source_rgba(rcol[0], rcol[1], rcol[2], 0.22)
        ctx.fill()
        draw_text(ctx, rlabel, bx + badge_w / 2.0, ry + 19, size=10.5, color=rcol, bold=True, align="center")

        ry += row_h

    # Pie con omitidos
    omitted_extra = int(tree.get("omitted_children", 0)) + max(0, len(children) - len(shown))
    if omitted_extra > 0:
        omitted_bytes = int(tree.get("omitted_bytes", 0)) + sum(int(c.get("bytes", 0)) for c in children[len(shown) :])
        draw_text(
            ctx,
            f"… +{omitted_extra} elementos menores ({human_bytes(omitted_bytes)})",
            x0 + 18,
            y0 + h - 11,
            size=11.5,
            color=TEXT_DIM,
        )


def draw_ring_chart(ctx: cairo.Context, tree: dict, rx: float, ry: float, rw: float, rh: float) -> None:
    cx = rx + rw / 2.0
    cy = ry + rh / 2.0 - 12
    max_r = min(rw, rh - 44) * 0.46
    inner_r = max_r * 0.25
    max_depth = 4
    ring_w = (max_r - inner_r) / max_depth

    root_bytes = max(1, int(tree.get("bytes", 0)))
    labels_to_draw: list[tuple[float, float, float, str, str]] = []

    def draw_level(node: dict, depth: int, a0: float, a1: float, base_col: tuple[float, float, float] | None) -> None:
        if depth > max_depth:
            return
        span = a1 - a0
        if span < 0.008:
            return
        kids = node.get("children") or []
        node_bytes = max(1, int(node.get("bytes", 0)))
        r0 = inner_r + (depth - 1) * ring_w + 1.5
        r1 = inner_r + depth * ring_w - 1.5

        cur_a = a0
        for idx, child in enumerate(kids):
            cb = int(child.get("bytes", 0))
            if cb <= 0:
                continue
            c_span = span * (cb / node_bytes)
            if c_span < 0.006:
                continue
            c_a1 = min(a1, cur_a + c_span)
            col = PALETTE[idx % len(PALETTE)] if depth == 1 else shade_color(base_col or PALETTE[0], depth, idx)

            ctx.new_path()
            ctx.arc(cx, cy, r1, cur_a, c_a1)
            ctx.arc_negative(cx, cy, r0, c_a1, cur_a)
            ctx.close_path()
            ctx.set_source_rgb(*col)
            ctx.fill_preserve()
            ctx.set_source_rgb(*BG)
            ctx.set_line_width(1.2 if depth == 1 else 0.8)
            ctx.stroke()

            # Etiqueta para segmentos grandes de nivel 1 (ajustada al ancho de cuerda)
            if depth == 1 and c_span >= 0.40:
                mid_a = (cur_a + c_a1) / 2.0
                mid_r = (r0 + r1) / 2.0
                chord_w = 2.0 * mid_r * math.sin(min(c_span, math.pi / 2.0) / 2.0)
                labels_to_draw.append((mid_a, mid_r, chord_w, child.get("name", ""), f"{child.get('percent', 0):.0f}%"))

            draw_level(child, depth + 1, cur_a, c_a1, col)
            cur_a = c_a1

    # Anillo de fondo sutil
    ctx.arc(cx, cy, max_r, 0, 2 * math.pi)
    ctx.set_source_rgba(1, 1, 1, 0.03)
    ctx.fill()

    draw_level(tree, 1, -math.pi / 2.0, 1.5 * math.pi, None)

    # Etiquetas en anillos principales
    for mid_a, rad, chord_w, name, pct_txt in labels_to_draw:
        lx = cx + math.cos(mid_a) * rad
        ly = cy + math.sin(mid_a) * rad
        max_label_w = max(36.0, min(92.0, chord_w * 0.72))
        # Halo oscuro sutil para máxima legibilidad
        draw_text(ctx, name, lx + 1, ly - 1, size=11, color=(0.08, 0.08, 0.08), bold=True, align="center", max_w=max_label_w)
        draw_text(ctx, name, lx, ly - 2, size=11, color=(1, 1, 1), bold=True, align="center", max_w=max_label_w)
        draw_text(ctx, pct_txt, lx, ly + 11, size=10, color=(0.95, 0.95, 0.95), align="center")

    # Círculo central (total estilo Baobab)
    ctx.arc(cx, cy, inner_r - 2, 0, 2 * math.pi)
    ctx.set_source_rgb(0.11, 0.11, 0.11)
    ctx.fill_preserve()
    ctx.set_source_rgb(*BORDER)
    ctx.set_line_width(2.0)
    ctx.stroke()

    draw_text(ctx, human_bytes(root_bytes), cx, cy - 2, size=20, color=TEXT_MAIN, bold=True, align="center", max_w=inner_r * 1.75)
    draw_text(ctx, tree.get("name", "/"), cx, cy + 16, size=11.5, color=TEXT_MUTED, align="center", max_w=inner_r * 1.7)
    draw_text(ctx, f"{human_elems(int(tree.get('elements', 0)))} elem", cx, cy + 31, size=10.5, color=TEXT_DIM, align="center")


def squarify_layout(items: list[tuple[dict, float]], x: float, y: float, w: float, h: float) -> list[tuple[dict, float, float, float, float]]:
    """Partición recursiva binaria/proporcional (rápida, determinista, buen aspect ratio)."""
    out: list[tuple[dict, float, float, float, float]] = []
    if not items or w <= 2 or h <= 2:
        return out
    total = sum(v for _, v in items)
    if total <= 0:
        return out

    def recurse(sub: list[tuple[dict, float]], rx: float, ry: float, rw: float, rh: float, stot: float) -> None:
        if not sub or rw <= 1 or rh <= 1 or stot <= 0:
            return
        if len(sub) == 1:
            out.append((sub[0][0], rx, ry, rw, rh))
            return
        # Divide en dos mitades balanceadas por peso acumulado
        acc = 0.0
        split = 1
        half = stot / 2.0
        for i, (_, val) in enumerate(sub):
            acc += val
            if acc >= half and i > 0:
                split = i + 1 if abs(acc - half) < abs((acc - val) - half) else i
                break
        split = max(1, min(len(sub) - 1, split))
        left = sub[:split]
        right = sub[split:]
        left_tot = sum(v for _, v in left)
        ratio = left_tot / stot
        if rw >= rh:
            lw = rw * ratio
            recurse(left, rx, ry, lw, rh, left_tot)
            recurse(right, rx + lw, ry, rw - lw, rh, stot - left_tot)
        else:
            lh = rh * ratio
            recurse(left, rx, ry, rw, lh, left_tot)
            recurse(right, rx, ry + lh, rw, rh - lh, stot - left_tot)

    recurse(items, x, y, w, h, total)
    return out


def draw_treemap_chart(ctx: cairo.Context, tree: dict, rx: float, ry: float, rw: float, rh: float) -> None:
    tx, ty, tw, th = rx + 14, ry + 14, rw - 28, rh - 62
    kids = [(c, float(c.get("bytes", 0))) for c in (tree.get("children") or []) if int(c.get("bytes", 0)) > 0]
    rects = squarify_layout(kids, tx, ty, tw, th)

    for idx, (child, x, y, w, h) in enumerate(rects):
        col = PALETTE[idx % len(PALETTE)]
        rounded_rect(ctx, x + 2, y + 2, max(1, w - 4), max(1, h - 4), 5)
        ctx.set_source_rgb(col[0] * 0.78, col[1] * 0.78, col[2] * 0.78)
        ctx.fill_preserve()
        ctx.set_source_rgb(*BG)
        ctx.set_line_width(1.5)
        ctx.stroke()

        sub_y = y + 4
        sub_h = h - 8
        if w > 64 and h > 34:
            draw_text(
                ctx,
                f"{child.get('name', '')} ({human_bytes(child.get('bytes', 0))})",
                x + 8,
                y + 18,
                size=11.5,
                color=(1, 1, 1),
                bold=True,
                max_w=w - 16,
            )
            sub_y = y + 24
            sub_h = h - 28

        # Sub-rectángulos de nivel 2
        if w > 50 and sub_h > 28 and child.get("children"):
            sub_kids = [(sc, float(sc.get("bytes", 0))) for sc in child["children"] if int(sc.get("bytes", 0)) > 0]
            sub_rects = squarify_layout(sub_kids, x + 5, sub_y, w - 10, sub_h)
            for sidx, (sc, sx, sy, sw, sh) in enumerate(sub_rects):
                scol = shade_color(col, 2, sidx)
                rounded_rect(ctx, sx + 1, sy + 1, max(1, sw - 2), max(1, sh - 2), 3)
                ctx.set_source_rgb(*scol)
                ctx.fill_preserve()
                ctx.set_source_rgba(0.1, 0.1, 0.1, 0.65)
                ctx.set_line_width(1.0)
                ctx.stroke()
                if sw > 46 and sh > 22:
                    draw_text(ctx, sc.get("name", ""), sx + 5, sy + 14, size=10, color=(1, 1, 1), max_w=sw - 10)
                    if sh > 34:
                        draw_text(ctx, human_bytes(sc.get("bytes", 0)), sx + 5, sy + 27, size=9.5, color=(0.92, 0.92, 0.92), max_w=sw - 10)


def draw_mode_toggle(ctx: cairo.Context, chart_mode: str, rx: float, ry: float, rw: float, rh: float) -> None:
    tw = 276
    th = 30
    tx = rx + (rw - tw) / 2.0
    ty = ry + rh - th - 12
    rounded_rect(ctx, tx, ty, tw, th, 8)
    ctx.set_source_rgb(0.15, 0.15, 0.15)
    ctx.fill_preserve()
    ctx.set_source_rgb(*BORDER)
    ctx.set_line_width(1.0)
    ctx.stroke()

    # Botón activo
    is_ring = chart_mode == "ring"
    ax = tx + (2 if is_ring else tw / 2.0 + 1)
    rounded_rect(ctx, ax, ty + 2, tw / 2.0 - 3, th - 4, 6)
    ctx.set_source_rgb(0.28, 0.28, 0.31)
    ctx.fill()

    # Icono vectorial de anillos (izquierda)
    c1 = TEXT_MAIN if is_ring else TEXT_MUTED
    ctx.set_source_rgb(*c1)
    ctx.set_line_width(1.3)
    ctx.arc(tx + 17, ty + th / 2.0, 5.2, 0, 2 * math.pi)
    ctx.stroke()
    ctx.arc(tx + 17, ty + th / 2.0, 2.2, 0, 2 * math.pi)
    ctx.stroke()
    draw_text(ctx, "Gráfico de anillos", tx + 27, ty + 19.5, size=11.5, color=c1, bold=is_ring, align="left")

    # Icono vectorial de treemap (derecha)
    c2 = TEXT_MAIN if not is_ring else TEXT_MUTED
    ctx.set_source_rgb(*c2)
    ctx.set_line_width(1.1)
    gx, gy = tx + tw / 2.0 + 13, ty + th / 2.0 - 5
    ctx.rectangle(gx, gy, 5, 10)
    ctx.rectangle(gx + 6, gy, 4.5, 4.5)
    ctx.rectangle(gx + 6, gy + 5.5, 4.5, 4.5)
    ctx.stroke()
    draw_text(ctx, "Gráfico de árbol", gx + 16, ty + 19.5, size=11.5, color=c2, bold=not is_ring, align="left")


def main() -> None:
    payload = json.load(sys.stdin)
    tree = payload["tree"]
    chart_mode = payload.get("chart", "ring")
    output_path = payload["output"]
    now = float(payload.get("now_ts") or time.time())

    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, WIDTH, HEIGHT)
    ctx = cairo.Context(surface)
    ctx.set_antialias(cairo.ANTIALIAS_BEST)

    # Fondo general
    ctx.set_source_rgb(*BG)
    ctx.rectangle(0, 0, WIDTH, HEIGHT)
    ctx.fill()

    draw_header(ctx, payload)
    draw_table(ctx, tree, now)

    rx = LEFT_W + 12
    ry = HEADER_H + 14
    rw = WIDTH - rx - PAD
    rh = HEIGHT - ry - PAD

    rounded_rect(ctx, rx, ry, rw, rh, 10)
    ctx.set_source_rgb(*PANEL_BG)
    ctx.fill_preserve()
    ctx.set_source_rgb(*BORDER)
    ctx.set_line_width(1.0)
    ctx.stroke()

    if chart_mode == "treemap":
        draw_treemap_chart(ctx, tree, rx, ry, rw, rh)
    else:
        draw_ring_chart(ctx, tree, rx, ry, rw, rh)

    draw_mode_toggle(ctx, chart_mode, rx, ry, rw, rh)
    surface.write_to_png(output_path)


if __name__ == "__main__":
    main()
