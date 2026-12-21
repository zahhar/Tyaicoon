# SPDX-License-Identifier: GPL-3.0-or-later
"""Fit a small community football pitch and its equipment to four mapped corners."""

from math import cos, pi, sin

from .landmark_next import _Side, _Surfaces


def community_football_pitch(model, frame):
    corners = frame["anchors"]
    north = _Side(corners["northwest"], corners["northeast"])
    south = _Side(corners["southwest"], corners["southeast"])
    surface = _Surfaces()

    def point(u, v, height):
        x1, z1 = north.at(u)
        x2, z2 = south.at(u)
        return [x1 + v * (x2 - x1), height, z1 + v * (z2 - z1)]

    def stripe(a, b):
        model.beam(point(*a, 0.075), point(*b, 0.075), 0.065, "#ecebd9", sides=4)

    surface.prism(frame["ring"], -0.45, 0.05, "#537448", "#628555")
    for v in (0.04, 0.96):
        stripe((0.022, v), (0.978, v))
    for u in (0.022, 0.5, 0.978):
        stripe((u, 0.04), (u, 0.96))
    for i in range(32):
        a, b = i * 2 * pi / 32, (i + 1) * 2 * pi / 32
        stripe((0.5 + 0.072 * cos(a), 0.5 + 0.148 * sin(a)), (0.5 + 0.072 * cos(b), 0.5 + 0.148 * sin(b)))
    for u, sign in ((0.022, 1), (0.978, -1)):
        line = u + sign * 0.115
        stripe((line, 0.30), (line, 0.70))
        for v in (0.30, 0.70):
            stripe((u, v), (line, v))
        # Striped mini-goals and green ball nets.
        for v in (0.425, 0.575):
            for band in range(8):
                model.beam(
                    point(u, v, band * 0.25),
                    point(u, v, (band + 1) * 0.25),
                    0.085,
                    ("#e0dbd2", "#b93d39")[band % 2],
                )
            model.beam(point(u, v, 2), point(u - sign * 0.02, v, 0.08), 0.055, "#b0b4a9")
        for band in range(12):
            model.beam(
                point(u, 0.425 + 0.15 * band / 12, 2),
                point(u, 0.425 + 0.15 * (band + 1) / 12, 2),
                0.085,
                ("#e0dbd2", "#b93d39")[band % 2],
            )
        end = u - sign * 0.022
        for v in (0.12, 0.5, 0.88):
            model.beam(point(end, v, 0), point(end, v, 4.35), 0.075, "#53594e")
        for row in range(9):
            h = 0.2 + row * 0.5
            model.beam(point(end, 0.12, h), point(end, 0.88, h), 0.022, "#547459", sides=4)
        for col in range(24):
            v = 0.12 + 0.76 * col / 23
            model.beam(point(end, v, 0.2), point(end, v, 4.2), 0.019, "#547459", sides=4)
    surface.finish(model)
