#!/usr/bin/env python3
"""Score one image for explicit nudity using the local NudeNet ONNX model.

This process is launched only by the Blossom background moderation worker. It
reads a local file path, writes one compact JSON object to stdout, and never
uploads media to a third party.
"""

from __future__ import annotations

import json
import os
import sys

EXPLICIT_LABELS = {
    "FEMALE_GENITALIA_EXPOSED",
    "MALE_GENITALIA_EXPOSED",
    "ANUS_EXPOSED",
    "FEMALE_BREAST_EXPOSED",
    "BUTTOCKS_EXPOSED",
}


def main() -> int:
    paths = sys.argv[1:]
    if not paths:
        print("usage: nsfw_scan.py <image-path> [more-image-paths...]", file=sys.stderr)
        return 2

    try:
        from nudenet import NudeDetector
    except Exception as exc:  # pragma: no cover - depends on the runtime image
        print(f"failed to import nudenet: {exc}", file=sys.stderr)
        return 3

    model_path = os.environ.get("NUDENET_MODEL_PATH", "").strip()
    try:
        detector = NudeDetector(model_path=model_path) if model_path else NudeDetector()
        detections_by_path = [detector.detect(path) for path in paths]
    except Exception as exc:  # pragma: no cover - model/runtime failure
        print(f"nudenet scan failed: {exc}", file=sys.stderr)
        return 4

    allowed_labels = EXPLICIT_LABELS
    override = os.environ.get("BLOSSOM_NSFW_LABELS", "").strip()
    if override:
        allowed_labels = {label.strip() for label in override.split(",") if label.strip()}

    labels = []
    multiple = len(paths) > 1
    for frame_number, detections in enumerate(detections_by_path, start=1):
        for detection in detections or []:
            label = str(detection.get("class", ""))
            score = detection.get("score")
            if label not in allowed_labels or not isinstance(score, (int, float)):
                continue
            item = {"class": label, "score": max(0.0, min(1.0, float(score)))}
            if multiple:
                item["frame"] = frame_number
            labels.append(item)

    labels.sort(key=lambda item: item["score"], reverse=True)
    print(
        json.dumps(
            {
                "score": labels[0]["score"] if labels else 0.0,
                "labels": labels,
                "detail": f"{len(paths)} image{'s' if multiple else ''}",
            },
            separators=(",", ":"),
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
