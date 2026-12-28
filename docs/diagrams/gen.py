#!/usr/bin/env python3
"""Build the two README diagrams as .excalidraw scenes (light + dark).

Usage: python3 docs/diagrams/gen.py [OUTDIR]      (default: this folder)
Writes functional (a project owner's path) and architecture (packages and what
they talk to), each as NAME.excalidraw and NAME-dark.excalidraw. Layout as code:
fixed coordinates, fixed seeds, so a second run gives the same files.
"""

import json
import pathlib
import random
import sys

LIGHT = {"bg": "#ffffff", "ink": "#1e1e1e", "muted": "#6b737c", "claude": "#d97757", "stop": "#c92a2a"}
DARK = {"bg": "#0d1117", "ink": "#d0d7de", "muted": "#8b949e", "claude": "#d97757", "stop": "#ff8787"}
# light fill -> dark fill (same hue, low luminance)
FILLS = {
    "blue": ("#a5d8ff", "#1b3a57"),
    "green": ("#b2f2bb", "#1d4428"),
    "teal": ("#c3fae8", "#143f37"),
    "red": ("#ffc9c9", "#562525"),
    "violet": ("#d0bfff", "#35275c"),
    "yellow": ("#ffec99", "#4a3f12"),
    "claude": ("#f9d9cb", "#5c2f1f"),
    "gray": ("#e9ecef", "#262c33"),
    "none": ("transparent", "transparent"),
}
EXCALIFONT = 5
CHAR_W = 0.5  # average glyph width / font size, enough to size free text


class Scene:
    def __init__(self, dark):
        self.dark = dark
        self.pal = DARK if dark else LIGHT
        self.els = []
        self.n = 0
        self.rnd = random.Random(42)

    def _base(self, kind, x, y, w, h, **kw):
        self.n += 1
        el = {
            "id": f"{kind[:2]}{self.n}",
            "type": kind,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": self.pal["ink"],
            "backgroundColor": "transparent",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "frameId": None,
            "roundness": None,
            "seed": self.rnd.randint(1, 2**31 - 1),
            "version": 1,
            "versionNonce": self.rnd.randint(1, 2**31 - 1),
            "isDeleted": False,
            "boundElements": [],
            "updated": 1,
            "link": None,
            "locked": False,
        }
        el.update(kw)
        self.els.append(el)
        return el

    def text(self, x, y, s, size=20, align="left", w=None, color=None, container=None, valign="top"):
        lines = s.split("\n")
        h = len(lines) * size * 1.25
        if w is None:
            w = max(len(line) for line in lines) * size * CHAR_W
        return self._base(
            "text",
            x,
            y,
            w,
            h,
            text=s,
            originalText=s,
            fontSize=size,
            fontFamily=EXCALIFONT,
            textAlign=align,
            verticalAlign=valign,
            containerId=container,
            lineHeight=1.25,
            autoResize=True,
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
        )

    def note(self, x, y, s, size=18, color="muted"):
        return self.text(x, y, s, size=size, color=color)

    def box(self, x, y, w, h, label="", fill="gray", size=20, dashed=False, ellipse=False, stroke=None, width=2):
        el = self._base(
            "ellipse" if ellipse else "rectangle",
            x,
            y,
            w,
            h,
            backgroundColor=FILLS[fill][1 if self.dark else 0],
            strokeStyle="dashed" if dashed else "solid",
            strokeWidth=width,
            strokeColor=self.pal.get(stroke, stroke) or self.pal["ink"],
            roundness=None if ellipse else {"type": 3},
        )
        if label:
            th = (label.count("\n") + 1) * size * 1.25
            t = self.text(
                x + 6, y + (h - th) / 2, label, size=size, align="center", w=w - 12, container=el["id"], valign="middle"
            )
            el["boundElements"].append({"type": "text", "id": t["id"]})
        return el

    def frame(self, x, y, w, h, title, size=22, stroke="muted", width=2):
        el = self.box(x, y, w, h, fill="none", stroke=stroke, width=width)
        self.text(x + 14, y + 10, title, size=size, color=stroke)
        return el

    def arrow(self, pts, both=False, dashed=False, start=None, end=None, color=None):
        x0, y0 = pts[0]
        rel = [[px - x0, py - y0] for px, py in pts]
        xs = [p[0] for p in rel]
        ys = [p[1] for p in rel]
        el = self._base(
            "arrow",
            x0,
            y0,
            max(xs) - min(xs),
            max(ys) - min(ys),
            points=rel,
            lastCommittedPoint=None,
            startArrowhead="arrow" if both else None,
            endArrowhead="arrow",
            elbowed=False,
            strokeStyle="dashed" if dashed else "solid",
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
            roundness={"type": 2} if len(pts) == 2 else None,
            startBinding=None,
            endBinding=None,
        )
        for key, tgt in (("startBinding", start), ("endBinding", end)):
            if tgt is not None:
                el[key] = {"elementId": tgt["id"], "focus": 0, "gap": 4}
                tgt["boundElements"].append({"type": "arrow", "id": el["id"]})
        return el

    def doc(self):
        return {
            "type": "excalidraw",
            "version": 2,
            "source": "docs/diagrams/gen.py",
            "elements": self.els,
            "appState": {"viewBackgroundColor": self.pal["bg"], "gridSize": None},
            "files": {},
        }


def functional(dark):
    """Top to bottom: what is watched, what the owner sees, what a change goes through."""
    s = Scene(dark)
    s.text(40, 20, "GCP spend protection: how it works for a project owner", size=30)
    s.note(40, 66, "solid: in this repository · dashed: outside it")
    left, right, w = 40, 510, 430

    export = s.box(left, 110, w, 84, "Billing export\nin BigQuery", fill="green", dashed=True)
    push = s.box(right, 110, w, 84, "Budget notification\nfrom Cloud Billing, over Pub/Sub", fill="green", dashed=True)
    scan = s.box(left, 260, w, 110, "spend-scan job\npacing: spend against the month\ngrowth: last hours against usual", fill="violet")
    endpoint = s.box(right, 260, w, 110, "Push endpoint\nchecks the Google-signed token,\nthen that the budget is known", fill="red")
    stored = s.box(left, 430, 900, 84, "Costs and alerts, kept in PostgreSQL\na repeated signal adds to its open alert", fill="teal")
    s.arrow([(255, 194), (255, 260)], start=export, end=scan)
    s.text(270, 214, "read on a schedule", size=18)
    s.arrow([(725, 194), (725, 260)], start=push, end=endpoint)
    s.text(740, 214, "pushed", size=18)
    s.arrow([(255, 370), (255, 430)], start=scan, end=stored)
    s.arrow([(725, 370), (725, 430)], start=endpoint, end=stored)

    owner = s.box(40, 580, 170, 110, "Project\nowner", fill="blue", ellipse=True)
    page = s.box(330, 580, 610, 110, "/gcp-spend page, only the projects they can access\nspend, pacing, alert level, budget sync,\ntheir own exception requests; FinOps: requests to decide", fill="blue")
    s.arrow([(635, 514), (635, 580)], start=stored, end=page)
    s.text(650, 534, "shown", size=18)
    s.arrow([(210, 635), (330, 635)], start=owner, end=page)
    s.text(242, 600, "opens", size=18)

    rules = s.box(330, 760, 610, 110, "Guardrails of the project's environment\nminimum, self-service ceiling,\nallowed cap mode and margin", fill="yellow")
    refused = s.box(40, 773, 170, 84, "Refused,\nreason shown", fill="red", stroke="stop", width=4)
    s.arrow([(635, 690), (635, 760)], start=page, end=rules)
    s.text(650, 712, "changes the monthly threshold", size=18)
    s.arrow([(330, 815), (210, 815)], start=rules, end=refused, color="stop")
    s.text(238, 780, "outside", size=18, color="stop")

    saved = s.box(left, 940, w, 84, "Threshold saved and audited\nqueued for the budget-sync job", fill="violet")
    request = s.box(right, 940, w, 84, "Exception request, with its reason\nqueued for the spend-notify job", fill="violet")
    s.arrow([(400, 870), (400, 940)], start=rules, end=saved)
    s.text(415, 892, "within", size=18)
    s.arrow([(725, 870), (725, 940)], start=rules, end=request)
    s.text(740, 892, "above the ceiling", size=18)

    budget = s.box(left, 1100, w, 84, "Cloud Billing budget\nBudgets API, or change request in Git", fill="green", dashed=True)
    finops = s.box(right, 1100, w, 84, "FinOps team: mail, ticket as an option\napproves or rejects on the page", fill="blue", dashed=True)
    s.arrow([(255, 1024), (255, 1100)], start=saved, end=budget)
    s.text(270, 1036, "skipped in shadow mode,\nthe default", size=18, color="claude")
    s.arrow([(725, 1024), (725, 1100)], start=request, end=finops)
    s.text(740, 1036, "waits while gcp-core\nis in shadow mode", size=18, color="claude")

    s.note(40, 1210, "Not drawn: the enforce-caps job, which applies a hard cap (nothing in shadow mode),\nand its lift from the page.", color="muted")
    return s.doc()


def architecture(dark):
    """The packages of the repository, and what the backend talks to."""
    s = Scene(dark)
    s.text(40, 20, "GCP spend protection: what it is made of", size=30)
    s.note(40, 66, "solid: in this repository · dashed: outside it")

    s.frame(40, 104, 900, 536, "This repository, plugins/ and around it (pre-alpha)")
    front = s.box(60, 160, 490, 110, "gcp-spend-protection\n/gcp-spend page: drawer, lift card, requests\nnew frontend system + legacy export", fill="blue")
    back = s.box(
        60,
        340,
        490,
        280,
        "gcp-spend-protection-backend\n\napi/  REST routes\npubsub/  push endpoint\nbilling/  spend-scan job\n"
        "alerts/  alert-resolve job\nbudgets/  budget-sync job\nrequests/  decisions, spend-notify job\nenforcement/  hard caps, lifts\nstore/ and migrations/",
        fill="violet",
    )
    common = s.box(640, 160, 280, 220, "-common\nconfiguration,\npermissions, and the\npure engines: pacing,\ngrowth, alerts, budget,\nguardrails", fill="yellow")
    s.note(640, 390, "-node: enforcement providers")
    s.box(640, 430, 280, 88, "templates/, schemas/\nwiring, Terraform,\nbudget file and its CI", fill="gray", size=18)
    s.box(640, 532, 280, 88, ".github/workflows/\nCI: docs checks, lint,\ntests on PostgreSQL, build", fill="gray", size=18)
    s.arrow([(305, 270), (305, 340)], start=front, end=back)
    s.text(320, 292, "REST, as the user", size=18)
    s.arrow([(550, 215), (640, 215)], start=front, end=common)
    s.text(564, 182, "imports", size=18)
    s.arrow([(550, 360), (640, 360)], start=back, end=common)
    s.text(564, 327, "imports", size=18)

    c = (40, 272, 503, 735)
    w = 205
    pubsub = s.box(c[0], 720, w, 104, "Pub/Sub\nbudget topic", fill="green", dashed=True)
    pg = s.box(c[1], 720, w, 104, "PostgreSQL\nof Backstage", fill="teal", dashed=True)
    core = s.box(c[2], 720, 437, 104, "gcp-core, sibling repository\nproject access, Google clients, GitOps,\nmail, ITSM; nothing real by default", fill="claude", dashed=True)
    s.arrow([(142, 720), (142, 620)], start=pubsub, end=back)
    s.text(156, 660, "signed push", size=18)
    s.arrow([(374, 620), (374, 720)], both=True, start=back, end=pg)
    s.arrow([(527, 620), (527, 720)], start=back, end=core)
    s.text(541, 660, "calls its service", size=18)

    api = s.box(c[0], 950, w, 104, "Cloud Billing\nBudgets API", fill="green", dashed=True)
    bq = s.box(c[1], 950, w, 104, "BigQuery\nbilling export,\nread only", fill="green", dashed=True)
    git = s.box(c[2], 950, w, 104, "Git host\nbudget files,\nGitOps mode", fill="gray", dashed=True)
    mail = s.box(c[3], 950, w, 104, "Mail and ITSM\nexception\nrequests", fill="gray", dashed=True)
    s.arrow([(527, 824), (527, 860), (215, 860), (215, 950)], start=core, end=api)
    s.arrow([(566, 824), (566, 900), (374, 900), (374, 950)], start=core, end=bq)
    s.arrow([(640, 824), (640, 950)], start=core, end=git)
    s.arrow([(837, 824), (837, 950)], start=core, end=mail)
    s.arrow([(90, 950), (90, 824)], start=api, end=pubsub)
    s.text(104, 880, "notifies", size=18)
    s.note(40, 1080, "Budgets and change requests are written only when shadow mode is off in both\nthis plugin and gcp-core; it is on by default.", color="claude")
    return s.doc()


def main():
    out = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent
    for name, fn in (("functional", functional), ("architecture", architecture)):
        for dark, suffix in ((False, ""), (True, "-dark")):
            scene = json.dumps(fn(dark), indent=1) + "\n"
            (out / f"{name}{suffix}.excalidraw").write_text(scene, encoding="utf-8")


if __name__ == "__main__":
    main()
