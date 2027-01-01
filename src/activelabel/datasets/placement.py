"""The placement of groups into parts: the seeded, deterministic iterative stratification.

:func:`assign` puts every group (an image, or images that must stay together) in a part so that each part gets
its share of the images and of each class, the rarest classes first; whole videos and video segments are
placed by :class:`_Placement`. The split plan that calls it is :mod:`activelabel.datasets.splitter`.
"""

from __future__ import annotations

import random
from collections import Counter
from typing import Any

from activelabel.datasets.groups import Group

SLACK = (
    0.05  # a part may pass its whole number of images by this share of all the images (the drift warned of)
)


class _Placement:
    """The state of one ``assign`` call: what every part has got so far, and how to choose the next part."""

    def __init__(
        self, groups: list[Group], fractions: dict[str, float], rng: random.Random, rest: str | None
    ) -> None:
        """Compute the class totals and the image targets of every part.

        Args:
            groups: every group that will be placed.
            fractions: part name -> share of the images it should get (0..1).
            rng: random generator that breaks ties.
            rest: the part that keeps the segments of a video not given to the others (None = none).
        """
        self.parts = list(fractions)
        self.fractions = fractions
        self.rng = rng
        self.rest = rest
        self.out: dict[str, list[Group]] = {p: [] for p in self.parts}
        total_images = sum(len(g.images) for g in groups)
        self.totals: Counter[str] = Counter()
        held_by: Counter[str] = Counter()  # class -> groups that have it
        for g in groups:
            self.totals.update(g.classes)
            held_by.update(set(g.classes))
        # a class in fewer groups than parts cannot reach every part: it goes where it is needed most (train)
        self.everywhere = {c for c, n in held_by.items() if n >= len(self.parts)}
        self.want_images = {p: total_images * fractions[p] for p in self.parts}
        slack = int(total_images * SLACK)
        self.cap = {p: n + slack for p, n in whole_counts(total_images, fractions).items()}
        self.got_images = dict.fromkeys(self.parts, 0)
        self.got: dict[str, Counter[str]] = {p: Counter() for p in self.parts}

    def score(self, p: str, names: list[str]) -> tuple[int, int, float, float, float]:
        """How much part ``p`` needs a group: presence of its classes, then the deficits.

        A part that has none of the group's rarest class comes first, so a rare class reaches every part
        when it has as many groups as there are parts (its share may then differ from the requested one);
        then a part that lacks more of the group's other classes that are frequent enough to reach every part.
        That second rule is skipped when the rarest class is in fewer groups than there are parts: such a
        class cannot reach every part, so its deficit decides and it goes to the largest part (training),
        instead of following a frequent class to the part that still lacks it.

        Args:
            p: the part to score.
            names: the classes of the group, rarest first.

        Returns:
            1 when the part lacks the rarest class (else 0), the other classes it lacks, then three deficits
            (rounded, higher = further below target): the rarest class, the sum of the other classes, and the
            images.
        """
        deficits = [self.totals[c] * self.fractions[p] - self.got[p][c] for c in names]
        spread = len(self.parts)
        return (
            int(bool(names) and self.got[p][names[0]] == 0),
            sum(1 for c in names[1:] if self.got[p][c] == 0 and self.totals[c] >= spread)
            if not names or names[0] in self.everywhere
            else 0,
            round(deficits[0], 6) if deficits else 0.0,
            round(sum(deficits[1:]), 6),
            round(self.want_images[p] - self.got_images[p], 6),
        )

    def roomy(self, g: Group, candidates: list[str]) -> list[str]:
        """The candidate parts that still have room for ``g`` (the parts least over their size otherwise).

        A part has room when it gets no further above its whole number of images (:func:`whole_counts`, plus
        :data:`SLACK` of all the images) than it stays below it: the parts follow the shares asked for, and a
        rare class never pulls every image into the part with the largest share (#1770).

        Args:
            g: the group to place.
            candidates: the parts it may go to.

        Returns:
            The parts the class stratification chooses among.
        """
        room = {p: self.cap[p] - self.got_images[p] for p in candidates}
        fit = [p for p in candidates if 2 * room[p] >= len(g.images)]
        if fit:
            return fit
        most = max(room.values())
        return [p for p in candidates if room[p] == most]

    def pick(self, g: Group, candidates: list[str]) -> str:
        """The candidate part furthest below its targets for ``g`` (ties broken with the random generator).

        Args:
            g: the group to place.
            candidates: the parts it may go to.

        Returns:
            The chosen part.
        """
        names = sorted(g.classes, key=lambda c: (self.totals[c], c))
        scores = [self.score(p, names) for p in candidates]  # once per part: 20 000 groups (#1951)
        best = max(scores)
        return self.rng.choice([p for p, score in zip(candidates, scores, strict=True) if score == best])

    def put(self, g: Group, p: str) -> None:
        """Give group ``g`` to part ``p``.

        Args:
            g: the group to place.
            p: the part that gets it.
        """
        self.out[p].append(g)
        self.got_images[p] += len(g.images)
        self.got[p].update(g.classes)

    def place_video(self, segs: list[Group]) -> None:
        """Share the segments of one video (in time order) among the parts.

        With a ``rest`` part, every other part gets its share of the segments (at most what it still
        needs, at least one when it has nothing yet), placed by :meth:`place_spread`; without one
        (K-fold), every segment goes to a part in time order, neighbors to different parts.

        Args:
            segs: the segments of the video, sorted by ``index``.
        """
        rest, parts, want_images, got_images = self.rest, self.parts, self.want_images, self.got_images
        m = len(segs)
        movable = [p for p in parts if p != rest]
        if not movable:
            for g in segs:
                self.put(g, parts[0])
            return
        need = {p: max(0.0, want_images[p] - got_images[p]) for p in movable}
        if rest is None:  # every segment goes to some part
            weights = need if sum(need.values()) > 0 else dict.fromkeys(movable, 1.0)
            raw = {p: m * weights[p] / sum(weights.values()) for p in movable}
            quota = {p: int(raw[p]) for p in movable}
            by_remainder = sorted(movable, key=lambda p: (quota[p] - raw[p], movable.index(p)))
            for p in by_remainder[: m - sum(quota.values())]:
                quota[p] += 1
        else:
            length = sum(len(g.images) for g in segs) / m
            # what the part still needs, but no more than its share of this video: every cut video
            # gives train its share too (a class living in one video reaches every part)
            quota = {
                p: min(int(need[p] / length + 0.5), max(1, round(self.fractions[p] * m))) for p in movable
            }
            for p in movable:  # a requested part is never left empty when it can have a segment
                if quota[p] == 0 and need[p] > 0 and got_images[p] == 0:
                    quota[p] = 1
            while sum(quota.values()) > m - 1:  # the rest keeps at least one segment
                quota[max(movable, key=lambda p: (quota[p], movable.index(p)))] -= 1
            self.place_spread(segs, quota, rest)
            return
        remaining = dict(quota)
        last: tuple[int, str] | None = None
        taken: set[int] = set()
        for pos in range(m):
            candidates = [p for p in movable if remaining[p] > 0]
            if not candidates:
                break
            if last and segs[pos].index - last[0] == 1 and len(candidates) > 1:
                candidates = [p for p in candidates if p != last[1]] or candidates
            p = self.pick(segs[pos], candidates)
            remaining[p] -= 1
            self.put(segs[pos], p)
            taken.add(pos)
            last = (segs[pos].index, p)
        for pos, g in enumerate(segs):
            if pos not in taken:
                self.put(g, movable[0])

    def lacking(self, g: Group, candidates: list[str]) -> int:
        """How many classes of ``g`` some candidate part does not have yet.

        Args:
            g: a segment.
            candidates: the parts that still take segments of the video.

        Returns:
            The number of the group's classes missing from at least one candidate part.
        """
        return sum(1 for c in g.classes if any(self.got[p][c] == 0 for p in candidates))

    def last_for(self, segs: list[Group], pos: int, taken: dict[int, str], rest: str) -> int:
        """How many classes ``rest`` would never get from this video if segment ``pos`` were taken.

        Args:
            segs: the segments of the video.
            pos: the segment considered.
            taken: positions already given to other parts.
            rest: the part that keeps the segments not taken (train).

        Returns:
            The classes of the segment that ``rest`` lacks and no other free segment of the video holds.
        """
        others = [g for q, g in enumerate(segs) if q != pos and q not in taken]
        return sum(
            1 for c in segs[pos].classes if self.got[rest][c] == 0 and not any(c in g.classes for g in others)
        )

    def place_spread(self, segs: list[Group], quota: dict[str, int], rest: str) -> None:
        """Give ``quota[p]`` segments of a cut video to each part ``p``, spread in time; the rest to ``rest``.

        Slot ``k`` of the ``n`` wanted aims at position ``(k + 0.5) * m / n`` (beginning, middle and end,
        never one contiguous end). A segment that holds the last frames of a class ``rest`` lacks is
        avoided (training keeps every class); then a segment holding a class that a part still lacks is
        preferred over the aimed position (classes that live only in one stretch of the video still
        reach every part); then a segment not next to one already taken; then the closest to the aim.
        The part of each chosen segment follows the class stratification (:meth:`pick`), avoiding the
        parts of its neighbors.

        Args:
            segs: the segments of the video, sorted by ``index``.
            quota: part -> number of segments it gets (parts other than ``rest``).
            rest: the part that takes the segments nobody else needs.
        """
        m, total = len(segs), sum(quota.values())
        remaining = dict(quota)
        taken: dict[int, str] = {}
        for k in range(total):
            candidates = [p for p in quota if remaining[p] > 0]
            aim = (k + 0.5) * m / total
            free = [pos for pos in range(m) if pos not in taken]
            pos = max(
                free,
                key=lambda q: (
                    -self.last_for(segs, q, taken, rest),
                    self.lacking(segs[q], candidates),
                    q - 1 not in taken and q + 1 not in taken,
                    -abs(q + 0.5 - aim),
                    -q,
                ),
            )
            near = {taken[q] for q in (pos - 1, pos + 1) if q in taken}
            p = self.pick(segs[pos], [p for p in candidates if p not in near] or candidates)
            remaining[p] -= 1
            self.put(segs[pos], p)
            taken[pos] = p
        self.top_up(segs, taken, list(quota), rest)
        for pos, g in enumerate(segs):
            if pos not in taken:
                self.put(g, rest)

    def top_up(self, segs: list[Group], taken: dict[int, str], movable: list[str], rest: str) -> None:
        """Give a part one more segment for each class of the video it still lacks (beyond its quota).

        Only classes held by at least as many segments as there are parts, and never a segment with the
        last frames of a class ``rest`` lacks; ``rest`` keeps at least one segment. The part's share
        of the video grows a little in exchange for holding every class (as for rare classes, #347).

        Args:
            segs: the segments of the video, sorted by ``index``.
            taken: position -> part of the segments given so far (updated).
            movable: the parts other than ``rest``.
            rest: the part that keeps the segments not taken.
        """
        held = Counter(c for g in segs for c in g.classes)
        for p in movable:
            for c in sorted(held, key=lambda name: (held[name], name)):
                if held[c] < len(self.parts) or self.got[p][c]:
                    continue
                free = [
                    q
                    for q in range(len(segs))
                    if q not in taken and c in segs[q].classes and not self.last_for(segs, q, taken, rest)
                ]
                if not free or len(segs) - len(taken) <= 1:
                    continue
                pos = max(free, key=lambda q: (q - 1 not in taken and q + 1 not in taken, -q))
                self.put(segs[pos], p)
                taken[pos] = p


def assign(
    groups: list[Group],
    fractions: dict[str, float],
    rng: random.Random,
    rest: str | None = None,
    pinned: dict[str, list[Group]] | None = None,
    closed: tuple[str, ...] = (),
    enough: tuple[str, int] | None = None,
) -> dict[str, list[Group]]:
    """Give each group to a part: iterative stratification, rarest classes first.

    A group goes to the part furthest below its target for the group's rarest class, then below its
    targets for the group's other classes, then below its image target; remaining ties are broken
    with ``rng``. Groups without classes (background) come last and are spread by image count.

    Segments of split videos (groups with ``video``) are placed first, video by video: each part
    other than ``rest`` gets its share of the video's segments (no more than it still needs, plus one
    per class it would otherwise lack), spread over the video's timeline and never adjacent when
    avoidable, never taking the last frames of a class ``rest`` lacks (see ``_Placement.place_spread``);
    the other segments go to ``rest``. With ``rest=None`` (K-fold) every segment is shared among the parts the
    same way, neighbors going to different parts. Which part gets which chosen segment follows the
    class stratification. Last, every class keeps a group in ``rest`` (in the training of every fold with
    K-fold) when another part can spare one (:func:`keep_each_class`, #4437).

    Args:
        groups: the groups to place.
        fractions: part name -> share of the images it should get (0..1).
        rng: random generator for shuffling and for breaking ties.
        rest: the part that takes the segments of a split video that the others do not need (None, as
            in K-fold, shares every segment among the parts).
        pinned: part name -> groups already in it (the images of a previous version, #975); the other groups
            fill what the parts still lack.
        closed: parts that take no other group than their pinned ones.
        enough: (part, count): stop as soon as this part holds this many groups, the other groups left
            unplaced (for a caller that only needs to know whether the part reaches the count, #3274).

    Returns:
        Part name -> the groups it got, pinned ones first (every part of ``fractions`` and ``pinned`` is a
        key).
    """
    pinned = pinned or {}
    fractions = {**fractions, **{p: 0.0 for p in pinned if p not in fractions}}
    parts = [p for p in fractions if p not in closed and (fractions[p] > 0 or not pinned)]
    by_video: dict[str, list[Group]] = {}
    regular: list[Group] = []
    for g in groups:
        if g.video:
            by_video.setdefault(g.video, []).append(g)
        else:
            regular.append(g)
    for video in [v for v, segs in by_video.items() if len(segs) < 2]:
        regular += by_video.pop(video)
    placement = _Placement(groups + [g for gs in pinned.values() for g in gs], fractions, rng, rest)
    for part, held in pinned.items():
        for g in held:
            placement.put(g, part)
    for segs in sorted(by_video.values(), key=lambda s: (-sum(len(g.images) for g in s), s[0].video)):
        placement.place_video(sorted(segs, key=lambda g: g.index))
    watched, count = enough or ("", 0)
    if watched and len(placement.out.get(watched, ())) >= count:
        return placement.out

    order = list(regular)
    rng.shuffle(order)
    inf = float("inf")
    totals = placement.totals
    order.sort(key=lambda g: (min((totals[c] for c in g.classes), default=inf), -len(g.images)))
    for g in order:
        part = placement.pick(g, placement.roomy(g, parts))
        placement.put(g, part)
        if part == watched and len(placement.out[part]) >= count:
            break
    if not watched:
        fixed = {id(g) for gs in pinned.values() for g in gs}
        keep_each_class(placement.out, rest, fixed, [p for p in placement.out if p not in closed])
    return placement.out


def keep_each_class(
    out: dict[str, list[Group]], rest: str | None, fixed: set[int], open_parts: list[str]
) -> None:
    """Move groups so that every class keeps images to train on (as ``keep_each_class`` of the CL, #4437).

    The stratification places a group by its rarest class, so a class that is never the rarest of its
    groups may go whole to the other parts. With ``rest`` (train), for each class ``rest`` lacks (by name),
    the smallest group holding it in another part (the smallest first image id on a tie) goes to ``rest``.
    Without it (K-fold), a class held by two groups or more that all sit in one fold would be missing from
    that fold's training: its smallest group goes to the open fold with the fewest images. A pinned group
    never moves, nor the last group of a part (a requested part is never emptied), so a class whose groups
    are all pinned, or alone in their parts, stays where it is.

    Args:
        out: part name -> its groups (updated).
        rest: the part that trains (None for the folds of K-fold).
        fixed: ``id()`` of the groups that never move (pinned by a previous version).
        open_parts: the parts that may take a group.
    """
    if rest is not None and rest not in open_parts:
        return
    held = {p: Counter(c for g in gs for c in set(g.classes)) for p, gs in out.items()}  # groups per class
    total: Counter[str] = sum(held.values(), Counter())
    for name in sorted(total):
        homes = [p for p in out if held[p][name]]
        if rest is not None:
            if held[rest][name]:
                continue
            into = rest
        elif len(homes) != 1 or total[name] < 2:
            continue
        else:
            others = [p for p in open_parts if p != homes[0]]
            if not others:
                continue
            into = min(others, key=lambda p: (sum(len(g.images) for g in out[p]), open_parts.index(p)))
        holding = [
            (p, g)
            for p in homes
            if len(out[p]) > 1
            for g in out[p]
            if name in g.classes and id(g) not in fixed
        ]
        if not holding:
            continue
        part, back = min(holding, key=lambda pg: (len(pg[1].images), min(pg[1].images)))
        out[part] = [g for g in out[part] if g is not back]
        out[into].append(back)
        held[part].subtract(set(back.classes))
        held[into].update(set(back.classes))


def whole_counts(total: int, fractions: dict[str, float]) -> dict[str, int]:
    """The whole number of images of each part: its share of ``total``, rounded by the largest remainders.

    Args:
        total: the images to share.
        fractions: part name -> share (0..1); the shares sum to 1 or less.

    Returns:
        Part name -> images; the counts sum to ``round(total * sum of the shares)``, and a part with a share
        above 0 gets at least one image when the largest part can give it one.
    """
    raw = {p: total * f for p, f in fractions.items()}
    counts = {p: int(r) for p, r in raw.items()}
    left = round(sum(raw.values())) - sum(counts.values())
    order = sorted(fractions, key=lambda p: (round(counts[p] - raw[p], 6), list(fractions).index(p)))
    for p in order[: max(0, left)]:
        counts[p] += 1
    for p in [
        p for p in fractions if fractions[p] > 0 and counts[p] == 0
    ]:  # a tiny share still gets an image
        donor = max(fractions, key=lambda q: (counts[q], -list(fractions).index(q)))
        if counts[donor] > 1:
            counts[donor] -= 1
            counts[p] = 1
    return counts


def flatten_groups(groups: list[Group], position: dict[str, int]) -> list[str]:
    """Image ids of some groups, in candidate order.

    Args:
        groups: the groups to flatten.
        position: image id -> its place in the candidate order.

    Returns:
        The ids of all the groups, sorted by ``position``.
    """
    return sorted((i for g in groups for i in g.images), key=position.__getitem__)


def missing_pairs(
    slots: list[tuple[dict[str, Any], list[str], float]], classes_of: dict[str, set[str]]
) -> int:
    """How many (part, class) pairs are empty: a part with a share above 0 that lacks a class of the split.

    Args:
        slots: ``(part key, image ids, requested share)`` of every part.
        classes_of: image id -> its classes.

    Returns:
        The number of classes missing, summed over the parts.
    """
    every = {c for found in classes_of.values() for c in found}
    return sum(
        len(every - {c for i in ids for c in classes_of.get(i, ())}) for _, ids, share in slots if share > 0
    )
